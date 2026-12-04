import express from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import { PUBLIC_DIR, WORK_DIR, health } from './lib/config.js';
import {
  createFromUrl,
  createFromFile,
  createDirForUpload,
  analyze,
  render,
  getJob,
  publicJob,
  deleteJob,
  GroqError,
  MediaError,
} from './lib/jobs.js';

const PORT = Number(process.env.PORT || 3000);
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 1500);

const app = express();
app.use(express.json({ limit: '4mb' }));

const VIDEO_EXT = /\.(mp4|mov|mkv|webm|m4v|avi|mpg|mpeg)$/i;

const storage = multer.diskStorage({
  destination(req, file, cb) {
    try {
      const { id, dir } = createDirForUpload();
      req.uploadId = id;
      cb(null, dir);
    } catch (err) {
      cb(err);
    }
  },
  filename(req, file, cb) {
    const ext = (path.extname(file.originalname || '') || '.mp4').toLowerCase();
    cb(null, `source${VIDEO_EXT.test(ext) ? ext : '.mp4'}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
  fileFilter(req, file, cb) {
    const ok = /^video\//.test(file.mimetype || '') || VIDEO_EXT.test(file.originalname || '');
    cb(ok ? null : new Error('That is not a video file.'), ok);
  },
});

app.get('/api/health', async (_req, res) => {
  res.json(await health());
});

app.post('/api/jobs/url', async (req, res, next) => {
  try {
    const url = String(req.body?.url || '').trim();
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return res.status(400).json({ error: 'Paste a valid video link.' });
    }
    if (!/^https?:$/.test(parsed.protocol)) {
      return res.status(400).json({ error: 'Only http(s) links are supported.' });
    }
    const job = await createFromUrl(url);
    res.status(201).json({ job: publicJob(job) });
  } catch (err) {
    next(err);
  }
});

app.post('/api/jobs/upload', (req, res, next) => {
  upload.single('file')(req, res, async (err) => {
    if (err) {
      if (req.uploadId) fs.rmSync(path.join(WORK_DIR, req.uploadId), { recursive: true, force: true });
      const tooBig = err.code === 'LIMIT_FILE_SIZE';
      return res.status(tooBig ? 413 : 400).json({
        error: tooBig ? `That file is over the ${MAX_UPLOAD_MB} MB limit.` : err.message,
      });
    }
    if (!req.file) return res.status(400).json({ error: 'No file received.' });
    try {
      const job = await createFromFile({
        filePath: req.file.path,
        originalName: req.file.originalname,
        dirId: req.uploadId,
      });
      res.status(201).json({ job: publicJob(job) });
    } catch (e) {
      next(e);
    }
  });
});

app.get('/api/jobs/:id', (req, res) => {
  const job = getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found (it may have expired).' });
  res.json({ job: publicJob(job) });
});

app.post('/api/jobs/:id/analyze', async (req, res, next) => {
  try {
    const job = await analyze(req.params.id, req.body || {});
    res.status(202).json({ job: publicJob(job) });
  } catch (err) {
    next(err);
  }
});

app.post('/api/jobs/:id/render', async (req, res, next) => {
  try {
    const job = await render(req.params.id, req.body || {});
    res.status(202).json({ job: publicJob(job) });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/jobs/:id', (req, res) => {
  deleteJob(req.params.id);
  res.json({ ok: true });
});

app.use('/media', express.static(WORK_DIR, { index: false, maxAge: '1h' }));
app.use(express.static(PUBLIC_DIR, { index: 'index.html', extensions: ['html'] }));

app.get('/', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Unknown endpoint' });
  res.status(404).send('Not found');
});

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  const status = err.status || (err instanceof GroqError ? 502 : err instanceof MediaError ? 422 : 500);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.message || 'Unexpected error' });
});

app.listen(PORT, '0.0.0.0', async () => {
  const info = await health();
  console.log(`ClipForge running at http://localhost:${PORT}`);
  console.log(`  ffmpeg: ${info.ffmpeg ? info.ffmpegPath : 'MISSING'}`);
  console.log(`  yt-dlp: ${info.ytDlp ? info.ytDlpVersion : 'MISSING (URL import disabled, uploads still work)'}`);
  console.log(`  Groq key: ${info.groqKeyConfigured ? 'from GROQ_API_KEY' : 'not set (add it in the app settings)'}`);
  if (info.mockAi) console.log('  MOCK_AI=1 — AI calls are stubbed for offline testing');
});
