'use strict';

const express     = require('express');
const serverless  = require('serverless-http');
const multer      = require('multer');
const sharp       = require('sharp');
const { v4: uuidv4 } = require('uuid');
const bcrypt      = require('bcryptjs');
const jwt         = require('jsonwebtoken');
const rateLimit   = require('express-rate-limit');
const QRCode      = require('qrcode');
const crypto      = require('crypto');
const { getStore } = require('@netlify/blobs');

// ─── Config (set these in Netlify → Site settings → Environment variables) ───
const CFG = {
  eventName:        process.env.EVENT_NAME        || 'Фотогалерея',
  eventDescription: process.env.EVENT_DESCRIPTION || 'Снимайте моменты и делитесь с участниками мероприятия',
  photosLimit:      parseInt(process.env.PHOTOS_LIMIT) || 25,
  jwtSecret:        process.env.JWT_SECRET         || 'CHANGE_ME_IN_NETLIFY_ENV',
  adminPass:        process.env.ADMIN_PASS         || 'admin123',
  maxFileSize:      10 * 1024 * 1024,
};

// ─── Blob store helpers ───────────────────────────────────────────────────────
// sessions store  – key = session_id  → JSON
// photos store    – key = meta-{revTs}-{id} → JSON metadata
//                   key = orig-{id}          → WebP binary
//                   key = thumb-{id}         → WebP binary
//                   key = gallery-index      → JSON array (newest first, max 2000)

const sessStore  = () => getStore('sessions');
const photoStore = () => getStore('photos');

// Reversed timestamp → alphabetical list order = newest first
const revTs = () => String(9_999_999_999_999 - Date.now()).padStart(13, '0');

// Read / write the in-store gallery index (JSON array of photo metadata)
async function readIndex(ps) {
  try { return (await ps.get('gallery-index', { type: 'json' })) || []; }
  catch { return []; }
}

async function writeIndex(ps, index) {
  await ps.set('gallery-index', JSON.stringify(index));
}

// Shape a photo metadata object into the API response shape
const photoObj = p => ({
  id:            p.id,
  url:           `/api/img/orig/${p.id}`,
  thumbnail_url: `/api/img/thumb/${p.id}`,
  created_at:    p.created_at,
  width:         p.width,
  height:        p.height,
  status:        p.status,
});

// ─── Express app ──────────────────────────────────────────────────────────────
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));

// Rate limiters (in-memory per lambda instance – good enough for MVP)
const mkLimit = (max, win = 60_000) => rateLimit({ windowMs: win, max, standardHeaders: true, legacyHeaders: false });
const uploadLimiter = mkLimit(40);
const apiLimiter    = mkLimit(200);
const loginLimiter  = mkLimit(10, 15 * 60_000);

// Multer (memory, no disk)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: CFG.maxFileSize },
  fileFilter: (_, file, cb) =>
    ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)
      ? cb(null, true) : cb(new Error('Недопустимый формат файла')),
});

// Admin JWT middleware
const adminAuth = (req, res, next) => {
  try {
    req.admin = jwt.verify(
      (req.headers.authorization || '').replace('Bearer ', ''),
      CFG.jwtSecret
    );
    next();
  } catch { res.status(401).json({ error: 'Unauthorized' }); }
};

const hashIp = ip => crypto.createHash('sha256').update(ip || '').digest('hex').slice(0, 16);

// ═══════════════════════════════════════════════════════════════════════════════
// PUBLIC ROUTES
// ═══════════════════════════════════════════════════════════════════════════════

// Config
app.get('/api/config', (req, res) => res.json({
  eventName:        CFG.eventName,
  eventDescription: CFG.eventDescription,
  photosLimit:      CFG.photosLimit,
}));

// ── Session ──────────────────────────────────────────────────────────────────
app.post('/api/session', apiLimiter, async (req, res) => {
  const id = uuidv4();
  const sess = { id, created_at: Date.now(), ip_hash: hashIp(req.ip), photos_count: 0 };
  await sessStore().set(id, JSON.stringify(sess));
  res.json({ session_id: id, photos_limit: CFG.photosLimit, photos_used: 0 });
});

app.get('/api/session/:id', apiLimiter, async (req, res) => {
  const raw = await sessStore().get(req.params.id, { type: 'text' });
  if (!raw) return res.status(404).json({ error: 'Session not found' });
  const sess = JSON.parse(raw);
  res.json({ session_id: sess.id, photos_limit: CFG.photosLimit, photos_used: sess.photos_count });
});

// ── Upload photo ─────────────────────────────────────────────────────────────
app.post('/api/photos', uploadLimiter, upload.single('photo'), async (req, res) => {
  try {
    const { session_id } = req.body;
    if (!session_id) return res.status(400).json({ error: 'session_id required' });

    const ps = photoStore();

    // Load & validate session
    const rawSess = await sessStore().get(session_id, { type: 'text' });
    if (!rawSess) return res.status(404).json({ error: 'Session not found' });
    const sess = JSON.parse(rawSess);
    if (sess.photos_count >= CFG.photosLimit)
      return res.status(429).json({ error: `Лимит ${CFG.photosLimit} фото исчерпан` });
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const id  = uuidv4();
    const now = Date.now();

    // Process images with Sharp (buffers only, no disk)
    const [origResult, thumbBuf] = await Promise.all([
      sharp(req.file.buffer)
        .rotate()
        .resize(1920, 1920, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 85 })
        .toBuffer({ resolveWithObject: true }),

      sharp(req.file.buffer)
        .rotate()
        .resize(600, 600, { fit: 'cover', position: 'centre' })
        .webp({ quality: 75 })
        .toBuffer(),
    ]);

    const meta = {
      id, session_id,
      width:         origResult.info.width,
      height:        origResult.info.height,
      original_size: req.file.size,
      status:        'published',
      created_at:    now,
    };

    // Persist: meta blob + binary blobs + session update (parallel where safe)
    const key = `meta-${revTs()}-${id}`;
    await Promise.all([
      ps.set(key, JSON.stringify(meta)),
      ps.set(`orig-${id}`,  origResult.data),
      ps.set(`thumb-${id}`, thumbBuf),
    ]);

    // Update gallery index (prepend new photo)
    const index = await readIndex(ps);
    index.unshift(meta);
    if (index.length > 2000) index.splice(2000);
    await writeIndex(ps, index);

    // Update session counter
    sess.photos_count++;
    await sessStore().set(session_id, JSON.stringify(sess));

    res.json({
      success:      true,
      photo:        photoObj(meta),
      photos_used:  sess.photos_count,
      photos_limit: CFG.photosLimit,
    });

  } catch (err) {
    console.error('Upload error:', err);
    res.status(500).json({ error: 'Ошибка загрузки: ' + err.message });
  }
});

// ── Gallery ───────────────────────────────────────────────────────────────────
app.get('/api/gallery', apiLimiter, async (req, res) => {
  const ps      = photoStore();
  const limit   = Math.min(parseInt(req.query.limit) || 60, 100);
  const after   = req.query.after ? parseInt(req.query.after) : 0;   // polling: only newer than
  const before  = req.query.before ? parseInt(req.query.before) : Date.now() + 1; // load-more

  const index   = await readIndex(ps);
  const visible = index.filter(p => p.status === 'published');

  if (after > 0) {
    // Polling mode: return only photos newer than `after`
    const newPhotos = visible.filter(p => p.created_at > after);
    return res.json({ photos: newPhotos.map(photoObj), total: visible.length, has_more: false });
  }

  // Normal / load-more mode
  const paged    = visible.filter(p => p.created_at < before).slice(0, limit);
  const oldest   = paged.length ? paged[paged.length - 1].created_at : null;

  res.json({
    photos:   paged.map(photoObj),
    total:    visible.length,
    has_more: visible.filter(p => p.created_at < before).length > limit,
    oldest_ts: oldest,
  });
});

// ── Serve images from Blobs ──────────────────────────────────────────────────
app.get('/api/img/:type/:id', async (req, res) => {
  try {
    const { type, id } = req.params;
    const key   = type === 'thumb' ? `thumb-${id}` : `orig-${id}`;
    const buf   = await photoStore().get(key, { type: 'arrayBuffer' });
    if (!buf) return res.status(404).send('Not found');
    res.set('Content-Type', 'image/webp');
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(Buffer.from(buf));
  } catch { res.status(404).send('Not found'); }
});

// ── QR code ──────────────────────────────────────────────────────────────────
app.get('/api/qr', async (req, res) => {
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'your-site.netlify.app';
  const proto = req.headers['x-forwarded-proto'] || 'https';
  const url   = `${proto}://${host}`;
  const qr    = await QRCode.toDataURL(url, { width: 400, margin: 2, color: { dark: '#1a1a2e', light: '#fff' } });
  res.json({ qr, url });
});

// ═══════════════════════════════════════════════════════════════════════════════
// ADMIN ROUTES
// ═══════════════════════════════════════════════════════════════════════════════

app.post('/api/admin/login', loginLimiter, (req, res) => {
  const { login, password } = req.body;
  if (login !== 'admin' || password !== CFG.adminPass)
    return res.status(401).json({ error: 'Неверный логин или пароль' });
  const token = jwt.sign({ id: 1, login: 'admin' }, CFG.jwtSecret, { expiresIn: '24h' });
  res.json({ token });
});

app.get('/api/admin/stats', adminAuth, async (req, res) => {
  const ps    = photoStore();
  const index = await readIndex(ps);
  const now   = Date.now();
  res.json({
    published_photos:  index.filter(p => p.status === 'published').length,
    total_photos:      index.length,
    photos_last_hour:  index.filter(p => p.created_at > now - 3_600_000).length,
    photos_today:      index.filter(p => p.created_at > now - 86_400_000).length,
    total_sessions:    '–',
    active_users:      '–',
  });
});

app.get('/api/admin/photos', adminAuth, async (req, res) => {
  const index = await readIndex(photoStore());
  res.json(index.map(photoObj));
});

// Helper: delete one photo everywhere
async function removePhoto(id) {
  const ps = photoStore();

  // Remove from index
  const index    = await readIndex(ps);
  const newIndex = index.filter(p => p.id !== id);
  await writeIndex(ps, newIndex);

  // Delete blobs (best-effort)
  const { blobs } = await ps.list({ prefix: 'meta-' });
  const metaKey   = blobs.find(b => b.key.endsWith('-' + id))?.key;
  await Promise.allSettled([
    metaKey ? ps.delete(metaKey) : Promise.resolve(),
    ps.delete(`orig-${id}`),
    ps.delete(`thumb-${id}`),
  ]);

  return newIndex.length !== index.length; // true if found
}

app.delete('/api/admin/photos/:id', adminAuth, async (req, res) => {
  const ok = await removePhoto(req.params.id);
  ok ? res.json({ success: true }) : res.status(404).json({ error: 'Not found' });
});

app.post('/api/admin/photos/bulk-delete', adminAuth, async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids)) return res.status(400).json({ error: 'ids must be array' });
  let deleted = 0;
  for (const id of ids) { if (await removePhoto(id)) deleted++; }
  res.json({ success: true, deleted });
});

app.patch('/api/admin/photos/:id', adminAuth, async (req, res) => {
  const { status } = req.body;
  if (!['published', 'hidden'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
  const ps       = photoStore();
  const index    = await readIndex(ps);
  const newIndex = index.map(p => p.id === req.params.id ? { ...p, status } : p);
  await writeIndex(ps, newIndex);

  // Also update the individual meta blob
  const { blobs } = await ps.list({ prefix: 'meta-' });
  const metaKey   = blobs.find(b => b.key.endsWith('-' + req.params.id))?.key;
  if (metaKey) {
    const meta = await ps.get(metaKey, { type: 'json' });
    if (meta) await ps.set(metaKey, JSON.stringify({ ...meta, status }));
  }

  res.json({ success: true });
});

app.post('/api/admin/clear', adminAuth, async (req, res) => {
  const ps = photoStore();
  await writeIndex(ps, []);
  // Delete all blobs in background (don't wait, just kick off)
  ps.list().then(({ blobs }) =>
    Promise.allSettled(blobs.map(b => ps.delete(b.key)))
  );
  res.json({ success: true });
});

// Rebuild index from individual meta blobs (use after race conditions or bulk ops)
app.post('/api/admin/rebuild-index', adminAuth, async (req, res) => {
  const ps = photoStore();
  const { blobs } = await ps.list({ prefix: 'meta-' });
  const metas = (await Promise.all(
    blobs.map(b => ps.get(b.key, { type: 'json' }))
  )).filter(Boolean).sort((a, b) => b.created_at - a.created_at);
  await writeIndex(ps, metas);
  res.json({ success: true, count: metas.length });
});

// ─── Error handler ────────────────────────────────────────────────────────────
app.use((err, req, res, _next) => {
  if (err.code === 'LIMIT_FILE_SIZE')
    return res.status(413).json({ error: 'Файл слишком большой (макс. 10 МБ)' });
  res.status(500).json({ error: err.message });
});

// ─── Export for Netlify Functions ─────────────────────────────────────────────
exports.handler = serverless(app, {
  binary: ['image/webp', 'image/jpeg', 'image/png'],
});
