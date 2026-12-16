const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const swaggerUi = require('swagger-ui-express');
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

const multer = require('multer');
const fs = require('fs');
const path = require('path');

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

// Swagger UI
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));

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

// ==================== CRUD TODOS ====================

// Ambil semua todo milik user yang login
app.get('/api/todos', authMiddleware, async (req, res) => {
  try {
    const [rows] = await db.query(
      'SELECT * FROM todos WHERE user_id = ? ORDER BY created_at DESC',
      [req.user.id]
    );
    return res.json({ success: true, data: rows });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Gagal mengambil data todo.' });
  }
});

// Tambah todo baru
app.post('/api/todos', authMiddleware, upload.single('foto'), async (req, res) => {
  const {
    judul,
    deskripsi,
    status,
    tanggal_mulai,
    tanggal_selesai,
    jam_mulai,
    jam_selesai,
    is_done,
  } = req.body;
  const cleanJudul = judul ? judul.trim() : '';

  if (!cleanJudul) {
    return res.status(400).json({ success: false, message: 'Judul wajib diisi.' });
  }

  const nextStatus = normalizeStatus(status, 'belum_dikerjakan');
  const nextIsDone = is_done !== undefined
    ? (is_done === true || is_done === 'true' || is_done === 1 || is_done === '1')
    : nextStatus === 'selesai_dikerjakan';
  const fotoPath = req.file ? `/uploads/${req.file.filename}` : null;

  try {
    const [result] = await db.query(
      `INSERT INTO todos
        (user_id, judul, deskripsi, is_done, status, tanggal_mulai, tanggal_selesai, jam_mulai, jam_selesai, foto)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        fotoPath,
      ]
    );

    const [rows] = await db.query('SELECT * FROM todos WHERE id = ?', [result.insertId]);
    return res.status(201).json({
      success: true,
      message: 'Todo berhasil dibuat.',
      data: rows[0],
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Gagal membuat todo.' });
  }
});

// Update todo (judul, deskripsi, status, tanggal_mulai, tanggal_selesai, jam_mulai, jam_selesai, atau is_done)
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
    const nextStatus = status !== undefined
      ? normalizeStatus(status, current.status || 'belum_dikerjakan')
      : (current.status || 'belum_dikerjakan');
    const nextTanggalMulai = tanggal_mulai !== undefined
      ? (tanggal_mulai || null)
      : current.tanggal_mulai;
    const nextTanggalSelesai = tanggal_selesai !== undefined
      ? (tanggal_selesai || null)
      : current.tanggal_selesai;
    const nextJamMulai = jam_mulai !== undefined
      ? (jam_mulai || null)
      : current.jam_mulai;
    const nextJamSelesai = jam_selesai !== undefined
      ? (jam_selesai || null)
      : current.jam_selesai;
    const nextIsDone = is_done !== undefined
      ? Boolean(is_done)
      : nextStatus === 'selesai_dikerjakan';

    await db.query(
      `UPDATE todos
       SET judul = ?, deskripsi = ?, is_done = ?, status = ?,
           tanggal_mulai = ?, tanggal_selesai = ?, jam_mulai = ?, jam_selesai = ?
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
        id,
        req.user.id,
      ]
    );

    const [updated] = await db.query('SELECT * FROM todos WHERE id = ?', [id]);
    return res.json({
      success: true,
      message: 'Todo berhasil diperbarui.',
      data: updated[0],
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

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server berjalan di http://localhost:${PORT}`);
  console.log(`Swagger UI tersedia di http://localhost:${PORT}/api-docs`);
});