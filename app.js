/* Bird Sound Generator: the page. The sound engine is synth.js (window.BirdSynth). */
(() => {
  'use strict';
  const B = window.BirdSynth;
  const $ = (id) => document.getElementById(id);
  const PARAM = Object.fromEntries(B.PARAMS.map((p) => [p.key, p]));
  const OGG_JS = 'https://cdn.jsdelivr.net/npm/wasm-media-encoders@0.7.0/dist/umd/WasmMediaEncoder.min.js';
  const OGG_WASM = 'https://cdn.jsdelivr.net/npm/wasm-media-encoders@0.7.0/wasm/ogg.wasm';
  const ZIP_JS = 'https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js';

  // ------------------------------------------------------------ storage (per browser, best effort)
  const store = {
    get(key, fallback) { try { const v = localStorage.getItem('bsg.' + key); return v == null ? fallback : JSON.parse(v); } catch { return fallback; } },
    set(key, value) { try { localStorage.setItem('bsg.' + key, JSON.stringify(value)); } catch { /* full or blocked */ } },
  };

  // ------------------------------------------------------------ state
  const S = {
    type: 'tweet', presetId: 'basic_tweet', seed: 1, params: { ...B.DEFAULTS },
    result: null, spec: null, userPresets: store.get('userPresets', []), history: store.get('history', []),
  };
  const ui = Object.assign({ maxF: 12000, range: 70, fft: 1024, cmap: 'magma', loop: false, autoplay: true, volume: 0.7,
    format: 'wav', oggQ: 5, batch: 4 }, store.get('ui', {}));
  const saveUi = () => store.set('ui', ui);

  const allPresets = () => [...B.PRESETS, ...S.userPresets];
  const findPreset = (id) => allPresets().find((p) => p.id === id);
  const presetParams = (p) => ({ ...B.DEFAULTS, ...(p ? p.params : {}) });
  const typeLabel = (t) => (B.TYPE_INFO[t] || { label: t }).label;
  /** Settings that apply now: everything except other call types' Call shape settings. */
  const isActive = (p) => !p.forType || p.forType === S.type;
  const activeParams = () => B.PARAMS.filter(isActive);
  /** S.params without other call types' settings, for history, presets and exports. */
  const ownParams = () => Object.fromEntries(activeParams().map((p) => [p.key, S.params[p.key]]));

  // ------------------------------------------------------------ helpers
  function toast(msg, kind = '', ms = 3200) {
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.textContent = msg;
    const box = $('toasts');
    box.appendChild(el);
    while (box.children.length > 3) box.firstChild.remove();
    setTimeout(() => el.remove(), ms);
  }
  const decimals = (step) => { const s = String(step); return s.includes('.') ? s.split('.')[1].length : 0; };
  const snap = (p, v) => {
    if (p.type) return v;
    v = Math.min(p.max, Math.max(p.min, v));
    return parseFloat((Math.round(v / p.step) * p.step).toFixed(decimals(p.step)));
  };
  function fmt(p, v) {
    switch (p.unit) {
      case 'st': return p.forType ? v.toFixed(2) + ' st' : (v > 0 ? '+' : '') + v.toFixed(1) + ' st';
      case 'x': return '×' + v.toFixed(2);
      case 's': return v.toFixed(2) + ' s';
      case 'ms': return String(+v.toFixed(1)) + ' ms';
      case '%': return Math.round(v * 100) + '%';
      case 'Hz': return (v >= 1000 ? (v / 1000).toFixed(1) + 'k' : String(+v.toFixed(1))) + ' Hz';
      case 'dB': return v.toFixed(1) + ' dB';
      case 'int': return String(v);
      default: return String(v);
    }
  }
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src; s.onload = resolve; s.onerror = () => reject(new Error('Could not load ' + src));
      document.head.appendChild(s);
    });
  }
  const randomSeed = () => Math.floor(Math.random() * 1000000);   // short enough to read out and type

  // ------------------------------------------------------------ presets panel
  function buildPresetList() {
    const q = $('presetSearch').value.trim().toLowerCase();
    const list = $('presetList');
    list.innerHTML = '';
    const groups = new Map();
    for (const p of allPresets()) {
      const g = p.group || 'My presets';
      const hay = (p.name + ' ' + g + ' ' + p.type + ' ' + typeLabel(p.type)).toLowerCase();
      if (q && !hay.includes(q)) continue;
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(p);
    }
    for (const [g, items] of groups) {
      const box = document.createElement('div');
      box.className = 'pgroup';
      box.innerHTML = `<div class="gname"></div>`;
      box.firstChild.textContent = g;
      for (const p of items) {
        const b = document.createElement('button');
        b.className = 'pitem' + (p.id === S.presetId ? ' active' : '');
        b.title = (B.TYPE_INFO[p.type] || {}).desc || '';
        const name = document.createElement('span'); name.className = 'pn'; name.textContent = p.name;
        b.append(name);
        const norm = (s) => s.toLowerCase().replace(/[^a-z]/g, '');
        if (!norm(p.name).includes(norm(typeLabel(p.type)))) {
          const tag = document.createElement('span'); tag.className = 'pt'; tag.textContent = typeLabel(p.type);
          b.append(tag);
        }
        if (p.user) {
          const del = document.createElement('span');
          del.className = 'del'; del.textContent = '×'; del.title = 'Delete this preset';
          del.onclick = (e) => {
            e.stopPropagation();
            if (!confirm(`Delete your preset "${p.name}"?`)) return;
            S.userPresets = S.userPresets.filter((x) => x.id !== p.id);
            store.set('userPresets', S.userPresets);
            buildPresetList();
          };
          b.append(del);
        }
        b.onclick = () => applyPreset(p.id, true);
        box.appendChild(b);
      }
      list.appendChild(box);
    }
    if (!groups.size) list.innerHTML = '<div class="muted small" style="padding:10px">No presets match.</div>';
  }

  function applyPreset(id, play) {
    const p = findPreset(id);
    if (!p) return;
    S.presetId = p.id;
    S.type = p.type;
    S.params = presetParams(p);
    $('fileName').value = p.file || 'bird_' + p.type;
    syncControls();
    buildPresetList();
    commit(play);
  }

  // ------------------------------------------------------------ controls panel
  function buildControls() {
    const sel = $('typeSel');
    for (const [t, info] of Object.entries(B.TYPE_INFO)) {
      const o = document.createElement('option');
      o.value = t; o.textContent = info.label;
      sel.appendChild(o);
    }
    sel.onchange = () => {
      S.type = sel.value;
      $('fileName').value = 'bird_' + S.type;
      syncControls();
      commit(true);
    };

    const body = $('controlsBody');
    const groups = [...new Set(B.PARAMS.map((p) => p.group))];
    const openState = store.get('openGroups', { Pitch: true, Rhythm: true, Tone: true, Space: true, Output: false });
    for (const g of groups) {
      const det = document.createElement('details');
      det.className = 'grp';
      det.open = openState[g] !== false;
      det.ontoggle = () => { openState[g] = det.open; store.set('openGroups', openState); };
      det.innerHTML = `<summary><span data-gname="${g}">${g}</span><span class="cnt" data-cnt="${g}"></span></summary><div class="grpBody"></div>`;
      const gb = det.querySelector('.grpBody');
      for (const p of B.PARAMS.filter((x) => x.group === g)) {
        const row = document.createElement('div');
        row.className = 'prow' + (p.type === 'bool' ? ' bool' : '');
        row.dataset.key = p.key;
        const lab = document.createElement('label');
        lab.textContent = p.label;
        lab.title = p.desc + '\nDouble-click to reset.';
        lab.htmlFor = 'p_' + p.key;
        lab.ondblclick = () => { S.params[p.key] = presetParams(findPreset(S.presetId))[p.key]; syncControls(); commit(true); };
        row.appendChild(lab);
        let input;
        if (p.type === 'select') {
          input = document.createElement('select');
          for (const v of p.options) { const o = document.createElement('option'); o.value = v; o.textContent = v + ' Hz'; input.appendChild(o); }
          input.onchange = () => { S.params[p.key] = Number(input.value); markMods(); commit(true); };
          row.appendChild(input);
          row.appendChild(document.createElement('span'));
        } else if (p.type === 'bool') {
          input = document.createElement('input');
          input.type = 'checkbox';
          input.onchange = () => { S.params[p.key] = input.checked; markMods(); commit(true); };
          const w = document.createElement('div'); w.appendChild(input);
          row.appendChild(w);
        } else {
          input = document.createElement('input');
          input.type = 'range'; input.min = p.min; input.max = p.max; input.step = p.step;
          const out = document.createElement('output');
          input.oninput = () => { S.params[p.key] = snap(p, Number(input.value)); out.textContent = fmt(p, S.params[p.key]); markMods(); scheduleRender(); };
          input.onchange = () => commit(true);
          row.appendChild(input);
          row.appendChild(out);
        }
        input.id = 'p_' + p.key;
        input.title = p.desc;
        gb.appendChild(row);
      }
      body.appendChild(det);
    }
  }

  function syncControls() {
    $('typeSel').value = S.type;
    const shapeName = document.querySelector('[data-gname="Call shape"]');
    if (shapeName) shapeName.textContent = 'Call shape: ' + typeLabel(S.type);
    for (const p of B.PARAMS) {
      if (p.forType) document.querySelector(`.prow[data-key="${p.key}"]`).style.display = isActive(p) ? '' : 'none';
      const input = $('p_' + p.key), v = S.params[p.key];
      if (p.type === 'bool') input.checked = !!v;
      else if (p.type === 'select') input.value = String(v);
      else { input.value = v; input.nextElementSibling.textContent = fmt(p, v); }
    }
    markMods();
  }

  function markMods() {
    const base = presetParams(findPreset(S.presetId));
    const counts = {};
    for (const p of B.PARAMS) {
      const mod = S.params[p.key] !== base[p.key];
      document.querySelector(`.prow[data-key="${p.key}"]`).classList.toggle('mod', mod);
      if (mod && isActive(p)) counts[p.group] = (counts[p.group] || 0) + 1;
    }
    document.querySelectorAll('[data-cnt]').forEach((el) => {
      const n = counts[el.dataset.cnt];
      el.textContent = n ? `${n} changed` : '';
    });
  }

  // ------------------------------------------------------------ render pipeline
  let pending = null;
  function scheduleRender(opts = {}) {
    if (pending) { pending.play ||= !!opts.play; pending.commit ||= !!opts.commit; return; }
    pending = { play: !!opts.play, commit: !!opts.commit };
    requestAnimationFrame(() => { const o = pending; pending = null; renderNow(o); });
  }
  function commit(play) { scheduleRender({ play: play && ui.autoplay, commit: true }); }

  function renderNow({ play, commit: doCommit }) {
    const t0 = performance.now();
    try {
      S.result = B.render(S.type, S.params, S.seed);
    } catch (err) {
      console.error(err);
      toast('Render failed: ' + err.message, 'err');
      return;
    }
    S.spec = B.stft(S.result.samples, ui.fft, specHop(S.result.samples.length));
    const ms = performance.now() - t0;
    drawAll();
    updateTitle();
    updateReadout(ms);
    updateFileHint();
    if (play) playSound(0);
    else if (playing && !ui.loop) stopSound();
    else if (playing && ui.loop) playSound(0);
    if (doCommit) { pushHistory(); saveHash(); }
  }

  function specHop(n) {
    const w = Math.max(300, $('spec').clientWidth || 800);
    return Math.max(32, Math.min(ui.fft / 2, Math.floor(n / w)));
  }

  function updateTitle() {
    const p = findPreset(S.presetId);
    const changed = !p || p.type !== S.type || activeParams().some((x) => S.params[x.key] !== presetParams(p)[x.key]);
    $('soundTitle').textContent = p ? p.name + (changed ? ' (edited)' : '') : typeLabel(S.type);
    $('typeTag').textContent = typeLabel(S.type);
    $('soundDesc').textContent = (B.TYPE_INFO[S.type] || {}).desc || '';
    document.title = ($('soundTitle').textContent) + ' · Bird Sound Generator';
  }

  function updateReadout(ms) {
    const r = S.result;
    const dom = B.dominantFrequency(S.spec, r.sampleRate);
    const items = [
      ['Length', r.duration.toFixed(2) + ' s' + (r.truncated ? ' (cut at max)' : '')],
      ['Main frequency', (dom / 1000).toFixed(2) + ' kHz'],
      ['Samples', r.samples.length.toLocaleString() + ' @ ' + r.sampleRate + ' Hz'],
      ['Seed', String(S.seed)],
      ['Rendered in', ms.toFixed(0) + ' ms'],
    ];
    const box = $('readout');
    box.innerHTML = '';
    for (const [k, v] of items) {
      const s = document.createElement('span');
      s.append(k + ' ');
      const b = document.createElement('b'); b.textContent = v; s.append(b);
      box.appendChild(s);
    }
  }

  // ------------------------------------------------------------ spectrogram
  const CMAPS = {
    magma: [[0, 0, 0, 4], [0.13, 28, 16, 68], [0.25, 79, 18, 123], [0.38, 129, 37, 129], [0.5, 181, 54, 122],
      [0.63, 229, 80, 100], [0.75, 251, 135, 97], [0.88, 254, 194, 135], [1, 252, 253, 191]],
    viridis: [[0, 68, 1, 84], [0.25, 59, 82, 139], [0.5, 33, 145, 140], [0.75, 94, 201, 98], [1, 253, 231, 37]],
    gray: [[0, 0, 0, 0], [1, 255, 255, 255]],
  };
  const lutCache = {};
  function lut(name) {
    if (lutCache[name]) return lutCache[name];
    const pts = CMAPS[name] || CMAPS.magma, out = new Uint8ClampedArray(256 * 3);
    for (let i = 0; i < 256; i++) {
      const t = i / 255;
      let k = 0;
      while (k < pts.length - 2 && t > pts[k + 1][0]) k++;
      const a = pts[k], b = pts[k + 1], f = (t - a[0]) / (b[0] - a[0] || 1);
      for (let c = 0; c < 3; c++) out[i * 3 + c] = a[c + 1] + (b[c + 1] - a[c + 1]) * f;
    }
    return (lutCache[name] = out);
  }

  /** The spectrogram as an image, one pixel per frame × bin, low frequencies at the bottom. */
  function specImage(spec, sr) {
    const nyq = sr / 2, top = ui.maxF > 0 ? Math.min(ui.maxF, nyq) : nyq;
    const bins = Math.max(2, Math.round(top / nyq * spec.bins));
    const c = document.createElement('canvas');
    c.width = spec.frames; c.height = bins;
    const g = c.getContext('2d'), img = g.createImageData(spec.frames, bins), L = lut(ui.cmap);
    const lo = spec.max - ui.range;
    for (let f = 0; f < spec.frames; f++) {
      for (let b = 0; b < bins; b++) {
        const v = (spec.data[f * spec.bins + b] - lo) / ui.range;
        const i = Math.max(0, Math.min(255, Math.round(v * 255)));
        const o = ((bins - 1 - b) * spec.frames + f) * 4;
        img.data[o] = L[i * 3]; img.data[o + 1] = L[i * 3 + 1]; img.data[o + 2] = L[i * 3 + 2]; img.data[o + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
    return { canvas: c, top };
  }

  const M = { left: 44, right: 10, top: 8, bottom: 22 };   // spectrogram plot margins, CSS px
  let geom = null;

  function sizeCanvas(cv) {
    const dpr = window.devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { g, w, h };
  }

  function niceStep(span, target) {
    const raw = span / target, mag = Math.pow(10, Math.floor(Math.log10(raw)));
    for (const m of [1, 2, 2.5, 5, 10]) if (m * mag >= raw) return m * mag;
    return 10 * mag;
  }

  function drawAll() {
    if (!S.result) return;
    const r = S.result, css = getComputedStyle(document.documentElement);
    const axis = css.getPropertyValue('--plot-axis').trim() || '#aaa';
    const waveCol = css.getPropertyValue('--wave').trim() || '#f2a541';

    // spectrogram
    const { g, w, h } = sizeCanvas($('spec'));
    const pw = w - M.left - M.right, ph = h - M.top - M.bottom;
    g.clearRect(0, 0, w, h);
    g.fillStyle = '#000004'; g.fillRect(0, 0, w, h);
    const im = specImage(S.spec, r.sampleRate);
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(im.canvas, M.left, M.top, pw, ph);
    g.font = '11px system-ui, sans-serif';
    g.fillStyle = '#a7b0b8'; g.strokeStyle = 'rgba(255,255,255,.09)'; g.lineWidth = 1;
    g.textAlign = 'right'; g.textBaseline = 'middle';
    const fStep = im.top > 12000 ? 4000 : im.top > 6000 ? 2000 : 1000;
    for (let f = 0; f <= im.top + 1; f += fStep) {
      const y = M.top + ph - (f / im.top) * ph;
      g.beginPath(); g.moveTo(M.left, Math.round(y) + 0.5); g.lineTo(M.left + pw, Math.round(y) + 0.5); g.stroke();
      g.fillText((f / 1000) + 'k', M.left - 6, Math.min(M.top + ph - 5, Math.max(M.top + 5, y)));
    }
    g.save(); g.translate(11, M.top + ph / 2); g.rotate(-Math.PI / 2); g.textAlign = 'center'; g.fillText('Hz', 0, 0); g.restore();
    g.textAlign = 'center'; g.textBaseline = 'top';
    const tStep = niceStep(r.duration, Math.max(3, Math.floor(pw / 80)));
    for (let t = 0; t <= r.duration + 1e-9; t += tStep) {
      const x = M.left + (t / r.duration) * pw;
      g.beginPath(); g.moveTo(Math.round(x) + 0.5, M.top); g.lineTo(Math.round(x) + 0.5, M.top + ph); g.stroke();
      g.fillText(+t.toFixed(3) + ' s', Math.min(w - 18, Math.max(M.left + 10, x)), M.top + ph + 5);
    }

    // waveform
    const wv = sizeCanvas($('wave'));
    wv.g.clearRect(0, 0, wv.w, wv.h);
    wv.g.fillStyle = '#05060a'; wv.g.fillRect(0, 0, wv.w, wv.h);
    const mid = wv.h / 2, amp = wv.h / 2 - 4, s = r.samples, per = s.length / pw;
    wv.g.strokeStyle = 'rgba(255,255,255,.08)';
    wv.g.beginPath(); wv.g.moveTo(M.left, mid + 0.5); wv.g.lineTo(M.left + pw, mid + 0.5); wv.g.stroke();
    wv.g.fillStyle = waveCol;
    for (let x = 0; x < pw; x++) {
      let mn = 0, mx = 0;
      const a = Math.floor(x * per), b = Math.min(s.length, Math.floor((x + 1) * per) + 1);
      for (let i = a; i < b; i++) { const v = s[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
      wv.g.fillRect(M.left + x, mid - mx * amp, 1, Math.max(1, (mx - mn) * amp));
    }
    wv.g.fillStyle = axis === '' ? '#aaa' : '#a7b0b8';
    wv.g.font = '11px system-ui, sans-serif'; wv.g.textAlign = 'right'; wv.g.textBaseline = 'middle';
    wv.g.fillText('wave', M.left - 6, mid);

    geom = { pw, ph, specH: h, top: im.top, duration: r.duration };
    drawOverlay();
  }

  let hover = null;
  function drawOverlay() {
    const { g, w, h } = sizeCanvas($('overlay'));
    g.clearRect(0, 0, w, h);
    if (!geom) return;
    if (hover) {
      g.strokeStyle = 'rgba(255,255,255,.35)'; g.setLineDash([3, 3]); g.lineWidth = 1;
      g.beginPath(); g.moveTo(hover.x + 0.5, M.top); g.lineTo(hover.x + 0.5, h); g.stroke();
      if (hover.y < geom.specH - M.bottom) { g.beginPath(); g.moveTo(M.left, hover.y + 0.5); g.lineTo(M.left + geom.pw, hover.y + 0.5); g.stroke(); }
      g.setLineDash([]);
    }
    if (playing) {
      const t = playPosition();
      const x = M.left + (t / geom.duration) * geom.pw;
      g.strokeStyle = '#ffffff'; g.lineWidth = 1.5;
      g.beginPath(); g.moveTo(x, M.top); g.lineTo(x, h); g.stroke();
    }
  }

  function overlayEvents() {
    const ov = $('overlay'), tip = $('hoverTip');
    const at = (e) => {
      const rc = ov.getBoundingClientRect(), x = e.clientX - rc.left, y = e.clientY - rc.top;
      const t = Math.max(0, Math.min(1, (x - M.left) / geom.pw)) * geom.duration;
      const inSpec = y >= M.top && y <= geom.specH - M.bottom;
      const f = inSpec ? (1 - (y - M.top) / geom.ph) * geom.top : null;
      return { x: Math.max(M.left, Math.min(M.left + geom.pw, x)), y, t, f };
    };
    ov.addEventListener('mousemove', (e) => {
      if (!geom) return;
      hover = at(e);
      tip.style.display = 'block';
      tip.style.left = hover.x + 'px'; tip.style.top = hover.y + 'px';
      tip.textContent = hover.t.toFixed(3) + ' s' + (hover.f != null ? ' · ' + (hover.f / 1000).toFixed(2) + ' kHz' : '');
      if (!playing) drawOverlay();
    });
    ov.addEventListener('mouseleave', () => { hover = null; tip.style.display = 'none'; if (!playing) drawOverlay(); });
    ov.addEventListener('click', (e) => { if (geom) playSound(at(e).t); });
  }

  // ------------------------------------------------------------ playback
  let actx = null, src = null, gainNode = null, playing = false, playStart = 0;
  function ensureCtx() {
    if (!actx) {
      actx = new (window.AudioContext || window.webkitAudioContext)();
      gainNode = actx.createGain();
      gainNode.connect(actx.destination);
    }
    if (actx.state === 'suspended') actx.resume();
    gainNode.gain.value = ui.volume;
  }
  function playSound(offset = 0) {
    if (!S.result) return;
    try { ensureCtx(); } catch (err) { toast('Audio is not available: ' + err.message, 'err'); return; }
    stopSound(true);
    const r = S.result, buf = actx.createBuffer(1, r.samples.length, r.sampleRate);
    buf.copyToChannel(r.samples, 0);
    const node = actx.createBufferSource();
    node.buffer = buf;
    node.loop = ui.loop;
    node.connect(gainNode);
    node.onended = () => { if (src === node) { playing = false; src = null; updatePlayBtn(); drawOverlay(); } };
    offset = Math.min(Math.max(0, offset), Math.max(0, r.duration - 0.01));
    node.start(0, offset);
    src = node;
    playStart = actx.currentTime - offset;
    playing = true;
    updatePlayBtn();
    requestAnimationFrame(tick);
  }
  function stopSound(quiet) {
    if (src) { const n = src; src = null; try { n.stop(); } catch { /* already stopped */ } }
    playing = false;
    if (!quiet) { updatePlayBtn(); drawOverlay(); }
  }
  function playPosition() {
    if (!actx || !S.result) return 0;
    const t = actx.currentTime - playStart, d = S.result.duration;
    return ui.loop ? t % d : Math.min(t, d);
  }
  function tick() { if (!playing) return; drawOverlay(); requestAnimationFrame(tick); }
  function updatePlayBtn() { $('playBtn').textContent = playing ? '■ Stop' : '▶ Play'; }

  // ------------------------------------------------------------ seed, mutate, wild
  function setSeed(seed, play = true) {
    S.seed = seed >>> 0;
    $('seed').value = String(S.seed);
    commit(play);
  }
  function mutate() {
    const keys = activeParams().filter((p) => !p.noWild && !p.type);
    let changed = 0;
    for (const p of keys) {
      if (Math.random() > 0.4) continue;
      const span = p.max - p.min, delta = (Math.random() * 2 - 1) * 0.12 * span;
      const v = snap(p, S.params[p.key] + delta);
      if (v !== S.params[p.key]) { S.params[p.key] = v; changed++; }
    }
    if (!changed) return mutate();
    syncControls();
    commit(true);
    toast(`Mutated ${changed} setting${changed > 1 ? 's' : ''}`);
  }
  function wild() {
    const types = Object.keys(B.TYPES);
    S.type = types[Math.floor(Math.random() * types.length)];
    const keep = {};
    for (const p of B.PARAMS) if (p.noWild) keep[p.key] = S.params[p.key];
    S.params = { ...B.DEFAULTS, ...keep };
    for (const p of activeParams()) {
      if (p.noWild || !p.wild) continue;
      const [a, b, zero] = p.wild;
      if (zero && Math.random() < zero) { S.params[p.key] = p.def; continue; }
      S.params[p.key] = snap(p, a + Math.random() * (b - a));
    }
    S.params.maxLen = Math.max(S.params.maxLen, 3);
    S.presetId = null;
    $('fileName').value = 'bird_wild_' + S.type;
    S.seed = randomSeed();
    $('seed').value = String(S.seed);
    syncControls();
    buildPresetList();
    commit(true);
  }

  // ------------------------------------------------------------ history
  function thumb() {
    const im = specImage(S.spec, S.result.sampleRate);
    const c = document.createElement('canvas');
    c.width = 150; c.height = 48;
    const g = c.getContext('2d');
    g.imageSmoothingEnabled = true;
    g.drawImage(im.canvas, 0, 0, 150, 48);
    return c.toDataURL('image/jpeg', 0.75);
  }
  const stateKey = (h) => JSON.stringify([h.type, h.seed, h.params]);
  function pushHistory() {
    const entry = { type: S.type, presetId: S.presetId, seed: S.seed, params: ownParams(),
      name: $('soundTitle').textContent, file: $('fileName').value, thumb: thumb(), star: false, at: Date.now() };
    const key = stateKey(entry);
    const existing = S.history.findIndex((h) => stateKey(h) === key);
    if (existing >= 0) { entry.star = S.history[existing].star; S.history.splice(existing, 1); }
    S.history.unshift(entry);
    const starred = S.history.filter((h) => h.star), rest = S.history.filter((h) => !h.star).slice(0, 30);
    S.history = S.history.filter((h) => h.star || rest.includes(h));
    if (starred.length > 60) S.history = S.history.filter((h) => !h.star || starred.slice(0, 60).includes(h));
    store.set('history', S.history);
    drawHistory();
  }
  function drawHistory() {
    const box = $('history');
    box.innerHTML = '';
    const cur = stateKey({ type: S.type, seed: S.seed, params: S.params });
    for (const h of S.history) {
      const c = document.createElement('div');
      c.className = 'hcard' + (stateKey(h) === cur ? ' current' : '');
      c.title = 'Restore this sound';
      const img = document.createElement('img'); img.src = h.thumb; img.alt = '';
      const lab = document.createElement('div'); lab.className = 'hl';
      lab.textContent = h.name;
      const s = document.createElement('div'); s.className = 's'; s.textContent = 'seed ' + h.seed; lab.appendChild(s);
      const star = document.createElement('button');
      star.className = 'star' + (h.star ? ' on' : ''); star.textContent = h.star ? '★' : '☆';
      star.title = h.star ? 'Unstar' : 'Keep this sound';
      star.onclick = (e) => { e.stopPropagation(); h.star = !h.star; store.set('history', S.history); drawHistory(); };
      c.append(img, lab, star);
      c.onclick = () => {
        S.type = h.type; S.presetId = h.presetId; S.seed = h.seed; S.params = { ...B.DEFAULTS, ...h.params };
        $('seed').value = String(S.seed); $('fileName').value = h.file || 'bird_' + h.type;
        syncControls(); buildPresetList(); commit(true);
      };
      box.appendChild(c);
    }
  }

  // ------------------------------------------------------------ the address bar keeps the whole sound
  function saveHash() {
    const q = new URLSearchParams();
    q.set('t', S.type);
    if (S.presetId) q.set('p', S.presetId);
    q.set('s', String(S.seed));
    for (const p of activeParams()) if (S.params[p.key] !== B.DEFAULTS[p.key]) q.set(p.key, String(S.params[p.key]));
    try { history.replaceState(null, '', '#' + q.toString()); } catch { /* some file:// setups refuse */ }
  }
  function loadHash() {
    const h = location.hash.slice(1);
    if (!h) return false;
    const q = new URLSearchParams(h);
    if (!B.TYPES[q.get('t')]) return false;
    S.type = q.get('t');
    S.presetId = findPreset(q.get('p')) ? q.get('p') : null;
    S.seed = B.hashSeed(q.get('s') || '1');
    S.params = { ...B.DEFAULTS };
    for (const p of B.PARAMS) {
      if (!q.has(p.key)) continue;
      const raw = q.get(p.key);
      S.params[p.key] = p.type === 'bool' ? raw === 'true' : p.type === 'select' ? Number(raw) : snap(p, Number(raw));
    }
    const pr = findPreset(S.presetId);
    $('fileName').value = pr ? pr.file || 'bird_' + pr.type : 'bird_' + S.type;
    return true;
  }

  // ------------------------------------------------------------ export
  const fileBase = () => ($('fileName').value.trim() || 'bird').replace(/[^\w\-]+/g, '_');
  const fileIndex = () => Math.max(0, parseInt($('fileIndex').value, 10) || 0);
  const ext = () => (ui.format === 'ogg' ? 'ogg' : 'wav');
  function updateFileHint() {
    const n = Math.max(1, Math.min(64, parseInt($('batchCount').value, 10) || 1)), i = fileIndex();
    $('fileHint').textContent = `${fileBase()}_${i}.${ext()}`;
    $('batchHint').textContent = n > 1
      ? `seeds ${S.seed}…${(S.seed + n - 1) >>> 0} → ${fileBase()}_${i}…_${i + n - 1}.${ext()}`
      : `seed ${S.seed} → ${fileBase()}_${i}.${ext()}`;
  }

  let oggEncoder = null;
  async function encodeOgg(samples, sr) {
    if (!oggEncoder) {
      toast('Loading the OGG encoder…');
      if (!window.WasmMediaEncoder) await loadScript(OGG_JS);
      oggEncoder = window.WasmMediaEncoder.createEncoder('audio/ogg', OGG_WASM);
    }
    let enc;
    try { enc = await oggEncoder; } catch (err) { oggEncoder = null; throw err; }
    enc.configure({ channels: 1, sampleRate: sr, vbrQuality: Number(ui.oggQ) });
    const chunks = [];
    for (let i = 0; i < samples.length; i += 8192) chunks.push(enc.encode([samples.subarray(i, i + 8192)]).slice());
    chunks.push(enc.finalize().slice());
    return new Blob(chunks, { type: 'audio/ogg' });
  }
  async function encode(result) {
    if (ui.format === 'ogg') return encodeOgg(result.samples, result.sampleRate);
    return new Blob([B.encodeWav(result.samples, result.sampleRate)], { type: 'audio/wav' });
  }
  function downloadBlob(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
  /** The sounds to export: the current one, or a batch of consecutive seeds. */
  async function buildFiles(batch) {
    const n = batch ? Math.max(1, Math.min(64, parseInt($('batchCount').value, 10) || 1)) : 1;
    const files = [];
    for (let k = 0; k < n; k++) {
      const seed = (S.seed + k) >>> 0;
      const r = k === 0 && S.result ? S.result : B.render(S.type, S.params, seed);
      files.push({ name: `${fileBase()}_${fileIndex() + k}.${ext()}`, seed, blob: await encode(r), duration: r.duration });
    }
    return files;
  }
  function manifest(files) {
    return JSON.stringify({
      generator: 'Bird Sound Generator', created: new Date().toISOString(),
      type: S.type, preset: S.presetId, params: ownParams(),
      files: files.map((f) => ({ file: f.name, seed: f.seed, seconds: +f.duration.toFixed(3) })),
    }, null, 2);
  }
  async function withBusy(btn, fn) {
    const label = btn.textContent;
    btn.disabled = true; btn.textContent = 'Working…';
    try { await fn(); } catch (err) { console.error(err); toast(err.message || String(err), 'err', 6000); }
    finally { btn.disabled = false; btn.textContent = label; }
  }

  async function downloadOne() {
    const [f] = await buildFiles(false);
    downloadBlob(f.blob, f.name);
    toast('Downloaded ' + f.name, 'ok');
  }
  async function downloadZip() {
    if (!window.JSZip) await loadScript(ZIP_JS);
    const files = await buildFiles(true);
    const zip = new window.JSZip();
    for (const f of files) zip.file(f.name, f.blob);
    zip.file(fileBase() + '_settings.json', manifest(files));
    const blob = await zip.generateAsync({ type: 'blob' });
    downloadBlob(blob, `${fileBase()}_x${files.length}.zip`);
    toast(`Downloaded ${files.length} sounds as a ZIP`, 'ok');
  }

  let dirHandle = null;
  async function pickFolder() {
    dirHandle = await window.showDirectoryPicker({ id: 'bird-sfx', mode: 'readwrite' });
    $('folderState').textContent = 'Folder: ' + dirHandle.name;
    return dirHandle;
  }
  async function saveToFolder(batch) {
    if (!dirHandle) await pickFolder();
    if ((await dirHandle.queryPermission({ mode: 'readwrite' })) !== 'granted' &&
        (await dirHandle.requestPermission({ mode: 'readwrite' })) !== 'granted') throw new Error('No permission to write to that folder.');
    const files = await buildFiles(batch);
    const clashes = [];
    for (const f of files) { try { await dirHandle.getFileHandle(f.name); clashes.push(f.name); } catch { /* new file */ } }
    if (clashes.length && !confirm(`These files already exist in "${dirHandle.name}" and would be replaced:\n\n${clashes.join('\n')}\n\nReplace them?`)) return;
    for (const f of files) {
      const fh = await dirHandle.getFileHandle(f.name, { create: true });
      const w = await fh.createWritable();
      await w.write(f.blob);
      await w.close();
    }
    toast(`Saved ${files.length} file${files.length > 1 ? 's' : ''} to ${dirHandle.name}`, 'ok');
  }

  // ------------------------------------------------------------ user presets
  function saveUserPreset() {
    const name = prompt('Name for this preset:', $('soundTitle').textContent.replace(' (edited)', ''));
    if (!name) return;
    const p = { id: 'user_' + Date.now().toString(36), user: true, group: 'My presets', name: name.trim(), type: S.type,
      file: fileBase(), params: ownParams() };
    S.userPresets.push(p);
    store.set('userPresets', S.userPresets);
    S.presetId = p.id;
    buildPresetList(); markMods(); updateTitle(); saveHash();
    toast('Saved preset "' + p.name + '"', 'ok');
  }
  function exportUserPresets() {
    if (!S.userPresets.length) { toast('You have no saved presets yet.'); return; }
    downloadBlob(new Blob([JSON.stringify({ birdPresets: 1, presets: S.userPresets }, null, 2)], { type: 'application/json' }), 'bird_presets.json');
  }
  async function importUserPresets(file) {
    try {
      const data = JSON.parse(await file.text());
      const list = Array.isArray(data) ? data : data.presets;
      if (!Array.isArray(list)) throw new Error('No presets in that file.');
      let n = 0;
      for (const p of list) {
        if (!p || !B.TYPES[p.type] || typeof p.name !== 'string') continue;
        const params = {};
        for (const d of B.PARAMS) if (p.params && d.key in p.params) params[d.key] = d.type ? p.params[d.key] : snap(d, Number(p.params[d.key]));
        S.userPresets.push({ id: 'user_' + Date.now().toString(36) + '_' + n, user: true, group: 'My presets', name: p.name.slice(0, 60),
          type: p.type, file: String(p.file || 'bird_' + p.type).replace(/[^\w\-]+/g, '_'), params });
        n++;
      }
      store.set('userPresets', S.userPresets);
      buildPresetList();
      toast(`Imported ${n} preset${n === 1 ? '' : 's'}`, 'ok');
    } catch (err) { toast('Import failed: ' + err.message, 'err'); }
  }

  // ------------------------------------------------------------ wiring
  function wire() {
    $('playBtn').onclick = () => (playing ? stopSound() : playSound(0));
    $('loop').checked = ui.loop;
    $('loop').onchange = () => { ui.loop = $('loop').checked; saveUi(); if (src) src.loop = ui.loop; };
    $('autoplay').checked = ui.autoplay;
    $('autoplay').onchange = () => { ui.autoplay = $('autoplay').checked; saveUi(); };
    $('volume').value = ui.volume;
    $('volume').oninput = () => { ui.volume = Number($('volume').value); if (gainNode) gainNode.gain.value = ui.volume; saveUi(); };

    $('seed').onchange = () => setSeed(B.hashSeed($('seed').value || '0'));
    $('seedPrev').onclick = () => setSeed(S.seed - 1);
    $('seedNext').onclick = () => setSeed(S.seed + 1);
    $('seedRandom').onclick = () => setSeed(randomSeed());
    $('mutateBtn').onclick = mutate;
    $('wildBtn').onclick = wild;
    $('resetBtn').onclick = () => {
      const p = findPreset(S.presetId);
      if (!p) { S.params = { ...B.DEFAULTS, maxLen: S.params.maxLen }; syncControls(); commit(true); return; }
      applyPreset(p.id, true);
    };
    $('copyLink').onclick = async () => {
      saveHash();
      try { await navigator.clipboard.writeText(location.href); toast('Link copied', 'ok'); }
      catch { toast('Copy failed: the link is in the address bar'); }
    };

    $('presetSearch').oninput = buildPresetList;
    $('savePreset').onclick = saveUserPreset;
    $('exportPresets').onclick = exportUserPresets;
    $('importPresets').onclick = () => $('importFile').click();
    $('importFile').onchange = () => { const f = $('importFile').files[0]; if (f) importUserPresets(f); $('importFile').value = ''; };

    const viz = [['vzMaxF', 'maxF'], ['vzRange', 'range'], ['vzFft', 'fft'], ['vzCmap', 'cmap']];
    for (const [id, key] of viz) {
      $(id).value = String(ui[key]);
      $(id).onchange = () => {
        ui[key] = key === 'cmap' ? $(id).value : Number($(id).value);
        saveUi();
        if (key === 'fft' && S.result) S.spec = B.stft(S.result.samples, ui.fft, specHop(S.result.samples.length));
        drawAll();
      };
    }

    $('format').value = ui.format;
    $('oggQ').value = String(ui.oggQ);
    $('oggQWrap').hidden = ui.format !== 'ogg';
    $('format').onchange = () => { ui.format = $('format').value; $('oggQWrap').hidden = ui.format !== 'ogg'; saveUi(); updateFileHint(); };
    $('oggQ').onchange = () => { ui.oggQ = Number($('oggQ').value); saveUi(); };
    $('batchCount').value = ui.batch;
    $('batchCount').oninput = () => { ui.batch = parseInt($('batchCount').value, 10) || 1; saveUi(); updateFileHint(); };
    $('fileName').oninput = updateFileHint;
    $('fileIndex').oninput = updateFileHint;
    $('downloadBtn').onclick = (e) => withBusy(e.currentTarget, downloadOne);
    $('zipBtn').onclick = (e) => withBusy(e.currentTarget, downloadZip);
    const hasFS = 'showDirectoryPicker' in window;
    document.querySelectorAll('.folderOnly').forEach((b) => { b.hidden = !hasFS; });
    if (hasFS) {
      $('saveFolderBtn').onclick = (e) => withBusy(e.currentTarget, () => saveToFolder(false));
      $('batchFolderBtn').onclick = (e) => withBusy(e.currentTarget, () => saveToFolder(true));
      $('folderState').innerHTML = '';
      const pick = document.createElement('button');
      pick.className = 'ghost small'; pick.textContent = 'Choose folder…';
      pick.onclick = () => pickFolder().catch((err) => { if (err.name !== 'AbortError') toast(err.message, 'err'); });
      $('folderState').appendChild(pick);
    }
    $('clearHistory').onclick = () => {
      if (!confirm('Clear the history? Starred sounds are kept.')) return;
      S.history = S.history.filter((h) => h.star);
      store.set('history', S.history);
      drawHistory();
    };

    document.addEventListener('keydown', (e) => {
      const t = e.target, tag = t.tagName;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const typing = (tag === 'INPUT' && !['range', 'checkbox'].includes(t.type)) || tag === 'TEXTAREA' || tag === 'SELECT';
      if (typing) return;
      if (e.code === 'Space') { e.preventDefault(); playing ? stopSound() : playSound(0); }
      else if (t.type === 'range') return;
      else if (e.key === 'ArrowLeft') { e.preventDefault(); setSeed(S.seed - 1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); setSeed(S.seed + 1); }
      else if (e.key === 'r' || e.key === 'R') setSeed(randomSeed());
      else if (e.key === 'm' || e.key === 'M') mutate();
      else if (e.key === 'w' || e.key === 'W') wild();
    });

    let rt = 0;
    window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => { if (S.result) { S.spec = B.stft(S.result.samples, ui.fft, specHop(S.result.samples.length)); drawAll(); } }, 120); });
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', drawAll);
  }

  // ------------------------------------------------------------ start
  buildControls();
  wire();
  overlayEvents();
  if (!loadHash()) {
    const p = findPreset('basic_tweet');
    S.type = p.type; S.presetId = p.id; S.params = presetParams(p); S.seed = randomSeed();
    $('fileName').value = p.file;
  }
  $('seed').value = String(S.seed);
  syncControls();
  buildPresetList();
  drawHistory();
  scheduleRender({ commit: true });
})();
