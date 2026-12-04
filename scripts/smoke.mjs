// End-to-end check of the real pipeline: upload -> analyze (stubbed AI) -> ffmpeg render.
// Run with: MOCK_AI=1 node scripts/smoke.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { ffmpegPath, ffprobePath, WORK_DIR } from '../lib/config.js';
import { run } from '../lib/proc.js';

const PORT = 3999;
const BASE = `http://127.0.0.1:${PORT}`;
const TEST_DIR = path.join(WORK_DIR, '_smoke');

async function probe(file) {
  const out = await run(ffprobePath(), [
    '-v', 'error', '-show_streams', '-show_format', '-of', 'json', file,
  ]);
  if (out.code !== 0) throw new Error(out.stderr);
  const info = JSON.parse(out.stdout);
  const v = info.streams.find((s) => s.codec_type === 'video');
  return {
    width: v.width,
    height: v.height,
    duration: Number(info.format.duration),
    hasAudio: info.streams.some((s) => s.codec_type === 'audio'),
    size: fs.statSync(file).size,
  };
}

async function waitFor(jobId, until, timeoutMs = 180000) {
  const started = Date.now();
  for (;;) {
    const res = await fetch(`${BASE}/api/jobs/${jobId}`);
    const { job } = await res.json();
    if (job.status === 'error') throw new Error(`job failed: ${job.error}`);
    if (until(job)) return job;
    if (Date.now() - started > timeoutMs) throw new Error(`timeout, last message: ${job.message}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function main() {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  const sample = path.join(TEST_DIR, 'sample.mp4');

  console.log('1. generating a 30s test video…');
  const gen = await run(ffmpegPath(), [
    '-hide_banner', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=30',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest', sample,
  ]);
  assert.equal(gen.code, 0, gen.stderr);

  console.log('2. starting the server…');
  const server = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, PORT: String(PORT), MOCK_AI: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', (d) => (log += d));
  server.stderr.on('data', (d) => (log += d));
  const stop = () => server.kill('SIGKILL');
  process.on('exit', stop);

  for (let i = 0; i < 40; i += 1) {
    try {
      const health = await fetch(`${BASE}/api/health`).then((r) => r.json());
      if (health.ffmpeg) break;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 400));
  }

  console.log('3. uploading…');
  const form = new FormData();
  form.append('file', new Blob([fs.readFileSync(sample)], { type: 'video/mp4' }), 'sample.mp4');
  const upRes = await fetch(`${BASE}/api/jobs/upload`, { method: 'POST', body: form });
  const up = await upRes.json();
  assert.ok(up.job?.id, `upload failed: ${JSON.stringify(up)}`);
  const ready = await waitFor(up.job.id, (j) => j.status === 'ready' && j.source?.videoUrl);
  assert.equal(ready.source.width, 1280);
  console.log(`   source: ${ready.source.width}x${ready.source.height}, ${ready.source.duration}s`);

  console.log('4. analyzing (stubbed AI)…');
  const aRes = await fetch(`${BASE}/api/jobs/${up.job.id}/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey: 'mock', clipCount: 3, minSeconds: 10, maxSeconds: 30 }),
  });
  assert.equal(aRes.status, 202, await aRes.text());
  const analyzed = await waitFor(up.job.id, (j) => j.candidates?.length > 0);
  assert.ok(analyzed.candidates.length >= 2);
  console.log(`   candidates: ${analyzed.candidates.map((c) => `${c.start}-${c.end} (${c.score})`).join(', ')}`);

  const clip = analyzed.candidates[0];
  const style = {
    aspect: 'vertical',
    captions: 'pop',
    captionColor: '#ffd500',
    progressBar: true,
    colorPop: true,
    fade: true,
    motion: true,
    vignette: true,
    grain: true,
    titleCard: true,
  };
  console.log('5. rendering vertical clip with every effect on…');
  const rRes = await fetch(`${BASE}/api/jobs/${up.job.id}/render`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clips: [{ start: clip.start, end: clip.end, title: clip.title }], style }),
  });
  assert.equal(rRes.status, 202, await rRes.text());
  const rendered = await waitFor(up.job.id, (j) => j.renders?.length > 0 && j.status === 'ready');
  const first = rendered.renders[0];
  assert.ok(!first.error, `render error: ${first.error}`);
  const outFile = path.join(WORK_DIR, up.job.id, 'out', first.name);
  const info = await probe(outFile);
  assert.equal(info.width, 1080);
  assert.equal(info.height, 1920);
  assert.ok(info.hasAudio, 'render has no audio track');
  assert.ok(Math.abs(info.duration - (clip.end - clip.start)) < 1.2, `duration drifted: ${info.duration}`);
  const assFile = path.join(WORK_DIR, up.job.id, 'out', first.name.replace(/\.mp4$/, '.ass'));
  const ass = fs.readFileSync(assFile, 'utf8');
  assert.ok(/Dialogue:/.test(ass), 'no subtitle events were written');
  console.log(`   vertical: ${info.width}x${info.height}, ${info.duration.toFixed(2)}s, ${(info.size / 1048576).toFixed(2)} MB, ${ass.split('Dialogue:').length - 1} caption events`);

  console.log('6. exporting a frame for a visual check…');
  const frame = path.join(TEST_DIR, 'frame.jpg');
  const grab = await run(ffmpegPath(), ['-hide_banner', '-y', '-ss', '1.5', '-i', outFile, '-frames:v', '1', '-q:v', '2', frame]);
  assert.equal(grab.code, 0, grab.stderr);

  console.log('7. rendering a horizontal, minimal, no-effect variant…');
  await fetch(`${BASE}/api/jobs/${up.job.id}/render`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clips: [{ start: clip.start, end: Math.min(clip.start + 6, clip.end), title: 'Horizontal test' }],
      style: { aspect: 'original', captions: 'minimal', progressBar: false, colorPop: false, fade: false, motion: false, vignette: false, grain: false, titleCard: false },
    }),
  });
  const second = await waitFor(up.job.id, (j) => j.renders?.length === 1 && j.status === 'ready');
  assert.ok(!second.renders[0].error, `render error: ${second.renders[0].error}`);
  const hFile = path.join(WORK_DIR, up.job.id, 'out', second.renders[0].name);
  const hInfo = await probe(hFile);
  assert.equal(hInfo.width, 1280);
  assert.equal(hInfo.height, 720);
  console.log(`   horizontal: ${hInfo.width}x${hInfo.height}, ${hInfo.duration.toFixed(2)}s`);

  console.log('\nSMOKE OK');
  console.log(JSON.stringify({ jobId: up.job.id, outFile, frame, serverLog: log.split('\n').slice(0, 5) }, null, 2));
  stop();
}

main().catch((err) => {
  console.error('SMOKE FAILED:', err.message);
  process.exit(1);
});
