import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { WORK_DIR, FONTS_DIR } from './config.js';
import {
  probe,
  downloadVideo,
  extractAudioChunks,
  renderClip,
  extractPoster,
  MediaError,
} from './media.js';
import { transcribe, analyzeViral, resolveKey, GroqError } from './groq.js';

const jobs = new Map();

const slug = (text) =>
  String(text || 'clip')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'clip';

function jobDir(id) {
  return path.join(WORK_DIR, id);
}

function ensureJob(id) {
  const job = jobs.get(id);
  if (!job) {
    const err = new Error('Job not found');
    err.status = 404;
    throw err;
  }
  return job;
}

function set(job, patch) {
  Object.assign(job, patch);
  job.updatedAt = Date.now();
}

function fail(job, err) {
  const message = err?.message || 'Something went wrong';
  set(job, { status: 'error', error: message, message, progress: 0 });
  if (err?.stack) console.error(`[job ${job.id}]`, err.stack);
  else console.error(`[job ${job.id}]`, message);
}

function newJob(sourceKind, presetId) {
  const id = presetId || crypto.randomUUID().slice(0, 8) + Date.now().toString(36).slice(-4);
  fs.mkdirSync(path.join(jobDir(id), 'out'), { recursive: true });
  const job = {
    id,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    sourceKind,
    status: 'working',
    phase: 'source',
    progress: 0,
    message: 'Preparing…',
    error: null,
    source: null,
    transcript: null,
    candidates: [],
    renders: [],
    renderOptions: null,
  };
  jobs.set(id, job);
  return job;
}

async function attachSource(job, file) {
  const info = await probe(file);
  const rel = path.relative(jobDir(job.id), file).split(path.sep).join('/');
  set(job, {
    source: {
      file,
      relFile: rel,
      videoUrl: `/media/${job.id}/${rel}`,
      duration: info.duration,
      width: info.width,
      height: info.height,
      fps: info.fps,
      hasAudio: info.hasAudio,
      sizeBytes: info.sizeBytes,
      title: job.source?.title || info.title || 'Untitled video',
    },
    status: 'ready',
    phase: 'idle',
    progress: 1,
    message: 'Source ready',
  });
  try {
    const poster = path.join(jobDir(job.id), 'poster.jpg');
    if (await extractPoster(file, Math.min(2, info.duration * 0.25), poster)) {
      job.source.posterUrl = `/media/${job.id}/poster.jpg`;
    }
  } catch {
    /* poster is cosmetic */
  }
}

export async function createFromUrl(url) {
  const job = newJob('url');
  job.source = { kind: 'url', url };
  (async () => {
    try {
      set(job, { phase: 'download', message: 'Downloading video…', progress: 0 });
      const { file, title } = await downloadVideo(url, jobDir(job.id), {
        onProgress: (p) => {
          job.progress = Math.min(0.99, p);
          job.message = `Downloading video… ${Math.round(p * 100)}%`;
        },
      });
      if (title) job.source.title = title;
      set(job, { phase: 'probe', message: 'Reading video…' });
      await attachSource(job, file);
    } catch (err) {
      fail(job, err);
    }
  })();
  return job;
}

export function createDirForUpload() {
  const id = crypto.randomUUID().slice(0, 8) + Date.now().toString(36).slice(-4);
  const dir = jobDir(id);
  fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
  return { id, dir };
}

export async function createFromFile({ filePath, originalName, dirId }) {
  const job = newJob('file', dirId);
  job.source = { kind: 'file', title: originalName || 'Uploaded video' };
  try {
    set(job, { phase: 'probe', message: 'Reading video…' });
    await attachSource(job, filePath);
  } catch (err) {
    fail(job, err);
  }
  return job;
}

export async function analyze(jobId, opts = {}) {
  const job = ensureJob(jobId);
  if (job.busy) throw Object.assign(new Error('A job is already running for this video.'), { status: 409 });
  if (!job.source?.file) throw Object.assign(new Error('Load a video first.'), { status: 400 });

  const apiKey = resolveKey(opts.apiKey);
  job.busy = true;
  set(job, { status: 'working', phase: 'transcribe', error: null, progress: 0, message: 'Extracting audio…' });

  (async () => {
    try {
      const audioDir = path.join(jobDir(job.id), 'audio');
      const chunks = await extractAudioChunks(job.source.file, audioDir, {
        duration: job.source.duration,
        chunkSeconds: 540,
        onProgress: (p) => {
          job.progress = p * 0.15;
          job.message = `Extracting audio… ${Math.round(p * 100)}%`;
        },
      });
      if (!chunks.length) throw new MediaError('Could not extract any audio from this video.');

      set(job, { phase: 'transcribe', progress: 0.15, message: 'Transcribing speech with Groq Whisper…' });
      const transcript = await transcribe(chunks, {
        apiKey,
        model: opts.transcribeModel,
        language: opts.language || undefined,
        onProgress: (p) => {
          job.progress = 0.15 + p * 0.45;
          job.message = `Transcribing speech… ${Math.round(p * 100)}%`;
        },
      });

      set(job, { phase: 'analyze', progress: 0.6, message: 'Scoring viral potential with the language model…' });
      const { clips } = await analyzeViral({
        segments: transcript.segments,
        words: transcript.words,
        duration: job.source.duration,
        apiKey,
        model: opts.analyzeModel,
        clipCount: Math.max(1, Math.min(10, Number(opts.clipCount) || 4)),
        minSeconds: Math.max(5, Number(opts.minSeconds) || 15),
        maxSeconds: Math.max(8, Number(opts.maxSeconds) || 60),
        focus: (opts.focus || '').slice(0, 400),
      });

      for (const chunk of chunks) fs.rmSync(chunk.file, { force: true });
      fs.rmSync(audioDir, { recursive: true, force: true });

      job.transcript = {
        language: transcript.language,
        text: transcript.text.slice(0, 20000),
        segments: transcript.segments,
        words: transcript.words,
        segmentCount: transcript.segments.length,
        wordCount: transcript.words.length,
      };
      set(job, {
        candidates: clips.map((c) => ({
          ...c,
          id: crypto.randomUUID().slice(0, 6),
          duration: Math.round((c.end - c.start) * 10) / 10,
        })),
        status: 'ready',
        phase: 'idle',
        progress: 1,
        message: `Found ${clips.length} candidate clip${clips.length === 1 ? '' : 's'}`,
      });
    } catch (err) {
      fail(job, err);
    } finally {
      job.busy = false;
    }
  })();

  return job;
}

const STYLE_DEFAULTS = {
  aspect: 'vertical',
  captions: 'pop',
  captionColor: '#ffd500',
  progressBar: true,
  colorPop: true,
  vignette: false,
  grain: false,
  fade: true,
  motion: false,
  titleCard: false,
};

export async function render(jobId, opts = {}) {
  const job = ensureJob(jobId);
  if (job.busy) throw Object.assign(new Error('A render is already running for this video.'), { status: 409 });
  if (!job.source?.file) throw Object.assign(new Error('Load a video first.'), { status: 400 });
  if (job.status === 'working' && job.phase !== 'idle') {
    throw Object.assign(new Error('Wait for the current step to finish.'), { status: 409 });
  }

  const style = { ...STYLE_DEFAULTS, ...(opts.style || {}) };
  const clips = (Array.isArray(opts.clips) ? opts.clips : [])
    .map((c) => ({
      start: Math.max(0, Number(c.start) || 0),
      end: Math.min(job.source.duration, Number(c.end) || 0),
      title: String(c.title || ''),
      hook: String(c.hook || ''),
    }))
    .filter((c) => c.end - c.start >= 1)
    .slice(0, 12);

  if (!clips.length) throw Object.assign(new Error('Select at least one clip to render.'), { status: 400 });

  job.busy = true;
  job.renders = [];
  set(job, { status: 'working', phase: 'render', error: null, progress: 0, message: 'Rendering clips…' });

  (async () => {
    try {
      const outDir = path.join(jobDir(job.id), 'out');
      fs.rmSync(outDir, { recursive: true, force: true });
      fs.mkdirSync(outDir, { recursive: true });
      const words = job.transcript?.words || [];
      const segments = job.transcript?.segments || [];

      for (let i = 0; i < clips.length; i += 1) {
        const clip = clips[i];
        const name = `${String(i + 1).padStart(2, '0')}-${slug(clip.title)}.mp4`;
        const outPath = path.join(outDir, name);
        job.message = `Rendering clip ${i + 1} of ${clips.length}…`;
        try {
          await renderClip({
            source: job.source.file,
            outPath,
            start: clip.start,
            end: clip.end,
            words,
            segments,
            style: { ...style, title: clip.title },
            meta: { hasAudio: job.source.hasAudio, fontsDir: FONTS_DIR },
            workDir: outDir,
            onProgress: (p) => {
              job.progress = (i + p) / clips.length;
            },
          });
          const info = await probe(outPath);
          const posterName = name.replace(/\.mp4$/, '.jpg');
          const poster = await extractPoster(outPath, Math.min(1, info.duration / 3), path.join(outDir, posterName));
          job.renders.push({
            id: `${job.id}-${i}`,
            name,
            url: `/media/${job.id}/out/${encodeURIComponent(name)}`,
            posterUrl: poster ? `/media/${job.id}/out/${encodeURIComponent(posterName)}` : null,
            title: clip.title || `Clip ${i + 1}`,
            hook: clip.hook,
            start: clip.start,
            end: clip.end,
            duration: Math.round(info.duration * 10) / 10,
            width: info.width,
            height: info.height,
            sizeMb: Math.round((info.sizeBytes / 1048576) * 10) / 10,
          });
        } catch (err) {
          console.error('render failed', err);
          job.renders.push({
            id: `${job.id}-${i}`,
            name,
            title: clip.title || `Clip ${i + 1}`,
            error: err.message,
          });
        }
        job.progress = (i + 1) / clips.length;
      }

      job.renderOptions = { style, clips };
      const ok = job.renders.filter((r) => !r.error).length;
      set(job, {
        status: 'ready',
        phase: 'idle',
        progress: 1,
        message: `Rendered ${ok} clip${ok === 1 ? '' : 's'}`,
      });
    } catch (err) {
      fail(job, err);
    } finally {
      job.busy = false;
    }
  })();

  return job;
}

export function publicJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    status: job.status,
    phase: job.phase,
    progress: job.progress,
    message: job.message,
    error: job.error,
    sourceKind: job.sourceKind,
    source: job.source
      ? {
          kind: job.source.kind,
          url: job.source.url,
          title: job.source.title,
          videoUrl: job.source.videoUrl,
          posterUrl: job.source.posterUrl,
          duration: job.source.duration,
          width: job.source.width,
          height: job.source.height,
          hasAudio: job.source.hasAudio,
          sizeMb: job.source.sizeBytes ? Math.round((job.source.sizeBytes / 1048576) * 10) / 10 : null,
        }
      : null,
    transcript: job.transcript
      ? {
          language: job.transcript.language,
          text: job.transcript.text,
          segmentCount: job.transcript.segmentCount,
          wordCount: job.transcript.wordCount,
        }
      : null,
    candidates: job.candidates,
    renders: job.renders,
    renderOptions: job.renderOptions,
  };
}

export function getJob(id) {
  return jobs.get(id) || null;
}

export function deleteJob(id) {
  const job = jobs.get(id);
  if (job) jobs.delete(id);
  fs.rmSync(jobDir(id), { recursive: true, force: true });
}

export { GroqError, MediaError };
