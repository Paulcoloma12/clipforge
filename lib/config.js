import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { run } from './proc.js';

const require = createRequire(import.meta.url);

export const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const PUBLIC_DIR = path.join(ROOT, 'public');
export const FONTS_DIR = path.join(ROOT, 'assets', 'fonts');
export const WORK_DIR = process.env.WORK_DIR
  ? path.resolve(process.env.WORK_DIR)
  : path.join(ROOT, 'work');

fs.mkdirSync(WORK_DIR, { recursive: true });

function existingFile(p) {
  try {
    return p && fs.existsSync(p) ? p : null;
  } catch {
    return null;
  }
}

export function ffmpegPath() {
  return (
    existingFile(process.env.FFMPEG_PATH) ||
    existingFile(require('ffmpeg-static')) ||
    'ffmpeg'
  );
}

export function ffprobePath() {
  try {
    const probe = require('ffprobe-static');
    const found = existingFile(typeof probe === 'string' ? probe : probe?.path);
    if (found) return found;
  } catch {
    /* fall through */
  }
  return process.env.FFPROBE_PATH || 'ffprobe';
}

const YTDLP_CANDIDATES = [
  path.join(ROOT, 'node_modules', 'youtube-dl-exec', 'bin', 'yt-dlp'),
  path.join(ROOT, 'bin', 'yt-dlp'),
];

let ytdlpCache; // { bin, prefix, version } | null

/**
 * yt-dlp can come from the npm package (bundled binary) or from the system /
 * a python install. Resolve once and cache the working invocation.
 */
export async function ytDlp() {
  if (ytdlpCache !== undefined) return ytdlpCache;

  const attempts = [
    ...YTDLP_CANDIDATES.map((bin) => ({ bin, prefix: [] })),
    { bin: 'yt-dlp', prefix: [] },
    { bin: 'python3', prefix: ['-m', 'yt_dlp'] },
    { bin: 'python', prefix: ['-m', 'yt_dlp'] },
  ];

  for (const attempt of attempts) {
    try {
      const out = await run(attempt.bin, [...attempt.prefix, '--version'], { timeoutMs: 20000 });
      if (out.code === 0) {
        ytdlpCache = { ...attempt, version: out.stdout.trim().split('\n').pop() };
        return ytdlpCache;
      }
    } catch {
      /* try the next candidate */
    }
  }
  ytdlpCache = null;
  return ytdlpCache;
}

export async function health() {
  const ffmpeg = ffmpegPath();
  const dl = await ytDlp();
  let ffmpegOk = false;
  try {
    ffmpegOk = (await run(ffmpeg, ['-version'], { timeoutMs: 15000 })).code === 0;
  } catch {
    ffmpegOk = false;
  }
  return {
    ffmpeg: ffmpegOk,
    ffmpegPath: ffmpegOk ? ffmpeg : null,
    ytDlp: Boolean(dl),
    ytDlpVersion: dl?.version || null,
    fonts: fs.existsSync(path.join(FONTS_DIR, 'Anton-Regular.ttf')),
    groqKeyConfigured: Boolean(process.env.GROQ_API_KEY),
    mockAi: process.env.MOCK_AI === '1',
    maxUploadMb: Number(process.env.MAX_UPLOAD_MB || 1500),
  };
}

export const DEFAULTS = {
  transcribeModel: process.env.GROQ_TRANSCRIBE_MODEL || 'whisper-large-v3-turbo',
  analyzeModel: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
  groqBaseUrl: process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1',
  audioChunkSeconds: 540,
};
