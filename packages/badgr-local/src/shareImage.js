// The shareable result images, drawn as SVG from saved results: a 1200 x 630 setup card and a portrait benchmark card. Local only: nothing here is uploaded, and the
// profile holds no hostname, address, path, prompt or reply, so none can appear. It says what was tested, and that this is a small
// sample, so a speed figure is never read as proof that answers are good.
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const gb = (bytes) => (Number.isFinite(bytes) ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : 'Unavailable');
const TASK_LABEL = { chat: 'Chat', coding: 'Coding' };
export const SHARE_NOTE = 'A small sample, not a benchmark. Speed alone does not show answer quality.';

/** @param {object} profile a saved profile (see ProfileStore) @param {{comparedWith?: string}} [opts] */
export function shareSvg(profile, opts = {}) {
  if (profile.task === 'benchmark') return showdownSvg(profile);
  const h = profile.hardware ?? {}, m = profile.measured ?? {}, r = profile.results ?? {};
  const gpu = h.gpu ? `${h.gpu}${Number.isFinite(h.gpuMemoryMb) ? ` · ${(h.gpuMemoryMb / 1024).toFixed(0)} GB` : ''}` : `${h.accelerator === 'apple-silicon' ? 'Apple silicon' : 'No GPU'} · ${gb(h.ramBytes)} RAM`;
  const tps = Number.isFinite(m.decodeTokensPerSecond) ? `${m.decodeTokensPerSecond} tokens/sec` : 'Unavailable';
  const first = Number.isFinite(m.firstResponseMs) ? `${(m.firstResponseMs / 1000).toFixed(2)} sec` : 'Unavailable';
  const mem = Number.isFinite(m.memoryInUseBytes) ? `${gb(m.memoryInUseBytes)} (${m.memorySource === 'gpu' ? 'GPU' : 'RAM'}, whole computer)` : 'Unavailable';
  const model = String(profile.model ?? '').replace(/^hf\.co\//, '');
  const rows = [
    ['Computer', gpu],
    ['Model', `${model}${profile.quantization ? ` · ${profile.quantization}` : ''}`],
    ['Runtime', profile.runtime ?? 'Unavailable'],
    [`${TASK_LABEL[profile.task] ?? 'Task'} check`, `${r.passed} of ${r.total} small tasks passed`],
    ['Speed', tps], ['First response', first], ['Memory used', mem],
  ];
  const date = String(profile.testedAt ?? '').slice(0, 10);
  const body = rows.map(([k, v], i) => `<text x="70" y="${194 + i * 52}" class="k">${esc(k)}</text><text x="390" y="${194 + i * 52}" class="v">${esc(v)}</text>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" role="img" aria-label="${esc(`Local AI setup result: ${model}`)}">
<style>text{font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif}.k{fill:#8b94a7;font-size:24px}.v{fill:#f2f4f8;font-size:28px;font-weight:600}.t{fill:#f2f4f8;font-size:40px;font-weight:700}.s{fill:#8b94a7;font-size:21px}</style>
<rect width="1200" height="630" fill="#0c0e13"/><rect x="30" y="30" width="1140" height="570" rx="22" fill="#12151c" stroke="#232938" stroke-width="2"/>
<text x="70" y="104" class="t">My local AI setup</text>
<text x="70" y="146" class="s">${esc(`${TASK_LABEL[profile.task] ?? ''} setup, tested on this computer${opts.comparedWith ? `, compared with ${opts.comparedWith}` : ''}`)}</text>
${body}
<text x="70" y="582" class="s">${esc(SHARE_NOTE)}</text>
<text x="1130" y="582" class="s" text-anchor="end">${esc(`Check v${profile.checkVersion ?? 1} · ${date}`)}</text>
</svg>
`;
}

/* The benchmark card: portrait, for phone feeds. It grows with the number of models, so every compared model is on it. */
const WIDTH = 1080;
const CATEGORIES = [['coding', 'CODING'], ['reasoning', 'REASONING'], ['general', 'GENERAL'], ['speed', 'FASTEST']];
const BAR = { coding: '#a78bfa', reasoning: '#34d399', general: '#fbbf24', speed: '#38bdf8' };
const cut = (v, n) => { const s = String(v ?? ''); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
const has = (v) => Number.isFinite(v);
const txt = (x, y, size, fill, value, { weight = 400, anchor = 'start', spacing = 0 } = {}) => `<text x="${x}" y="${y}" font-size="${size}" fill="${fill}" font-weight="${weight}" text-anchor="${anchor}"${spacing ? ` letter-spacing="${spacing}"` : ''}>${esc(value)}</text>`;
const box = (x, y, w, h, fill, stroke = 'none', r = 16) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}" stroke="${stroke}" stroke-width="2"/>`;
const bar = (x, y, w, share, fill) => box(x, y, w, 10, '#263247', 'none', 5) + (share > 0 ? box(x, y, Math.max(10, Math.round(w * Math.min(1, share))), 10, fill, 'none', 5) : '');
const speed = (v) => (has(v) ? `${v} tok/s` : 'Unavailable');
const latency = (ms) => (has(ms) ? (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`) : 'Unavailable');
const score = (s) => (s && s.of ? `${s.correct}/${s.of}` : 'Unavailable');
const took = (s) => (!has(s) ? 'Unavailable' : s < 90 ? `${s} s` : `${Math.round(s / 60)} min`);
const peak = (m) => [has(m.ramBytes) && m.ramBytes > 0 ? `${gb(m.ramBytes)} ${m.unified ? 'unified' : 'RAM'}` : null, has(m.vramBytes) && m.vramBytes > 0 ? `${gb(m.vramBytes)} VRAM` : null].filter(Boolean).join(' + ') || 'Unavailable';

function hardwareTiles(h) {
  const apple = h.accelerator === 'apple-silicon';
  return [
    ['CPU', h.cpu ?? 'Unavailable'],
    ['GPU', h.gpu ?? (apple ? `${h.cpu ?? 'Apple silicon'} GPU` : 'Unavailable')],
    ['RAM', gb(h.ramBytes)],
    ['VRAM', has(h.gpuMemoryMb) && h.gpuMemoryMb > 0 ? gb(h.gpuMemoryMb * 1024 ** 2) : apple ? 'Shared with RAM' : 'Unavailable'],
  ];
}

export function showdownSvg(p) {
  const models = p.models ?? [];
  const full = models.filter((m) => m.status === 'complete');
  const screened = models.filter((m) => m.status === 'screened');
  const other = models.filter((m) => m.status !== 'complete' && m.status !== 'screened');
  const best = full[0];
  const top = Math.max(0, ...[...full, ...screened].map((m) => (has(m.tokensPerSecond) ? m.tokensPerSecond : 0)));
  const out = [];
  let y = 80;
  const section = (title) => { out.push(txt(60, y + 26, 22, '#7dd3fc', title, { weight: 800, spacing: 3 })); y += 48; };

  out.push(txt(60, y, 24, '#7dd3fc', '◈ BADGR BENCHMARK', { weight: 800, spacing: 4 }), txt(1020, y, 22, '#94a3b8', String(p.evalVersion ?? '').toUpperCase(), { weight: 700, anchor: 'end', spacing: 2 }));
  out.push(`<text x="60" y="${y + 100}" font-size="82" fill="#f8fafc" font-weight="900" textLength="960" lengthAdjust="spacingAndGlyphs">LOCAL LLM SHOWDOWN</text>`);
  const tested = full.length + screened.length;
  out.push(txt(60, y + 144, 26, '#94a3b8', `${tested} ${tested === 1 ? 'model' : 'models'} tested · ${full.length} fully · run time ${took(p.seconds)}${p.reused ? ' (saved answers reused)' : ''} · ${String(p.testedAt ?? '').slice(0, 10)}`));
  y += 176;

  hardwareTiles(p.hardware ?? {}).forEach(([k, v], i) => {
    const x = 60 + (i % 2) * 486; const ty = y + Math.floor(i / 2) * 100;
    out.push(box(x, ty, 474, 88, '#121a29', '#263247'), txt(x + 20, ty + 30, 18, '#94a3b8', k, { weight: 700, spacing: 2 }), txt(x + 20, ty + 68, String(v).length > 30 ? 22 : 30, '#f8fafc', cut(v, 40), { weight: 700 }));
  });
  y += 212;

  if (best) {
    out.push(box(60, y, 960, 250, 'url(#win)', '#355a82', 20));
    out.push(txt(90, y + 46, 22, '#fbbf24', full.length > 1 ? '🏆 BEST OVERALL' : '🏆 BEST TESTED MODEL', { weight: 800, spacing: 3 }));
    out.push(txt(90, y + 98, best.name.length > 34 ? 32 : 44, '#f8fafc', cut(best.name, 48), { weight: 900 }));
    out.push(txt(90, y + 132, 22, '#94a3b8', `${best.quantization ?? 'Quantisation unavailable'} · ${best.runtime}`));
    out.push(txt(90, y + 212, 72, '#38bdf8', has(best.tokensPerSecond) ? best.tokensPerSecond : 'Unavailable', { weight: 900, spacing: -2 }), txt(90, y + 236, 18, '#94a3b8', 'TOKENS / SEC', { weight: 700, spacing: 2 }));
    out.push(txt(560, y + 212, 72, '#34d399', latency(best.firstResponseMs), { weight: 900, spacing: -2 }), txt(560, y + 236, 18, '#94a3b8', 'FIRST RESPONSE', { weight: 700, spacing: 2 }));
    y += 276;

    section('CATEGORY WINNERS');
    CATEGORIES.forEach(([key, label], i) => {
      const w = p.winners?.[key];
      const x = 60 + (i % 2) * 486; const ty = y + Math.floor(i / 2) * 128;
      out.push(box(x, ty, 474, 116, '#111827', '#263247'), txt(x + 20, ty + 32, 18, BAR[key], `🏆 ${label}`, { weight: 800, spacing: 2 }));
      out.push(txt(x + 20, ty + 70, 26, '#f8fafc', w ? cut(w.name, 32) : 'No winner', { weight: 700 }));
      out.push(txt(x + 20, ty + 100, 20, '#94a3b8', w ? `${w.value}${w.close ? ' · too close to call' : ''}` : 'No result good enough'));
    });
    y += 268;
  }

  if (full.length) section('FULLY TESTED');
  full.forEach((m, i) => {
    out.push(box(60, y, 960, 236, '#111827', i === 0 ? '#355a82' : '#263247'));
    out.push(txt(84, y + 46, 30, i === 0 ? '#fbbf24' : '#94a3b8', String(i + 1).padStart(2, '0'), { weight: 900 }));
    out.push(txt(142, y + 42, 28, '#f8fafc', cut(m.name, 42), { weight: 800 }), txt(996, y + 42, 26, '#38bdf8', speed(m.tokensPerSecond), { weight: 800, anchor: 'end' }));
    out.push(txt(142, y + 72, 19, '#94a3b8', `${m.quantization ?? 'Quantisation unavailable'} · ${m.runtime} · context ${m.contextTokens ?? 'set by Ollama'}${m.longerContext ? ` (${m.longerContext} also loads)` : ''}`));
    out.push(bar(84, y + 90, 912, top ? m.tokensPerSecond / top : 0, i === 0 ? BAR.speed : '#64748b'));
    CATEGORIES.slice(0, 3).forEach(([key, label], c) => {
      const x = 84 + c * 312; const s = m.scores?.[key];
      out.push(txt(x, y + 140, 32, '#f8fafc', score(s), { weight: 800 }), txt(x, y + 164, 16, '#94a3b8', label, { weight: 700, spacing: 2 }), bar(x, y + 176, 280, s?.of ? s.correct / s.of : 0, BAR[key]));
    });
    out.push(txt(84, y + 216, 19, '#94a3b8', `First response ${latency(m.firstResponseMs)} · Peak memory ${peak(m)}`));
    y += 248;
  });

  if (screened.length) section('SCREENED ONLY (SHORT TEST, NOT RANKED)');
  for (const m of screened) {
    out.push(box(60, y, 960, 124, '#0d1320', '#1e293b'));
    out.push(txt(84, y + 36, 24, '#cbd5e1', cut(m.name, 48), { weight: 700 }), txt(996, y + 36, 22, '#94a3b8', speed(m.tokensPerSecond), { weight: 700, anchor: 'end' }));
    out.push(txt(84, y + 68, 19, '#94a3b8', `${m.quantization ?? 'Quantisation unavailable'} · ${m.runtime} · context ${m.contextTokens ?? 'set by Ollama'}`));
    out.push(txt(84, y + 102, 19, '#94a3b8', `Coding ${score(m.scores?.coding)} · Reasoning ${score(m.scores?.reasoning)} · General ${score(m.scores?.general)} · ${latency(m.firstResponseMs)} · ${peak(m)}`));
    y += 136;
  }

  if (other.length) section('NOT TESTED');
  for (const m of other) {
    out.push(txt(84, y + 22, 21, '#94a3b8', `${cut(m.name, 52)} · ${m.quantization ?? 'Quantisation unavailable'} · ${m.runtime} · ${m.status}`));
    y += 36;
  }

  const height = Math.max(1350, y + 310);
  const foot = height - 270;
  out.push(`<line x1="60" y1="${foot}" x2="1020" y2="${foot}" stroke="#263247" stroke-width="2"/>`);
  out.push(txt(540, foot + 58, 42, '#f8fafc', 'CAN YOUR SETUP BEAT MINE?', { weight: 900, anchor: 'middle' }));
  out.push(box(230, foot + 80, 620, 62, '#17263c', '#38bdf8', 12), txt(540, foot + 121, 30, '#7dd3fc', 'npm install -g badgr-cli && badgr bench', { weight: 800, anchor: 'middle' }));
  out.push(txt(540, foot + 174, 18, '#94a3b8', "Evaluated using GSM8K, MMLU and IFEval benchmark subsets with official scoring methods,", { anchor: 'middle' }));
  out.push(txt(540, foot + 198, 18, '#94a3b8', "plus Badgr's sandboxed coding checks. Optimised for fast local model comparisons.", { anchor: 'middle' }));
  out.push(txt(540, foot + 228, 18, '#94a3b8', `aibadgr.com · Check v${p.checkVersion ?? 1}`, { anchor: 'middle' }));
  out.push(txt(540, foot + 258, 20, '#7dd3fc', 'Earn with Badgr: spare NVIDIA GPU on Linux · aibadgr.com/earn', { weight: 700, anchor: 'middle' }));

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}" role="img" aria-label="${esc(`Local LLM showdown, best model: ${best?.name ?? 'none'}`)}">
<defs><linearGradient id="win" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#17283d"/><stop offset="1" stop-color="#101725"/></linearGradient><radialGradient id="glow" cx="1" cy="0" r="0.8"><stop offset="0" stop-color="#1d4ed8" stop-opacity="0.45"/><stop offset="1" stop-color="#1d4ed8" stop-opacity="0"/></radialGradient></defs>
<style>text{font-family:system-ui,-apple-system,'Segoe UI',Roboto,Arial,sans-serif}</style>
<rect width="${WIDTH}" height="${height}" fill="#080c15"/><rect width="${WIDTH}" height="700" fill="url(#glow)"/>
${out.join('\n')}
</svg>
`;
}

/** A small local file that shows the card and saves it as a PNG (social sites do not take SVG). Opens offline; uploads nothing. */
export function sharePage(svg) {
  return `<!doctype html><meta charset="utf-8"><title>My local AI benchmark</title>
<body style="margin:24px;font-family:system-ui,sans-serif;background:#050810">
<style>svg{max-width:100%;height:auto}</style>${svg}
<p><button id="save">Save as PNG</button></p>
<script>
document.getElementById('save').onclick = function () {
  var svg = document.querySelector('svg'), box = svg.viewBox.baseVal, url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml' })), img = new Image();
  img.onload = function () { var c = document.createElement('canvas'); c.width = box.width; c.height = box.height; c.getContext('2d').drawImage(img, 0, 0); URL.revokeObjectURL(url); var a = document.createElement('a'); a.href = c.toDataURL('image/png'); a.download = 'badgr-benchmark.png'; a.click(); };
  img.src = url;
};
</script>
`;
}
