const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const swaggerUi = require('swagger-ui-express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

const db = require('./db');
const authMiddleware = require('./middleware');
const swaggerDocument = require('./swagger.json');

const app = express();

const allowedOrigins = [
  'https://todolist-fe-nine.vercel.app',
  'http://localhost:3000',
  'http://localhost:5173',
];

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error('Origin tidak diizinkan oleh CORS'));
    },
    credentials: true,
  })
);

app.use(express.json());

const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

app.use('/uploads', express.static(uploadDir));

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const uniqueName = `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`;
    cb(null, uniqueName);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // maks 5 MB
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Hanya file gambar yang diperbolehkan.'));
    }
  },
});

const ALLOWED_STATUS = [
  'belum_dikerjakan',
  'sedang_dikerjakan',
  'selesai_dikerjakan',
];

function normalizeStatus(status, fallback = 'belum_dikerjakan') {
  return ALLOWED_STATUS.includes(status) ? status : fallback;
}

function toMySqlDateTime(value) {
  if (!value) return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(value.trim())) {
    return value.trim().replace('T', ' ');
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

async function syncTodoHeaderFromMateri(conn, todoId) {
  const [materiRows] = await conn.query(
    'SELECT status, actual_start_at, actual_end_at FROM todo_materi WHERE todo_id = ?',
    [todoId]
  );
  if (materiRows.length === 0) return;

  const allDone = materiRows.every((m) => m.status === 'selesai_dikerjakan');
  const anyStarted = materiRows.some(
    (m) => m.status === 'sedang_dikerjakan' || m.status === 'selesai_dikerjakan'
  );

  const earliestStart =
    materiRows
      .map((m) => m.actual_start_at)
      .filter(Boolean)
      .sort()[0] || null;

  const latestEnd =
    materiRows
      .map((m) => m.actual_end_at)
      .filter(Boolean)
      .sort()
      .slice(-1)[0] || null;

  if (allDone) {
    await conn.query(
      `UPDATE todos
       SET status = 'selesai_dikerjakan',
           is_done = TRUE,
           actual_start_at = COALESCE(actual_start_at, ?),
           actual_end_at = COALESCE(?, actual_end_at, NOW())
       WHERE id = ?`,
      [earliestStart, latestEnd, todoId]
    );
  } else if (anyStarted) {
    await conn.query(
      `UPDATE todos
       SET status = 'sedang_dikerjakan',
           is_done = FALSE,
           actual_start_at = COALESCE(actual_start_at, ?)
       WHERE id = ?`,
      [earliestStart, todoId]
    );
  }
}

// Swagger UI (paksa servers Railway di urutan pertama)
const productionUrl = process.env.RAILWAY_PUBLIC_DOMAIN
  ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
  : 'https://todolist-project-production.up.railway.app';

const swaggerSpec = {
  ...swaggerDocument,
  servers: [
    {
      url: productionUrl,
      description: 'Production (Railway)',
    },
    {
      url: 'http://localhost:3000',
      description: 'Local Development',
    },
  ],
};

app.use(
  '/api-docs',
  swaggerUi.serve,
  swaggerUi.setup(swaggerSpec, {
    swaggerOptions: {
      persistAuthorization: true,
    },
  })
);

// Cek server hidup
app.get('/', (req, res) => {
  res.json({ success: true, message: 'API To-Do List berjalan' });
});

// ==================== AUTH ====================

// Hapus akun user yang sedang login
app.delete('/api/auth/me', authMiddleware, async (req, res) => {
  const userId = req.user.id;
  const conn = await db.getConnection();

  try {
    await conn.beginTransaction();
    await conn.query(
      `DELETE tm FROM todo_materi tm
       INNER JOIN todos t ON tm.todo_id = t.id
       WHERE t.user_id = ?`,
      [userId]
    );
    await conn.query('DELETE FROM todos WHERE user_id = ?', [userId]);
    const [result] = await conn.query('DELETE FROM users WHERE id = ?', [userId]);
    await conn.commit();

    if (result.affectedRows === 0) {
      return res.status(404).json({
        success: false,
        message: 'Akun tidak ditemukan.',
      });
    }

    return res.json({
      success: true,
      message: 'Akun berhasil dihapus.',
    });
  } catch (err) {
    await conn.rollback();
    console.error(err);
    return res.status(500).json({
      success: false,
      message: 'Gagal menghapus akun.',
    });
  } finally {
    conn.release();
  }
});

// Register
app.post('/api/auth/register', async (req, res) => {
  const { nama, email, password } = req.body;
  const cleanEmail = email ? email.trim().toLowerCase() : '';
  const cleanNama = nama ? nama.trim() : '';

  if (!cleanNama || !cleanEmail || !password) {
    return res.status(400).json({
      success: false,
      message: 'Nama, email, dan password wajib diisi.',
    });
  }

  try {
    const [existing] = await db.query('SELECT id FROM users WHERE email = ?', [cleanEmail]);
    if (existing.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'Email sudah terdaftar.',
      });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const [result] = await db.query(
      'INSERT INTO users (nama, email, password) VALUES (?, ?, ?)',
      [cleanNama, cleanEmail, hashedPassword]
    );

    return res.status(201).json({
      success: true,
      message: 'Registrasi berhasil.',
      data: {
        id: result.insertId,
        nama: cleanNama,
        email: cleanEmail,
      },
    });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({
        success: false,
        message: 'Email sudah terdaftar.',
      });
    }
    console.error(err);
    return res.status(500).json({ success: false, message: 'Terjadi kesalahan server.' });
  }
});

// Login
app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  const cleanEmail = email ? email.trim().toLowerCase() : '';

  if (!cleanEmail || !password) {
    return res.status(400).json({
      success: false,
      message: 'Email dan password wajib diisi.',
    });
  }

  try {
    const [rows] = await db.query('SELECT * FROM users WHERE email = ?', [cleanEmail]);
    if (rows.length === 0) {
      return res.status(401).json({
        success: false,
        message: 'Email atau password salah.',
      });
    }

    const user = rows[0];
    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(401).json({
        success: false,
        message: 'Email atau password salah.',
      });
    }

    const token = jwt.sign(
      { id: user.id, email: user.email },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    return res.json({
      success: true,
      message: 'Login berhasil.',
      token,
      user: {
        id: user.id,
        nama: user.nama,
        email: user.email,
      },
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Terjadi kesalahan server.' });
  }
});

// ==================== CRUD TODOS (HEADER) ====================

// Ambil semua todo milik user yang login + daftar materi
app.get('/api/todos', authMiddleware, async (req, res) => {
  try {
    const [todos] = await db.query(
      'SELECT * FROM todos WHERE user_id = ? ORDER BY created_at DESC',
      [req.user.id]
    );

    if (todos.length === 0) {
      return res.json({ success: true, data: [] });
    }

    const todoIds = todos.map((t) => t.id);
    const [materiRows] = await db.query(
      `SELECT * FROM todo_materi
       WHERE todo_id IN (?)
       ORDER BY urutan ASC, id ASC`,
      [todoIds]
    );

    const materiByTodo = new Map();
    for (const m of materiRows) {
      if (!materiByTodo.has(m.todo_id)) {
        materiByTodo.set(m.todo_id, []);
      }
      materiByTodo.get(m.todo_id).push(m);
    }

    const data = todos.map((t) => ({
      ...t,
      materi: materiByTodo.get(t.id) || [],
    }));

    return res.json({ success: true, data });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Gagal mengambil data todo.' });
  }
});

// Tambah todo baru (mendukung materi opsional)
app.post('/api/todos', authMiddleware, upload.single('foto'), async (req, res) => {
  const {
    judul,
    deskripsi,
    status,
    tanggal_mulai,
    tanggal_selesai,
    jam_mulai,
    jam_selesai,
    plan_start_at,
    plan_end_at,
    actual_start_at,
    actual_end_at,
    is_done,
    materi,
  } = req.body;
  const cleanJudul = judul ? judul.trim() : '';

  if (!cleanJudul) {
    return res.status(400).json({ success: false, message: 'Judul wajib diisi.' });
  }

  const nextStatus = normalizeStatus(status, 'belum_dikerjakan');
  const nextIsDone =
    is_done !== undefined
      ? is_done === true || is_done === 'true' || is_done === 1 || is_done === '1'
      : nextStatus === 'selesai_dikerjakan';
  const fotoPath = req.file ? `/uploads/${req.file.filename}` : null;

  let parsedMateri = [];
  if (typeof materi === 'string' && materi.trim()) {
    try {
      const tmp = JSON.parse(materi);
      if (Array.isArray(tmp)) parsedMateri = tmp;
    } catch (_) {
      parsedMateri = [];
    }
  } else if (Array.isArray(materi)) {
    parsedMateri = materi;
  }

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();

    const [result] = await conn.query(
      `INSERT INTO todos
        (user_id, judul, deskripsi, is_done, status,
         tanggal_mulai, tanggal_selesai, jam_mulai, jam_selesai,
         plan_start_at, plan_end_at, actual_start_at, actual_end_at, foto)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        req.user.id,
        cleanJudul,
        deskripsi || null,
        nextIsDone,
        nextStatus,
        tanggal_mulai || null,
        tanggal_selesai || null,
        jam_mulai || null,
        jam_selesai || null,
        toMySqlDateTime(plan_start_at),
        toMySqlDateTime(plan_end_at),
        toMySqlDateTime(actual_start_at),
        toMySqlDateTime(actual_end_at),
        fotoPath,
      ]
    );

    const todoId = result.insertId;

    for (let i = 0; i < parsedMateri.length; i++) {
      const item = parsedMateri[i];
      const judulMateri = item?.judul_materi ? String(item.judul_materi).trim() : '';
      if (!judulMateri) continue;

      await conn.query(
        `INSERT INTO todo_materi
          (todo_id, judul_materi, urutan, status, plan_start_at, plan_end_at, actual_start_at, actual_end_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          todoId,
          judulMateri,
          item.urutan ?? i + 1,
          normalizeStatus(item.status, 'belum_dikerjakan'),
          toMySqlDateTime(item.plan_start_at),
          toMySqlDateTime(item.plan_end_at),
          toMySqlDateTime(item.actual_start_at),
          toMySqlDateTime(item.actual_end_at),
        ]
      );
    }

    await conn.commit();

    const [rows] = await conn.query('SELECT * FROM todos WHERE id = ?', [todoId]);
    const [materiRows] = await conn.query(
      'SELECT * FROM todo_materi WHERE todo_id = ? ORDER BY urutan ASC, id ASC',
      [todoId]
    );

    return res.status(201).json({
      success: true,
      message: 'Todo berhasil dibuat.',
      data: { ...rows[0], materi: materiRows },
    });
  } catch (err) {
    await conn.rollback();
    console.error(err);
    return res.status(500).json({ success: false, message: 'Gagal membuat todo.' });
  } finally {
    conn.release();
  }
});

// Update todo
app.put('/api/todos/:id', authMiddleware, async (req, res) => {
  const { id } = req.params;
  const {
    judul,
    deskripsi,
    is_done,
    status,
    tanggal_mulai,
    tanggal_selesai,
    jam_mulai,
    jam_selesai,
    plan_start_at,
    plan_end_at,
    actual_start_at,
    actual_end_at,
  } = req.body;

  try {
    const [existing] = await db.query(
      'SELECT * FROM todos WHERE id = ? AND user_id = ?',
      [id, req.user.id]
    );

    if (existing.length === 0) {
      return res.status(404).json({ success: false, message: 'Todo tidak ditemukan.' });
    }

    const current = existing[0];
    const nextJudul = judul !== undefined ? judul : current.judul;
    const nextDeskripsi = deskripsi !== undefined ? deskripsi : current.deskripsi;
    const nextStatus =
      status !== undefined
        ? normalizeStatus(status, current.status || 'belum_dikerjakan')
        : current.status || 'belum_dikerjakan';
    const nextTanggalMulai =
      tanggal_mulai !== undefined ? tanggal_mulai || null : current.tanggal_mulai;
    const nextTanggalSelesai =
      tanggal_selesai !== undefined ? tanggal_selesai || null : current.tanggal_selesai;
    const nextJamMulai = jam_mulai !== undefined ? jam_mulai || null : current.jam_mulai;
    const nextJamSelesai = jam_selesai !== undefined ? jam_selesai || null : current.jam_selesai;
    const nextPlanStart =
      plan_start_at !== undefined ? toMySqlDateTime(plan_start_at) : current.plan_start_at;
    const nextPlanEnd =
      plan_end_at !== undefined ? toMySqlDateTime(plan_end_at) : current.plan_end_at;
    const nextActualStart =
      actual_start_at !== undefined ? toMySqlDateTime(actual_start_at) : current.actual_start_at;
    const nextActualEnd =
      actual_end_at !== undefined ? toMySqlDateTime(actual_end_at) : current.actual_end_at;
    const nextIsDone =
      is_done !== undefined ? Boolean(is_done) : nextStatus === 'selesai_dikerjakan';

    await db.query(
      `UPDATE todos
       SET judul = ?, deskripsi = ?, is_done = ?, status = ?,
           tanggal_mulai = ?, tanggal_selesai = ?, jam_mulai = ?, jam_selesai = ?,
           plan_start_at = ?, plan_end_at = ?, actual_start_at = ?, actual_end_at = ?
       WHERE id = ? AND user_id = ?`,
      [
        nextJudul,
        nextDeskripsi,
        nextIsDone,
        nextStatus,
        nextTanggalMulai,
        nextTanggalSelesai,
        nextJamMulai,
        nextJamSelesai,
        nextPlanStart,
        nextPlanEnd,
        nextActualStart,
        nextActualEnd,
        id,
        req.user.id,
      ]
    );

    const [updated] = await db.query('SELECT * FROM todos WHERE id = ?', [id]);
    const [materiRows] = await conn.query
      ? await db.query('SELECT * FROM todo_materi WHERE todo_id = ? ORDER BY urutan ASC, id ASC', [id])
      : [];

    return res.json({
      success: true,
      message: 'Todo berhasil diperbarui.',
      data: { ...updated[0], materi: materiRows },
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Gagal memperbarui todo.' });
  }
});

// Hapus todo
app.delete('/api/todos/:id', authMiddleware, async (req, res) => {
  const { id } = req.params;

  try {
    const [result] = await db.query(
      'DELETE FROM todos WHERE id = ? AND user_id = ?',
      [id, req.user.id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, message: 'Todo tidak ditemukan.' });
    }

    return res.json({ success: true, message: 'Todo berhasil dihapus.' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Gagal menghapus todo.' });
  }
});

// ==================== CRUD TODO_MATERI (LINE) ====================

app.post('/api/todos/:todoId/materi', authMiddleware, async (req, res) => {
  const { todoId } = req.params;
  const { judul_materi, urutan, plan_start_at, plan_end_at } = req.body;
  const cleanJudul = judul_materi ? String(judul_materi).trim() : '';

  if (!cleanJudul) {
    return res.status(400).json({ success: false, message: 'Judul materi wajib diisi.' });
  }

  try {
    const [todos] = await db.query(
      'SELECT id FROM todos WHERE id = ? AND user_id = ?',
      [todoId, req.user.id]
    );
    if (todos.length === 0) {
      return res.status(404).json({ success: false, message: 'Todo tidak ditemukan.' });
    }

    const [result] = await db.query(
      `INSERT INTO todo_materi
        (todo_id, judul_materi, urutan, plan_start_at, plan_end_at)
       VALUES (?, ?, ?, ?, ?)`,
      [
        todoId,
        cleanJudul,
        urutan ?? 1,
        toMySqlDateTime(plan_start_at),
        toMySqlDateTime(plan_end_at),
      ]
    );

    const [rows] = await db.query('SELECT * FROM todo_materi WHERE id = ?', [result.insertId]);
    return res.status(201).json({
      success: true,
      message: 'Materi berhasil ditambahkan.',
      data: rows[0],
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Gagal menambahkan materi.' });
  }
});

app.patch('/api/todos/:todoId/materi/:materiId/mulai', authMiddleware, async (req, res) => {
  const { todoId, materiId } = req.params;
  const actualStart = toMySqlDateTime(req.body?.actual_start_at);

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();

    const [rows] = await conn.query(
      `SELECT tm.* FROM todo_materi tm
       INNER JOIN todos t ON tm.todo_id = t.id
       WHERE tm.id = ? AND tm.todo_id = ? AND t.user_id = ?`,
      [materiId, todoId, req.user.id]
    );
    if (rows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Materi tidak ditemukan.' });
    }

    await conn.query(
      `UPDATE todo_materi
       SET status = 'sedang_dikerjakan',
           actual_start_at = COALESCE(?, actual_start_at, NOW())
       WHERE id = ?`,
      [actualStart, materiId]
    );

    await syncTodoHeaderFromMateri(conn, todoId);
    await conn.commit();

    const [updated] = await conn.query('SELECT * FROM todo_materi WHERE id = ?', [materiId]);
    return res.json({
      success: true,
      message: 'Materi dimulai.',
      data: updated[0],
    });
  } catch (err) {
    await conn.rollback();
    console.error(err);
    return res.status(500).json({ success: false, message: 'Gagal memulai materi.' });
  } finally {
    conn.release();
  }
});

app.patch('/api/todos/:todoId/materi/:materiId/selesai', authMiddleware, async (req, res) => {
  const { todoId, materiId } = req.params;
  const actualEnd = toMySqlDateTime(req.body?.actual_end_at);

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();

    const [rows] = await conn.query(
      `SELECT tm.* FROM todo_materi tm
       INNER JOIN todos t ON tm.todo_id = t.id
       WHERE tm.id = ? AND tm.todo_id = ? AND t.user_id = ?`,
      [materiId, todoId, req.user.id]
    );
    if (rows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Materi tidak ditemukan.' });
    }

    await conn.query(
      `UPDATE todo_materi
       SET status = 'selesai_dikerjakan',
           actual_start_at = COALESCE(actual_start_at, NOW()),
           actual_end_at = COALESCE(?, NOW())
       WHERE id = ?`,
      [actualEnd, materiId]
    );

    await syncTodoHeaderFromMateri(conn, todoId);
    await conn.commit();

    const [updated] = await conn.query('SELECT * FROM todo_materi WHERE id = ?', [materiId]);
    return res.json({
      success: true,
      message: 'Materi ditandai selesai.',
      data: updated[0],
    });
  } catch (err) {
    await conn.rollback();
    console.error(err);
    return res.status(500).json({ success: false, message: 'Gagal menyelesaikan materi.' });
  } finally {
    conn.release();
  }
});

app.delete('/api/todos/:todoId/materi/:materiId', authMiddleware, async (req, res) => {
  const { todoId, materiId } = req.params;

  try {
    const [result] = await db.query(
      `DELETE tm FROM todo_materi tm
       INNER JOIN todos t ON tm.todo_id = t.id
       WHERE tm.id = ? AND tm.todo_id = ? AND t.user_id = ?`,
      [materiId, todoId, req.user.id]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, message: 'Materi tidak ditemukan.' });
    }
    return res.json({ success: true, message: 'Materi berhasil dihapus.' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Gagal menghapus materi.' });
  }
});

const PORT = process.env.PORT || 3000;
const PUBLIC_URL = process.env.RAILWAY_PUBLIC_DOMAIN
  ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
  : `http://localhost:${PORT}`;

app.listen(PORT, () => {
  console.log(`Server berjalan di port ${PORT} (${PUBLIC_URL})`);
  console.log(`Swagger UI tersedia di ${PUBLIC_URL}/api-docs`);
});