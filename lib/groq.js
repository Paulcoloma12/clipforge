import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS } from './config.js';

const MOCK = () => process.env.MOCK_AI === '1';

export class GroqError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function resolveKey(provided) {
  const key = (provided || process.env.GROQ_API_KEY || '').trim();
  if (!key) {
    throw new GroqError(
      'No Groq API key. Add one in the app settings (or set GROQ_API_KEY). Get a free key at console.groq.com/keys.',
      401,
    );
  }
  return key;
}

async function groqFetch(pathname, { apiKey, body, headers = {}, method = 'POST', timeoutMs = 240000 }) {
  const res = await fetch(`${DEFAULTS.groqBaseUrl}${pathname}`, {
    method,
    headers: { Authorization: `Bearer ${apiKey}`, ...headers },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    let detail = '';
    try {
      const data = await res.json();
      detail = data?.error?.message || JSON.stringify(data).slice(0, 300);
    } catch {
      detail = (await res.text()).slice(0, 300);
    }
    const hint =
      res.status === 401
        ? 'The Groq API key was rejected.'
        : res.status === 429
          ? 'Groq rate limit hit — wait a moment and retry.'
          : '';
    throw new GroqError(`${hint} ${detail}`.trim(), res.status);
  }
  return res;
}

function mockTranscript(duration) {
  const lines = [
    'Nobody talks about this part of editing, and it is the reason most clips flop.',
    'The first two seconds decide everything, so you have to lead with the payoff.',
    'Here is the trick I use every single day to keep people watching until the end.',
    'Make the cut land on the beat, then hold a beat of silence before the punchline.',
    'That pause is what makes the whole thing feel intentional instead of random.',
    'If you only change one thing after this video, change how you open.',
  ];
  const segments = [];
  const words = [];
  const span = Math.max(2, duration / lines.length);
  lines.forEach((text, i) => {
    const start = i * span;
    const end = Math.min(duration, start + span * 0.92);
    segments.push({ start, end, text });
    const tokens = text.split(' ');
    const each = (end - start) / tokens.length;
    tokens.forEach((word, j) => {
      words.push({ start: start + j * each, end: start + (j + 1) * each, text: word });
    });
  });
  return { text: lines.join(' '), segments, words, language: 'en' };
}

async function transcribeChunk(file, { apiKey, model, language, prompt }) {
  if (MOCK()) {
    return { text: '', segments: [], words: [], language: null };
  }
  const buffer = await fs.promises.readFile(file);
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: 'audio/mpeg' }), path.basename(file));
  form.append('model', model || DEFAULTS.transcribeModel);
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'word');
  form.append('timestamp_granularities[]', 'segment');
  form.append('temperature', '0');
  if (language) form.append('language', language);
  if (prompt) form.append('prompt', prompt);

  const res = await groqFetch('/audio/transcriptions', { apiKey, body: form, timeoutMs: 300000 });
  const data = await res.json();
  const segments = (data.segments || []).map((s) => ({
    start: Number(s.start) || 0,
    end: Number(s.end) || 0,
    text: String(s.text || '').trim(),
  }));
  const words = (data.words || []).map((w) => ({
    start: Number(w.start) || 0,
    end: Number(w.end) || 0,
    text: String(w.word ?? w.text ?? '').trim(),
  }));
  return { text: data.text || '', segments, words, language: data.language || null };
}

/** Transcribe mp3 chunks in parallel and stitch timings back onto the timeline. */
export async function transcribe(chunks, { apiKey, model, language, onProgress, prompt } = {}) {
  const totalDuration = chunks.reduce((sum, c) => sum + c.duration, 0);
  if (MOCK()) return { ...mockTranscript(totalDuration), model: 'mock' };

  const results = new Array(chunks.length);
  let done = 0;
  const runChunk = async (chunk, index) => {
    try {
      results[index] = await transcribeChunk(chunk.file, { apiKey, model, language, prompt });
    } catch (err) {
      if (chunks.length === 1) throw err;
      // A single unreadable chunk shouldn't kill a long video.
      results[index] = { text: '', segments: [], words: [], language: null, error: err.message };
    }
    done += 1;
    onProgress?.(done / chunks.length);
  };

  const concurrency = Math.min(3, chunks.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (cursor < chunks.length) {
        const index = cursor;
        cursor += 1;
        await runChunk(chunks[index], index);
      }
    }),
  );

  const words = [];
  const segments = [];
  let language2 = null;
  const texts = [];
  chunks.forEach((chunk, i) => {
    const r = results[i];
    if (!r) return;
    if (!language2 && r.language) language2 = r.language;
    if (r.text) texts.push(r.text.trim());
    for (const s of r.segments || []) {
      segments.push({ start: s.start + chunk.start, end: s.end + chunk.start, text: s.text });
    }
    for (const w of r.words || []) {
      words.push({ start: w.start + chunk.start, end: w.end + chunk.start, text: w.text });
    }
  });

  if (!segments.length && !words.length && !texts.length) {
    throw new GroqError('The transcript came back empty — the video may have no speech.');
  }
  return { text: texts.join(' '), segments, words, language: language2 };
}

const ANALYSIS_SYSTEM = `You are a short-form video editor who has produced viral clips for TikTok, Reels and Shorts.
You read a timestamped transcript and pick the moments with the highest viral potential.

A viral clip must:
- open with a hook in the first 1.5 seconds (a claim, a question, a number, a bold statement)
- be self-contained: understandable with no outside context
- contain tension and a payoff, or a genuinely surprising insight
- be 15-60 seconds of speech (respect the requested range)
- contain no long dead air, intros, sponsor reads or channel housekeeping

Score 0-100 on hook strength, emotional/payoff payoff, self-containment and shareability.
Return ONLY JSON.`;

export function formatTranscript(segments, maxChars = 24000) {
  if (!segments.length) return '';
  const fmt = (t) => `${t.toFixed(1)}s`;
  const lines = segments.map((s) => `[${fmt(s.start)}-${fmt(s.end)}] ${s.text.replace(/\s+/g, ' ').trim()}`);
  const full = lines.join('\n');
  if (full.length <= maxChars) return full;

  // Too long for one prompt: bucket the transcript into ~12s windows and keep the start of each.
  const buckets = [];
  let bucket = null;
  for (const s of segments) {
    if (!bucket || s.start >= bucket.start + 12) {
      bucket = { start: s.start, end: s.end, text: s.text };
      buckets.push(bucket);
    } else {
      bucket.end = s.end;
      bucket.text += ` ${s.text}`;
    }
  }
  const out = buckets.map(
    (b) => `[${fmt(b.start)}-${fmt(b.end)}] ${b.text.replace(/\s+/g, ' ').trim().slice(0, 220)}`,
  );
  let text = out.join('\n');
  while (text.length > maxChars && out.length > 20) {
    for (let i = 1; i < out.length; i += 2) out.splice(i, 1);
    text = out.join('\n');
  }
  return text;
}

function scoreClip(raw, duration, minSeconds, maxSeconds) {
  const start = Number(raw.start);
  const end = Number(raw.end);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  let s = Math.max(0, Math.min(start, duration - 1));
  let e = Math.max(s + 1, Math.min(end, duration));
  if (e - s < minSeconds) e = Math.min(duration, s + minSeconds);
  if (e - s > maxSeconds + 6) e = s + maxSeconds;
  if (e - s < 3) return null;
  return {
    start: Math.round(s * 10) / 10,
    end: Math.round(e * 10) / 10,
    score: Math.max(0, Math.min(100, Math.round(Number(raw.score) || 0))),
    title: String(raw.title || 'Untitled moment').replace(/\s+/g, ' ').slice(0, 90),
    hook: String(raw.hook || '').replace(/\s+/g, ' ').slice(0, 160),
    reasons: Array.isArray(raw.reasons)
      ? raw.reasons.map((r) => String(r).slice(0, 120)).slice(0, 4)
      : [],
    tags: Array.isArray(raw.tags) ? raw.tags.map((t) => String(t).slice(0, 24)).slice(0, 4) : [],
  };
}

export async function analyzeViral({
  segments,
  words,
  duration,
  apiKey,
  model,
  clipCount = 4,
  minSeconds = 15,
  maxSeconds = 60,
  focus = '',
}) {
  if (MOCK()) {
    const clips = [];
    const count = Math.min(clipCount, 4);
    for (let i = 0; i < count; i += 1) {
      const start = Math.min(duration - 5, duration * (0.15 + i * 0.2));
      clips.push({
        start: Math.round(start * 10) / 10,
        end: Math.round(Math.min(duration, start + Math.min(maxSeconds, 22)) * 10) / 10,
        score: 92 - i * 7,
        title: `Mock moment ${i + 1}: the hook that keeps people watching`,
        hook: 'The first two seconds decide everything.',
        reasons: ['Strong opening claim', 'Self-contained payoff'],
        tags: ['mock', 'hook'],
      });
    }
    return { clips, model: 'mock' };
  }

  const transcript = formatTranscript(segments);
  const userPrompt = `Video length: ${duration.toFixed(1)} seconds.
Pick the ${clipCount} best clips. Each clip must be between ${minSeconds} and ${maxSeconds} seconds.
${focus ? `Extra direction from the editor: ${focus}\n` : ''}
Use absolute timestamps from the transcript (seconds, one decimal). Start each clip exactly where the hook line begins and end right after the payoff. Clips must not overlap.

Return JSON with this exact shape:
{"clips":[{"start":42.5,"end":63.0,"score":88,"title":"short punchy title, max 8 words","hook":"the opening line that grabs attention","reasons":["why it will perform","..."],"tags":["emotion","topic"]}]}

Transcript:
${transcript}`;

  const res = await groqFetch('/chat/completions', {
    apiKey,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: model || DEFAULTS.analyzeModel,
      temperature: 0.3,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: ANALYSIS_SYSTEM },
        { role: 'user', content: userPrompt },
      ],
    }),
    timeoutMs: 180000,
  });

  const data = await res.json();
  const raw = data?.choices?.[0]?.message?.content || '';
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) throw new GroqError('The analysis model returned something unreadable. Try again.');
    parsed = JSON.parse(match[0]);
  }

  const list = Array.isArray(parsed.clips) ? parsed.clips : Array.isArray(parsed) ? parsed : [];
  const clips = list
    .map((c) => scoreClip(c, duration, minSeconds, maxSeconds))
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);

  if (!clips.length) throw new GroqError('The analysis model found no usable moments. Try a longer video or different settings.');

  for (const clip of clips) {
    clip.preview = segments
      .filter((s) => s.end > clip.start && s.start < clip.end)
      .map((s) => s.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240);
    clip.words = (words || []).filter((w) => w.end > clip.start - 0.1 && w.start < clip.end + 0.1).length;
  }

  return { clips, model: data.model || model, usage: data.usage || null };
}
