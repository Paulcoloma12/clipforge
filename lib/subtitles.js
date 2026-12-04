/**
 * Build an ASS subtitle file for a clip: word-level caption cues with the
 * spoken word highlighted, plus optional title card.
 */

const assColor = (hex) => {
  const c = String(hex || '#ffffff').replace('#', '').padStart(6, '0');
  return `&H00${c.slice(4, 6)}${c.slice(2, 4)}${c.slice(0, 2)}`.toUpperCase();
};

const WHITE = '&H00FFFFFF';
const BLACK = '&H00000000';

const clean = (text) =>
  String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/[{}]/g, '')
    .replace(/[\r\n]+/g, ' ')
    .trim();

const stamp = (seconds) => {
  const t = Math.max(0, seconds);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = Math.floor(t % 60);
  const cs = Math.round((t - Math.floor(t)) * 100);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${h}:${pad(m)}:${pad(cs > 99 ? 99 : s)}.${pad(cs > 99 ? 99 : cs)}`;
};

/** Fill in word timings from segment text when whisper returns no word data. */
function wordsFromSegments(segments, clipStart, clipEnd) {
  const out = [];
  for (const seg of segments || []) {
    if (seg.end <= clipStart || seg.start >= clipEnd) continue;
    const start = Math.max(seg.start, clipStart);
    const end = Math.min(seg.end, clipEnd);
    const tokens = clean(seg.text).split(' ').filter(Boolean);
    if (!tokens.length) continue;
    const span = Math.max(0.2, end - start) / tokens.length;
    tokens.forEach((text, i) => {
      out.push({ text, start: start + i * span, end: start + (i + 1) * span });
    });
  }
  return out;
}

const PRESETS = {
  pop: { font: 'Anton', size: 0.052, bold: 0, border: 1, outline: 0.0034, shadow: 0.0012, marginV: 0.135, upper: true, words: 4, maxDur: 2.3 },
  box: { font: 'Inter', size: 0.040, bold: 1, border: 3, outline: 0.016, shadow: 0, marginV: 0.11, upper: false, words: 6, maxDur: 3.2 },
  minimal: { font: 'Inter', size: 0.038, bold: 0, border: 1, outline: 0.0022, shadow: 0.0016, marginV: 0.085, upper: false, words: 8, maxDur: 3.6 },
};

function groupWords(words, preset) {
  const cues = [];
  let current = [];
  let cueStart = null;

  const flush = () => {
    if (current.length) cues.push({ words: current, start: cueStart, end: current[current.length - 1].end });
    current = [];
    cueStart = null;
  };

  for (const word of words) {
    if (!current.length) cueStart = word.start;
    const prev = current[current.length - 1];
    const gap = prev ? word.start - prev.end : 0;
    const tooLong = word.end - cueStart > preset.maxDur;
    if (prev && (gap > 0.65 || current.length >= preset.words || tooLong)) flush();
    if (!current.length) cueStart = word.start;
    current.push(word);
    if (/[.!?]$/.test(word.text) && current.length >= 2) flush();
  }
  flush();
  return cues.filter((cue) => cue.end - cue.start > 0.08);
}

export function buildAss({ words = [], segments = [], clipStart = 0, clipEnd, width = 1080, height = 1920, style = {} }) {
  const duration = Math.max(0.4, (clipEnd ?? clipStart + 10) - clipStart);
  const kind = PRESETS[style.captions] ? style.captions : 'pop';
  const preset = PRESETS[kind];
  const accent = assColor(style.captionColor || '#ffd500');
  const fontScale = height;

  const relative = (words.length ? words : wordsFromSegments(segments, clipStart, clipEnd))
    .map((w) => ({
      text: preset.upper ? clean(w.text).toUpperCase() : clean(w.text),
      start: Math.max(0, w.start - clipStart),
      end: Math.min(duration, w.end - clipStart),
    }))
    .filter((w) => w.text && w.end > w.start + 0.02 && w.start < duration)
    .sort((a, b) => a.start - b.start);

  const captionStyle = `Style: Caption,${preset.font},${Math.round(fontScale * preset.size)},${WHITE},${WHITE},${BLACK},${
    kind === 'box' ? '&HA0000000' : '&H80000000'
  },${preset.bold},0,0,0,100,100,0,0,${preset.border},${Math.max(1, Math.round(fontScale * preset.outline))},${Math.round(
    fontScale * preset.shadow,
  )},2,${Math.round(width * 0.07)},${Math.round(width * 0.07)},${Math.round(height * preset.marginV)},1`;

  const titleStyle = `Style: Title,Anton,${Math.round(height * 0.034)},${WHITE},${WHITE},${BLACK},&H80000000,0,0,0,0,100,100,0,0,1,${Math.max(
    2,
    Math.round(height * 0.0028),
  )},0,8,${Math.round(width * 0.08)},${Math.round(width * 0.08)},${Math.round(height * 0.055)},1`;

  const events = [];

  const title = clean(style.title || '');
  if (style.titleCard && title) {
    events.push(
      `Dialogue: 0,${stamp(0)},${stamp(duration)},Title,,0,0,0,,{\\fad(220,220)}${title.toUpperCase()}`,
    );
  }

  for (const cue of groupWords(relative, preset)) {
    const cueWords = cue.words;
    for (let i = 0; i < cueWords.length; i += 1) {
      const start = i === 0 ? cueWords[0].start : cueWords[i].start;
      const end = i === cueWords.length - 1 ? cueWords[cueWords.length - 1].end : cueWords[i + 1].start;
      if (end - start < 0.04) continue;
      const text = cueWords
        .map((w, idx) =>
          idx === i ? `{\\c${accent}\\fscx106\\fscy106}${w.text}{\\c${WHITE}\\fscx100\\fscy100}` : w.text,
        )
        .join(' ');
      events.push(`Dialogue: 0,${stamp(start)},${stamp(end)},Caption,,0,0,0,,{\\fad(50,50)}${text}`);
    }
  }

  return `[Script Info]
Title: ClipForge captions
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
${captionStyle}
${titleStyle}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join('\n')}
`;
}
