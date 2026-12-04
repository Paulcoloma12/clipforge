const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const state = {
  job: null,
  selected: new Set(),
  style: {
    aspect: 'vertical',
    captions: 'pop',
    captionColor: '#ffd500',
    progressBar: true,
    colorPop: true,
    fade: true,
    motion: false,
    vignette: false,
    grain: false,
    titleCard: false,
  },
  health: null,
  pollTimer: null,
  busy: false,
  autoSelected: null,
};

const LS = {
  key: 'clipforge.apiKey',
  analyzeModel: 'clipforge.analyzeModel',
  transcribeModel: 'clipforge.transcribeModel',
  style: 'clipforge.style',
};

/* ---------- helpers ---------- */

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null) node.setAttribute(k, v);
  }
  for (const child of [].concat(children)) if (child) node.append(child);
  return node;
}

const fmt = (seconds) => {
  const t = Math.max(0, Number(seconds) || 0);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = Math.floor(t % 60);
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
};

let toastTimer;
function toast(message, kind = '') {
  const node = $('#toast');
  node.textContent = message;
  node.className = `toast ${kind}`;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.hidden = true;
  }, kind === 'err' ? 8000 : 4200);
}

async function api(pathname, options = {}) {
  const res = await fetch(pathname, options);
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* non json */
  }
  if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
  return data;
}

function setBar(prefix, progress, message) {
  const pct = Math.round(Math.max(0, Math.min(1, progress || 0)) * 100);
  $(`#${prefix}ProgressBar`).style.width = `${pct}%`;
  $(`#${prefix}ProgressPct`).textContent = `${pct}%`;
  $(`#${prefix}ProgressText`).textContent = message || 'Working…';
}

function showProgress(which) {
  for (const name of ['source', 'analyze', 'render']) {
    $(`#${name}Progress`).hidden = name !== which;
  }
  if (!which) for (const name of ['source', 'analyze', 'render']) $(`#${name}Progress`).hidden = true;
}

function setBusy(busy) {
  state.busy = busy;
  $('#fetchBtn').disabled = busy && state.job?.status === 'working';
  $('#analyzeBtn').disabled = busy;
  updateRenderButton();
}

function updateRenderButton() {
  const ready = Boolean(state.job?.source) && state.selected.size > 0 && !state.busy;
  $('#renderBtn').disabled = !ready;
}

/* ---------- health ---------- */

async function loadHealth() {
  try {
    state.health = await api('/api/health');
    const h = state.health;
    const dot = $('#statusDot');
    if (!h.ffmpeg) {
      dot.className = 'dot bad';
      $('#statusText').textContent = 'ffmpeg missing';
    } else if (!h.ytDlp) {
      dot.className = 'dot warn';
      $('#statusText').textContent = 'uploads only (no yt-dlp)';
    } else if (!h.groqKeyConfigured && !localStorage.getItem(LS.key)) {
      dot.className = 'dot warn';
      $('#statusText').textContent = 'add a Groq key';
    } else {
      dot.className = 'dot ok';
      $('#statusText').textContent = h.mockAi ? 'mock AI mode' : 'ready';
    }
    $('#engineHint').textContent = h.groqKeyConfigured
      ? 'Groq key loaded from the server environment.'
      : 'Add a Groq API key in settings to analyze.';
  } catch (err) {
    $('#statusDot').className = 'dot bad';
    $('#statusText').textContent = 'server offline';
  }
}

/* ---------- source ---------- */

function resetUI() {
  clearInterval(state.pollTimer);
  state.pollTimer = null;
  state.job = null;
  state.selected.clear();
  $('#previewCard').hidden = true;
  $('#analyzeCard').hidden = true;
  $('#resultsCard').hidden = true;
  $('#outputCard').hidden = true;
  $('#sourceVideo').removeAttribute('src');
  showProgress(null);
  setBusy(false);
}

async function startFromResponse(data) {
  state.job = data.job;
  renderJob(state.job);
  if (state.job.status === 'ready') finishStep(state.job);
  else poll(state.job.id);
}

async function loadUrl() {
  const url = $('#urlInput').value.trim();
  if (!url) return toast('Paste a video link first.', 'err');
  try {
    setBusy(true);
    showProgress('source');
    setBar('source', 0, 'Contacting the video host…');
    const data = await api('/api/jobs/url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    await startFromResponse(data);
  } catch (err) {
    showProgress(null);
    setBusy(false);
    toast(err.message, 'err');
  }
}

async function uploadFile(file) {
  if (!file) return;
  try {
    setBusy(true);
    showProgress('source');
    setBar('source', 0.4, `Uploading ${file.name}…`);
    const form = new FormData();
    form.append('file', file);
    const res = await fetch('/api/jobs/upload', { method: 'POST', body: form });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.error || 'Upload failed');
    await startFromResponse(data);
  } catch (err) {
    showProgress(null);
    setBusy(false);
    toast(err.message, 'err');
  }
}

/* ---------- polling ---------- */

function poll(jobId) {
  clearInterval(state.pollTimer);
  state.pollTimer = setInterval(async () => {
    try {
      const { job } = await api(`/api/jobs/${jobId}`);
      state.job = job;
      renderJob(job);
      if (job.status !== 'working') {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
        finishStep(job);
      }
    } catch (err) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
      setBusy(false);
      showProgress(null);
      toast(err.message, 'err');
    }
  }, 1100);
}

function finishStep(job) {
  showProgress(null);
  setBusy(false);
  if (job.status === 'error') {
    toast(job.error || 'Something went wrong', 'err');
    return;
  }
  if (job.phase === 'idle' && job.renders?.length) {
    const ok = job.renders.filter((r) => !r.error).length;
    toast(`Rendered ${ok} clip${ok === 1 ? '' : 's'}`, 'ok');
    $('#outputCard').hidden = false;
    $('#outputCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

/* ---------- rendering the job state ---------- */

function renderJob(job) {
  if (job.status === 'working') {
    setBusy(true);
    if (job.phase === 'render') {
      showProgress('render');
      setBar('render', job.progress, job.message);
    } else if (job.phase === 'transcribe' || job.phase === 'analyze') {
      showProgress('analyze');
      setBar('analyze', job.progress, job.message);
    } else {
      showProgress('source');
      setBar('source', job.progress, job.message);
    }
  }

  if (job.source?.videoUrl) {
    const video = $('#sourceVideo');
    if (!video.getAttribute('src')) {
      video.src = job.source.videoUrl;
      video.poster = job.source.posterUrl || '';
    }
    $('#sourceTitle').textContent = job.source.title || 'Preview';
    const chips = [];
    chips.push(el('span', { class: 'chip', text: fmt(job.source.duration) }));
    chips.push(el('span', { class: 'chip', text: `${job.source.width}×${job.source.height}` }));
    if (job.source.sizeMb) chips.push(el('span', { class: 'chip', text: `${job.source.sizeMb} MB` }));
    chips.push(el('span', { class: 'chip', text: job.source.hasAudio ? 'audio ✓' : 'no audio' }));
    if (job.transcript) {
      chips.push(
        el('span', {
          class: 'chip',
          text: `transcript: ${job.transcript.wordCount} words${job.transcript.language ? ` · ${job.transcript.language}` : ''}`,
        }),
      );
    }
    $('#sourceMeta').replaceChildren(...chips);
    $('#previewCard').hidden = false;
    $('#analyzeCard').hidden = false;
  }

  if (job.candidates?.length) {
    $('#resultsCard').hidden = false;
    if (!state.selected.size && state.autoSelected !== job.id) {
      state.autoSelected = job.id;
      for (const cand of job.candidates.slice(0, 3)) state.selected.add(cand.id);
    }
    if (job.transcript) {
      const note = $('#transcriptNote');
      note.hidden = false;
      note.textContent = `Whisper heard ${job.transcript.wordCount} words in ${
        job.transcript.language || 'an unknown language'
      }. Scores come from ${localStorage.getItem(LS.analyzeModel) || 'the Groq chat model'}.`;
    }
    renderCandidates(job);
  }

  if (job.renders?.length) {
    $('#outputCard').hidden = false;
    renderOutput(job);
  }
}

function renderCandidates(job) {
  const list = $('#candidateList');
  list.replaceChildren();

  for (const cand of job.candidates) {
    const selected = state.selected.has(cand.id);
    const score = el('div', {
      class: 'score',
      'data-score': cand.score,
      style: `--value:${cand.score}`,
      title: `${cand.score}/100 viral score`,
    });

    const startInput = el('input', {
      type: 'number',
      step: '0.1',
      min: '0',
      value: cand.start.toFixed(1),
      onchange: (e) => {
        cand.start = Math.max(0, Number(e.target.value) || 0);
        if (cand.end <= cand.start) cand.end = Math.min(job.source.duration, cand.start + 5);
        e.target.value = cand.start.toFixed(1);
        updateRenderButton();
      },
    });
    const endInput = el('input', {
      type: 'number',
      step: '0.1',
      min: '0',
      value: cand.end.toFixed(1),
      onchange: (e) => {
        cand.end = Math.min(job.source.duration, Number(e.target.value) || 0);
        if (cand.end <= cand.start) cand.start = Math.max(0, cand.end - 5);
        e.target.value = cand.end.toFixed(1);
        updateRenderButton();
      },
    });

    const check = el('input', {
      type: 'checkbox',
      checked: selected ? '' : undefined,
      onchange: (e) => {
        if (e.target.checked) state.selected.add(cand.id);
        else state.selected.delete(cand.id);
        card.classList.toggle('selected', e.target.checked);
        updateSelectedCount();
        updateRenderButton();
      },
    });
    check.checked = selected;

    const card = el('div', { class: `candidate${selected ? ' selected' : ''}` }, [
      score,
      el('div', { class: 'cand-body' }, [
        el('div', { class: 'cand-top' }, [
          el('div', {}, [
            el('h3', { class: 'cand-title', text: cand.title }),
            cand.hook ? el('p', { class: 'cand-hook', text: `“${cand.hook}”` }) : null,
          ]),
          el('label', { class: 'check' }, [check, 'Use']),
        ]),
        cand.preview
          ? el('p', { class: 'hint', text: cand.preview.slice(0, 180) + (cand.preview.length > 180 ? '…' : '') })
          : null,
        el('div', { class: 'cand-reasons' }, [
          ...(cand.reasons || []).map((r) => el('span', { class: 'reason', text: r })),
          ...(cand.tags || []).map((t) => el('span', { class: 'reason tag', text: `#${t}` })),
        ]),
        el('div', { class: 'cand-times' }, [
          el('span', { text: 'in' }),
          startInput,
          el('span', { text: 'out' }),
          endInput,
          el('span', { text: `· ${(cand.end - cand.start).toFixed(1)}s` }),
          el('div', { class: 'cand-actions' }, [
            el('button', {
              class: 'mini-btn',
              text: 'Preview',
              onclick: () => {
                const video = $('#sourceVideo');
                video.currentTime = Math.max(0, Number(startInput.value) - 0.3);
                video.play().catch(() => {});
                $('#previewCard').scrollIntoView({ behavior: 'smooth', block: 'center' });
              },
            }),
            el('button', {
              class: 'mini-btn',
              text: 'Render this',
              onclick: async () => {
                state.selected = new Set([cand.id]);
                renderCandidates(state.job);
                updateSelectedCount();
                updateRenderButton();
                await startRender();
              },
            }),
          ]),
        ]),
      ]),
    ]);
    list.append(card);
  }

  $('#selectAllBtn').textContent = state.selected.size === job.candidates.length ? 'Clear' : 'Select all';
  updateSelectedCount();
  updateRenderButton();
}

function updateSelectedCount() {
  $('#selectedCount').textContent = `${state.selected.size} selected`;
}

function renderOutput(job) {
  const grid = $('#renderGrid');
  grid.replaceChildren();
  const ok = job.renders.filter((r) => !r.error).length;
  const failed = job.renders.length - ok;
  $('#outputNote').textContent = `${ok} ready${failed ? ` · ${failed} failed` : ''}`;

  for (const item of job.renders) {
    if (item.error) {
      grid.append(el('div', { class: 'render-item' }, [el('div', { class: 'render-error', text: `${item.title}: ${item.error}` })]));
      continue;
    }
    grid.append(
      el('div', { class: 'render-item' }, [
        el('video', {
          src: item.url,
          poster: item.posterUrl || '',
          controls: '',
          preload: 'metadata',
          playsinline: '',
        }),
        el('div', { class: 'render-body' }, [
          el('h3', { text: item.title }),
          el('div', {
            class: 'render-meta',
            text: `${fmt(item.start)}–${fmt(item.end)} · ${item.duration}s · ${item.width}×${item.height} · ${item.sizeMb} MB`,
          }),
          el('div', { class: 'render-actions' }, [
            el('a', { class: 'mini-btn', href: item.url, download: item.name, text: 'Download' }),
            el('button', {
              class: 'mini-btn',
              text: 'Copy link',
              onclick: async () => {
                try {
                  await navigator.clipboard.writeText(new URL(item.url, location.origin).href);
                  toast('Link copied', 'ok');
                } catch {
                  toast('Could not copy', 'err');
                }
              },
            }),
          ]),
        ]),
      ]),
    );
  }
}

/* ---------- actions ---------- */

async function runAnalyze() {
  if (!state.job?.id) return;
  const key = $('#apiKey').value.trim();
  if (!key && !state.health?.groqKeyConfigured) {
    $('#settingsPanel').hidden = false;
    $('#settingsBtn').setAttribute('aria-expanded', 'true');
    return toast('Add your Groq API key in settings first.', 'err');
  }
  try {
    setBusy(true);
    showProgress('analyze');
    setBar('analyze', 0.02, 'Extracting audio…');
    state.selected.clear();
    state.autoSelected = null;
    $('#outputCard').hidden = true;
    const { job } = await api(`/api/jobs/${state.job.id}/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apiKey: key || undefined,
        analyzeModel: $('#analyzeModel').value,
        transcribeModel: $('#transcribeModel').value,
        clipCount: Number($('#clipCount').value),
        minSeconds: Number($('#minSeconds').value),
        maxSeconds: Number($('#maxSeconds').value),
        language: $('#language').value || undefined,
        focus: $('#focus').value.trim(),
      }),
    });
    state.job = job;
    poll(job.id);
  } catch (err) {
    showProgress(null);
    setBusy(false);
    toast(err.message, 'err');
  }
}

function collectClips() {
  return (state.job?.candidates || [])
    .filter((c) => state.selected.has(c.id))
    .map((c) => ({ start: c.start, end: c.end, title: c.title, hook: c.hook }));
}

async function startRender() {
  if (!state.job?.id) return;
  const clips = collectClips();
  if (!clips.length) return toast('Select at least one clip.', 'err');
  try {
    setBusy(true);
    showProgress('render');
    setBar('render', 0, 'Warming up ffmpeg…');
    const { job } = await api(`/api/jobs/${state.job.id}/render`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clips, style: state.style }),
    });
    state.job = job;
    poll(job.id);
  } catch (err) {
    showProgress(null);
    setBusy(false);
    toast(err.message, 'err');
  }
}

/* ---------- style controls ---------- */

function bindSegmented(id, key, onChange) {
  const group = $(`#${id}`);
  group.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-value]');
    if (!btn) return;
    for (const b of group.querySelectorAll('button')) b.classList.toggle('active', b === btn);
    state.style[key] = btn.dataset.value;
    persistStyle();
    onChange?.(btn.dataset.value);
  });
}

function persistStyle() {
  localStorage.setItem(LS.style, JSON.stringify(state.style));
}

function restoreStyle() {
  try {
    const saved = JSON.parse(localStorage.getItem(LS.style) || 'null');
    if (saved && typeof saved === 'object') Object.assign(state.style, saved);
  } catch {
    /* ignore */
  }
  for (const btn of $$('#aspectGroup button')) {
    btn.classList.toggle('active', btn.dataset.value === state.style.aspect);
  }
  for (const btn of $$('#captionsGroup button')) {
    btn.classList.toggle('active', btn.dataset.value === state.style.captions);
  }
  for (const btn of $$('#colorRow button')) {
    btn.classList.toggle('active', btn.dataset.color === state.style.captionColor);
  }
  const fx = {
    fxProgressBar: 'progressBar',
    fxColorPop: 'colorPop',
    fxFade: 'fade',
    fxMotion: 'motion',
    fxVignette: 'vignette',
    fxGrain: 'grain',
    fxTitleCard: 'titleCard',
  };
  for (const [id, key] of Object.entries(fx)) {
    const input = $(`#${id}`);
    if (input) input.checked = Boolean(state.style[key]);
  }
}

/* ---------- wiring ---------- */

function init() {
  // settings
  $('#apiKey').value = localStorage.getItem(LS.key) || '';
  $('#analyzeModel').value = localStorage.getItem(LS.analyzeModel) || 'openai/gpt-oss-120b';
  $('#transcribeModel').value = localStorage.getItem(LS.transcribeModel) || 'whisper-large-v3-turbo';

  $('#settingsBtn').addEventListener('click', () => {
    const panel = $('#settingsPanel');
    panel.hidden = !panel.hidden;
    $('#settingsBtn').setAttribute('aria-expanded', String(!panel.hidden));
  });
  $('#apiKey').addEventListener('change', () => {
    const value = $('#apiKey').value.trim();
    if (value) localStorage.setItem(LS.key, value);
    else localStorage.removeItem(LS.key);
  });
  $('#analyzeModel').addEventListener('change', (e) => localStorage.setItem(LS.analyzeModel, e.target.value));
  $('#transcribeModel').addEventListener('change', (e) => localStorage.setItem(LS.transcribeModel, e.target.value));

  // source tabs
  for (const tab of $$('.tab')) {
    tab.addEventListener('click', () => {
      for (const t of $$('.tab')) t.classList.toggle('active', t === tab);
      for (const panel of $$('.tab-panel')) panel.hidden = panel.dataset.panel !== tab.dataset.tab;
    });
  }

  $('#fetchBtn').addEventListener('click', loadUrl);
  $('#urlInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') loadUrl();
  });

  const dropzone = $('#dropzone');
  dropzone.addEventListener('click', () => $('#fileInput').click());
  $('#fileInput').addEventListener('change', (e) => uploadFile(e.target.files?.[0]));
  for (const evt of ['dragenter', 'dragover']) {
    dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropzone.classList.add('drag');
    });
  }
  for (const evt of ['dragleave', 'drop']) {
    dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropzone.classList.remove('drag');
    });
  }
  dropzone.addEventListener('drop', (e) => uploadFile(e.dataTransfer?.files?.[0]));

  $('#analyzeBtn').addEventListener('click', runAnalyze);
  $('#renderBtn').addEventListener('click', startRender);
  $('#resetBtn').addEventListener('click', async () => {
    const id = state.job?.id;
    resetUI();
    if (id) fetch(`/api/jobs/${id}`, { method: 'DELETE' }).catch(() => {});
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  $('#selectAllBtn').addEventListener('click', () => {
    const job = state.job;
    if (!job?.candidates) return;
    if (state.selected.size === job.candidates.length) state.selected.clear();
    else state.selected = new Set(job.candidates.map((c) => c.id));
    renderCandidates(job);
  });

  bindSegmented('aspectGroup', 'aspect');
  bindSegmented('captionsGroup', 'captions');
  $('#colorRow').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-color]');
    if (!btn) return;
    for (const b of $$('#colorRow button')) b.classList.toggle('active', b === btn);
    state.style.captionColor = btn.dataset.color;
    persistStyle();
  });
  const fx = {
    fxProgressBar: 'progressBar',
    fxColorPop: 'colorPop',
    fxFade: 'fade',
    fxMotion: 'motion',
    fxVignette: 'vignette',
    fxGrain: 'grain',
    fxTitleCard: 'titleCard',
  };
  for (const [id, key] of Object.entries(fx)) {
    $(`#${id}`).addEventListener('change', (e) => {
      state.style[key] = e.target.checked;
      persistStyle();
    });
  }

  restoreStyle();
  updateSelectedCount();
  updateRenderButton();
  loadHealth();
}

init();
