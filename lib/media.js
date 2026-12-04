import fs from 'node:fs';
import path from 'node:path';
import { run, tail } from './proc.js';
import { ffmpegPath, ffprobePath, ytDlp } from './config.js';

const FFMPEG = () => ffmpegPath();
const FFPROBE = () => ffprobePath();

export class MediaError extends Error {}

export async function probe(file) {
  const out = await run(FFPROBE(), [
    '-v', 'error',
    '-show_streams',
    '-show_format',
    '-of', 'json',
    file,
  ]);
  if (out.code !== 0) {
    throw new MediaError(`Could not read the video file. ${tail(out.stderr, 4)}`);
  }
  const info = JSON.parse(out.stdout || '{}');
  const streams = info.streams || [];
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');
  const duration = Number(info.format?.duration || video?.duration || 0);
  if (!video) throw new MediaError('That file has no video track.');
  const fpsRaw = video.avg_frame_rate || video.r_frame_rate || '30/1';
  const [num, den] = fpsRaw.split('/').map(Number);
  return {
    duration,
    width: Number(video.width),
    height: Number(video.height),
    fps: den ? Math.round((num / den) * 100) / 100 : 30,
    hasAudio: Boolean(audio),
    sizeBytes: Number(info.format?.size || 0),
    title: info.format?.tags?.title || null,
  };
}

export async function extractPoster(source, at, outPath) {
  const out = await run(FFMPEG(), [
    '-hide_banner', '-y',
    '-ss', String(Math.max(0, at)),
    '-i', source,
    '-frames:v', '1',
    '-vf', 'scale=640:-2',
    '-q:v', '3',
    outPath,
  ]);
  return out.code === 0;
}

/** Cut the audio into API-sized mono mp3 chunks. */
export async function extractAudioChunks(source, outDir, { chunkSeconds = 540, duration, onProgress } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const total = duration || 0;
  const chunks = [];
  if (!total) return chunks;

  const count = Math.max(1, Math.ceil(total / chunkSeconds));
  for (let i = 0; i < count; i += 1) {
    const start = i * chunkSeconds;
    const length = Math.min(chunkSeconds, total - start);
    if (length < 0.5) break;
    const file = path.join(outDir, `chunk-${String(i).padStart(3, '0')}.mp3`);
    const out = await run(FFMPEG(), [
      '-hide_banner', '-y', '-nostats',
      '-ss', start.toFixed(3),
      '-t', length.toFixed(3),
      '-i', source,
      '-vn',
      '-ac', '1',
      '-ar', '16000',
      '-b:a', '48k',
      '-f', 'mp3',
      file,
    ]);
    if (out.code !== 0 || !fs.existsSync(file)) {
      throw new MediaError(`Audio extraction failed. ${tail(out.stderr, 4)}`);
    }
    chunks.push({ file, start, duration: length });
    onProgress?.((i + 1) / count);
  }
  return chunks;
}

export async function downloadVideo(url, outDir, { onProgress, maxHeight = 1080 } = {}) {
  const dl = await ytDlp();
  if (!dl) {
    throw new MediaError('yt-dlp is not available on this machine (run `npm install`).');
  }
  fs.mkdirSync(outDir, { recursive: true });
  const template = path.join(outDir, 'source.%(ext)s');
  const format = [
    `bv*[height<=${maxHeight}][ext=mp4]+ba[ext=m4a]`,
    `b[height<=${maxHeight}][ext=mp4]`,
    `bv*[height<=${maxHeight}]+ba`,
    'b',
  ].join('/');

  const out = await run(
    dl.bin,
    [
      ...dl.prefix,
      '--no-playlist',
      '--no-warnings',
      '--newline',
      '--no-mtime',
      '--restrict-filenames',
      ...(process.env.YTDLP_COOKIES ? ['--cookies', process.env.YTDLP_COOKIES] : []),
      '--write-info-json',
      '--merge-output-format', 'mp4',
      '--ffmpeg-location', ffmpegPath(),
      '-f', format,
      '-o', template,
      '--', url,
    ],
    {
      cwd: outDir,
      onLine: (line) => {
        const m = line.match(/\[download\]\s+([\d.]+)%/);
        if (m) onProgress?.(Number(m[1]) / 100);
      },
    },
  );

  if (out.code !== 0) {
    const err = `${out.stderr}\n${out.stdout}`;
    if (/Sign in to confirm|bot/i.test(err)) {
      throw new MediaError(
        'YouTube asked for sign-in for this request (common from server IPs). Try a local file upload, or run the app on your own machine with a cookies file.',
      );
    }
    if (/Private video|Video unavailable|not available|404/i.test(err)) {
      throw new MediaError('That video is unavailable, private, or region locked.');
    }
    throw new MediaError(`Download failed. ${tail(err, 6)}`);
  }

  const files = fs.readdirSync(outDir);
  const media = files.find((f) => /^source\.(mp4|mkv|webm|mov|m4v)$/i.test(f));
  if (!media) throw new MediaError('Download finished but no video file was produced.');

  let title = null;
  const infoFile = files.find((f) => f.endsWith('.info.json'));
  if (infoFile) {
    try {
      const info = JSON.parse(fs.readFileSync(path.join(outDir, infoFile), 'utf8'));
      title = info.title || null;
    } catch {
      /* optional metadata */
    }
  }
  return { file: path.join(outDir, media), title };
}

/** #rrggbb -> 0xrrggbb (ffmpeg filter colour syntax) */
const FF_COLOR = (hex) => {
  const clean = String(hex || '#ffffff').replace('#', '').padStart(6, '0');
  return `0x${clean.toLowerCase()}`;
};

// Keep filter paths free of the characters ffmpeg's filter parser treats as syntax.
export const filterPath = (p) =>
  p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'").replace(/,/g, '\\,');

/**
 * Render one clip: trim, reframe, effects, burned-in captions, loudness normalisation.
 */
export async function renderClip({
  source,
  outPath,
  start,
  end,
  words = [],
  segments = [],
  style = {},
  meta = {},
  onProgress,
  workDir,
}) {
  const s = {
    aspect: 'original',
    captions: 'pop',
    captionColor: '#ffd500',
    progressBar: true,
    colorPop: true,
    vignette: false,
    grain: false,
    fade: true,
    motion: false,
    titleCard: false,
    title: '',
    ...style,
  };

  const duration = Math.max(0.4, end - start);
  const vertical = s.aspect === 'vertical' || s.aspect === 'vertical-crop';
  const W = vertical ? 1080 : 1280;
  const H = vertical ? 1920 : 720;

  const { buildAss } = await import('./subtitles.js');
  const assPath = path.join(workDir, `${path.basename(outPath, '.mp4')}.ass`);
  const ass = buildAss({
    words: words.filter((w) => w.end > start - 0.2 && w.start < end + 0.2),
    segments,
    clipStart: start,
    clipEnd: end,
    width: W,
    height: H,
    style: s,
  });
  fs.writeFileSync(assPath, ass);

  const filters = [];
  const src = '[0:v]';

  filters.push(`${src}fps=30,setsar=1,scale='min(iw,1920)':-2[in0]`);

  if (!vertical) {
    filters.push(
      `[in0]scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=bicubic,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black[canvas]`,
    );
  } else if (s.aspect === 'vertical-crop') {
    filters.push(
      `[in0]scale=${W}:${H}:force_original_aspect_ratio=increase:flags=bicubic,crop=${W}:${H}[canvas]`,
    );
  } else {
    filters.push(
      `[in0]split=2[bgsrc][fgsrc]`,
      `[bgsrc]scale=${W}:${H}:force_original_aspect_ratio=increase:flags=bicubic,crop=${W}:${H},boxblur=26:2,eq=brightness=-0.12:saturation=1.2[bg]`,
      `[fgsrc]scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=bicubic[fg]`,
      `[bg][fg]overlay=(W-w)/2:(H-h)/2:format=auto[canvas]`,
    );
  }

  let v = 'canvas';
  let n = 0;
  const step = (label, chain) => {
    const out = `v${(n += 1)}`;
    filters.push(`[${v}]${chain}[${out}]`);
    v = out;
    return label;
  };

  if (s.motion) {
    filters.push(
      `[${v}]zoompan=z='min(1.0+on*0.0009,1.10)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${W}x${H}:fps=30[zoom]`,
    );
    v = 'zoom';
  }
  if (s.colorPop) step('color', 'eq=contrast=1.08:saturation=1.25:gamma=0.99,unsharp=3:3:0.35');
  if (s.vignette) step('vignette', 'vignette=PI/4.6');
  if (s.grain) step('grain', 'noise=alls=7:allf=t+u');
  if (s.fade) {
    const fadeOutAt = Math.max(0.1, duration - 0.55);
    step('fade', `fade=t=in:st=0:d=0.35,fade=t=out:st=${fadeOutAt.toFixed(3)}:d=0.5`);
  }
  if (s.progressBar) {
    const barH = Math.max(4, Math.round(H * 0.006));
    step(
      'bar',
      `drawbox=x=0:y=ih-${barH}:w=iw*t/${duration.toFixed(3)}:h=${barH}:color=${FF_COLOR(s.captionColor)}@0.95:t=fill`,
    );
  }
  if (s.captions && s.captions !== 'none') {
    const fontsDir = meta.fontsDir || '.';
    step('captions', `ass=filename=${filterPath(assPath)}:fontsdir=${filterPath(fontsDir)}`);
  }

  const audioIn = meta.hasAudio ? '[0:a]' : null;

  const args = ['-hide_banner', '-y', '-nostats', '-progress', 'pipe:1'];
  args.push('-ss', start.toFixed(3), '-t', duration.toFixed(3), '-i', source);
  if (!audioIn) {
    args.push('-f', 'lavfi', '-t', duration.toFixed(3), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
  }

  const graph = filters.join(';');
  const withAudio = audioIn
    ? `${graph};${audioIn}loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000[aout]`
    : `${graph};[1:a]loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000[aout]`;

  args.push(
    '-filter_complex', withAudio,
    '-map', `[${v}]`,
    '-map', '[aout]',
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '20',
    '-profile:v', 'high',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '48000',
    '-movflags', '+faststart',
    outPath,
  );

  const out = await run(FFMPEG(), args, {
    onLine: (line) => {
      const m = line.match(/^out_time_us=(\d+)/);
      if (m && onProgress) onProgress(Math.min(1, Number(m[1]) / 1e6 / duration));
    },
  });

  if (out.code !== 0 || !fs.existsSync(outPath)) {
    throw new MediaError(`Render failed. ${tail(out.stderr, 8)}`);
  }
  return outPath;
}
