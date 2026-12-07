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
app.use(cors());
app.use(express.json());

// Swagger UI
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));

// Cek server hidup
app.get('/', (req, res) => {
  res.json({ success: true, message: 'API To-Do List berjalan' });
});

// ==================== AUTH ====================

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
app.post('/api/todos', authMiddleware, async (req, res) => {
  const { judul, deskripsi, tanggal } = req.body;
  const cleanJudul = judul ? judul.trim() : '';

  if (!cleanJudul) {
    return res.status(400).json({ success: false, message: 'Judul wajib diisi.' });
  }

  try {
    const [result] = await db.query(
      'INSERT INTO todos (user_id, judul, deskripsi, tanggal) VALUES (?, ?, ?, ?)',
      [req.user.id, cleanJudul, deskripsi || null, tanggal || null]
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

// Update todo (judul, deskripsi, tanggal, atau status is_done)
app.put('/api/todos/:id', authMiddleware, async (req, res) => {
  const { id } = req.params;
  const { judul, deskripsi, tanggal, is_done } = req.body;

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
    const nextTanggal = tanggal !== undefined ? (tanggal || null) : current.tanggal;
    const nextIsDone = is_done !== undefined ? Boolean(is_done) : Boolean(current.is_done);

    await db.query(
      'UPDATE todos SET judul = ?, deskripsi = ?, tanggal = ?, is_done = ? WHERE id = ? AND user_id = ?',
      [nextJudul, nextDeskripsi, nextTanggal, nextIsDone, id, req.user.id]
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