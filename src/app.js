// Browser entry point.
//
// The UI keeps three views over one Session:
//   tentative grid – live fold of proposals (previews included)
//   canvas strip   – committed frames, appended per confirm
//   event stream   – ordered observable transitions
//
// Transport: a recording is split into delivery chunks (whole, bytewise or a
// single split) and fed to RecordReader on a paced schedule. Rendering is
// coalesced onto rAF so a burst of chunks costs one paint.

import { RecordReader } from './reader.js';
import { Session, EVENT } from './session.js';
import { PALETTE, COLS, ROWS, CELL_COUNT, resolveName } from './palette.js';

const $ = (id) => document.getElementById(id);

const state = {
  scenarios: [],
  selection: null,
  playing: false,
  paused: false,
  speed: 1,
  run: null,
  session: null,
  reader: null,
  recordsSeen: 0,
  paintQueued: false,
  streamText: '',
  lastEventIndex: 0,
  localFrame: 0,
  partial: null,
  currentCanvas: null,
  followLatest: true,
  renderCount: 0,
};

let streamDecoder = new TextDecoder('utf-8', { fatal: false });

init();

async function init() {
  buildBoard();
  buildPalette();
  await loadScenarios();
  wireControls();
  resetRun();
}

function buildBoard() {
  const board = $('board');
  board.style.gridTemplateColumns = `repeat(${COLS}, 1fr)`;
  for (let i = 0; i < CELL_COUNT; i += 1) {
    const cell = document.createElement('button');
    cell.type = 'button';
    cell.className = 'cell';
    cell.dataset.cell = String(i);
    cell.setAttribute('role', 'gridcell');
    cell.innerHTML = `<span class="idx">${i}</span><span class="dot"></span><span class="tag">空</span>`;
    cell.addEventListener('click', () => selectCell(i));
    board.appendChild(cell);
  }
}

function buildPalette() {
  const host = $('palette');
  host.style.gridTemplateColumns = `repeat(${COLS}, 1fr)`;
  for (const entry of PALETTE) {
    const button = document.createElement('button');
    button.type = 'button';
    button.style.background = entry.hex;
    button.dataset.exact = 'true';
    button.title = `${entry.name} ${entry.hex}`;
    button.textContent = entry.name;
    button.addEventListener('click', () => applyUserColor(entry));
    host.appendChild(button);
  }
}

async function loadScenarios() {
  let list = [];
  try {
    const res = await fetch('/api/recordings');
    if (res.ok) list = await res.json();
  } catch { /* fall through to bundled list */ }
  if (!list.length) list = [{ id: 'palette-tour', title: '色名巡游', bytes: 0 }];
  state.scenarios = list;
  const select = $('recording-select');
  select.innerHTML = '';
  for (const item of list) {
    const option = document.createElement('option');
    option.value = item.id;
    option.textContent = `${item.title}（${item.records ?? '?'} 条）`;
    select.appendChild(option);
  }
  select.addEventListener('change', () => resetRun());
}

function wireControls() {
  $('play').addEventListener('click', () => startPlayback());
  $('pause').addEventListener('click', () => togglePause());
  $('step').addEventListener('click', () => stepOnce());
  $('reset').addEventListener('click', () => resetRun());
  $('selfcheck').addEventListener('click', () => runSelfCheck());
  $('speed-select').addEventListener('change', (e) => {
    state.speed = Number(e.target.value);
    if (state.run) state.run.speed = state.speed;
  });
}

function selectCell(index) {
  state.selection = index;
  for (const node of document.querySelectorAll('.cell')) {
    node.classList.toggle('selected', Number(node.dataset.cell) === index);
  }
  $('selection-value').textContent = `#${index}`;
}

function applyUserColor(entry) {
  if (state.selection === null) {
    setStatus('先选择一个色块');
    return;
  }
  // User input goes through the same reducer as the model stream, so the
  // operator's picks land on the committed canvas exactly like a confirmed
  // model proposal. Local frames are numbered 90+ to stay clear of the stream,
  // and seq stays mod-100 like every wire record.
  const cell = state.selection;
  state.localFrame += 1;
  const frame = 90 + state.localFrame;
  const seq = String(state.localFrame % 100).padStart(2, '0');
  state.session.apply({ head: `p.${frame}.${seq}.${cell}`, payload: { name: entry.name }, malformed: false });
  state.session.apply({ head: `k.${frame}.${seq}`, payload: { cells: currentCanvasNames(cell, entry.name) }, malformed: false });
  state.followLatest = true;
  state.currentCanvas = null;
  paintAll();
  setStatus(`已写入格 ${cell}：${entry.name}`);
}

function currentCanvasNames(cell, name) {
  const base = state.session.canvas.at(-1);
  const names = Array.from({ length: CELL_COUNT }, () => null);
  if (base) for (const item of base.cells) names[item.cell] = item.name;
  names[cell] = name;
  return names;
}

async function resetRun() {
  stopRun();
  const id = $('recording-select').value || 'palette-tour';
  let bytes;
  try {
    const res = await fetch(`/api/recording/${encodeURIComponent(id)}`);
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch {
    setStatus('录制加载失败');
    return;
  }

  state.session = new Session();
  state.session.onEvent(() => schedulePaint());
  state.reader = new RecordReader((rec) => {
    state.session.apply(rec);
    state.recordsSeen += 1;
  });

  const plan = planDelivery(bytes, state.scenarios.find((s) => s.id === id)?.delivery ?? 'whole');
  state.run = {
    bytes,
    plan,
    cursor: 0,
    speed: state.speed,
    startedAt: 0,
    accumulated: 0,
    bytesSent: 0,
  };

  state.recordsSeen = 0;
  state.partial = null;
  state.streamText = '';
  streamDecoder = new TextDecoder('utf-8', { fatal: false });
  state.lastEventIndex = 0;
  state.currentCanvas = null;
  state.selection = null;
  $('events').innerHTML = '';
  $('event-count').textContent = '0 条';
  $('canvas-strip').innerHTML = '';
  $('canvas-current').innerHTML = '';
  $('stream').textContent = '';
  $('stream-meta').textContent = `${bytes.length} 字节 / ${plan.units} 块`;
  $('delivery-label').textContent = plan.label;
  $('stream-progress').style.width = '0%';
  $('stream-progress-label').textContent = `0 / ${bytes.length}`;
  $('play').disabled = false;
  $('pause').disabled = true;
  for (const node of document.querySelectorAll('.cell')) node.classList.remove('selected', 'filled');
  paintAll();
  setStatus('就绪');
}

function planDelivery(bytes, mode) {
  // Pace each chunk to ~12 ms so playback feels steady regardless of the
  // delivery shape: the whole stream arrives at once or byte by byte, but the
  // wall clock per run stays in the low seconds.
  const perUnitMs = 12;
  const unitsFor = (n) => n * perUnitMs;
  if (mode === 'bytewise') {
    const units = bytes.length;
    return { label: '逐字节', units, durationMs: unitsFor(units), chunk: (i) => bytes.subarray(i, i + 1) };
  }
  if (mode === 'split') {
    const at = Math.max(1, Math.min(bytes.length - 1, bytes.length >> 1));
    const units = 2;
    return { label: `单一断点 @${at}`, units, durationMs: unitsFor(units), chunk: (i) => (i === 0 ? bytes.subarray(0, at) : bytes.subarray(at)) };
  }
  return { label: '整段', units: 1, durationMs: 400, chunk: () => bytes };
}

function startPlayback() {
  if (!state.run) return;
  state.playing = true;
  state.paused = false;
  $('play').disabled = true;
  $('pause').disabled = false;
  state.run.accumulated = state.run.cursor;
  state.run.startedAt = performance.now() - elapsedFor(state.run);
  requestAnimationFrame(tick);
  setStatus('播放中');
}

let pauseStartedAt = 0;
let pausedElapsed = 0;

function togglePause() {
  state.paused = !state.paused;
  $('pause').textContent = state.paused ? '继续' : '暂停';
  if (state.paused) {
    pausedElapsed = 0;
  } else {
    // Shift the start so accumulated units are preserved across the pause.
    state.run.startedAt = performance.now() - elapsedFor(state.run);
    requestAnimationFrame(tick);
  }
  setStatus(state.paused ? '已暂停' : '播放中');
}

function elapsedFor(run) {
  return (run.accumulated / run.plan.units) * run.plan.durationMs / run.speed;
}

function stepOnce() {
  if (!state.run) return;
  if (state.playing) {
    state.paused = true;
    $('pause').textContent = '继续';
  } else {
    state.playing = true;
    $('play').disabled = true;
    $('pause').disabled = false;
  }
  const run = state.run;
  if (run.cursor >= run.plan.units) { finishRun(); return; }
  commitChunk(run, run.cursor);
  run.cursor += 1;
  paintAll();
  setStatus(`单条 ${run.cursor} / ${run.plan.units}`);
}

function tick(now) {
  const run = state.run;
  if (!run || state.paused || !state.playing) return;
  const elapsed = (now - run.startedAt) * run.speed;
  const budget = (elapsed / run.plan.durationMs) * run.plan.units;
  let progressed = false;
  while (run.cursor < run.plan.units && run.accumulated <= budget) {
    commitChunk(run, run.cursor);
    run.cursor += 1;
    run.accumulated += 1;
    progressed = true;
  }
  if (progressed) paintAll();
  if (run.cursor >= run.plan.units) { finishRun(); return; }
  requestAnimationFrame(tick);
}

function commitChunk(run, index) {
  const chunk = run.plan.chunk(index);
  state.reader.push(chunk);
  run.bytesSent += chunk.length;
  appendStream(chunk);
  // Live, not-yet-closed proposal: expose the in-progress colour name so the
  // tentative layer can show it while the remaining bytes are still arriving.
  const head = state.reader.partialHead();
  if (head && head.startsWith('p.') && !state.reader.payloadDone) {
    const name = state.reader.partialName();
    const parsed = head.split('.');
    state.partial = name
      ? { name, cell: Number(parsed[3]), frame: Number(parsed[1]) }
      : null;
  } else {
    state.partial = null;
  }
}

function updateProgress(run) {
  const total = run.bytes.length;
  const shown = Math.min(total, run.bytesSent);
  $('stream-progress').style.width = `${(shown / total) * 100}%`;
  $('stream-progress-label').textContent = `${shown} / ${total}`;
}

function finishRun() {
  state.playing = false;
  $('play').disabled = true;
  $('pause').disabled = true;
  $('pause').textContent = '暂停';
  const pending = state.reader.partialPayload?.();
  paintAll();
  setStatus(pending ? '收流结束（有未闭合记录）' : '播放完毕');
}

function stopRun() {
  state.playing = false;
  state.paused = false;
}

function appendStream(chunk) {
  // A streaming decoder keeps a split UTF-8 sequence pending across chunks, so
  // Chinese names never render as replacement characters mid-record.
  state.streamText += streamDecoder.decode(chunk, { stream: true });
  if (state.streamText.length > 6000) state.streamText = state.streamText.slice(-6000);
}

function paintAll() {
  if (state.paintQueued) return;
  state.paintQueued = true;
  requestAnimationFrame(() => {
    state.paintQueued = false;
    state.renderCount += 1;
    renderBoard();
    renderTentative();
    renderCanvas();
    renderEvents();
    renderStream();
    renderStats();
    if (state.run) updateProgress(state.run);
  });
}

const schedulePaint = () => paintAll();

function renderBoard() {
  const tentative = state.session.tentative;
  const committed = state.session.canvas.at(-1);
  const committedByCell = new Map();
  if (committed) for (const item of committed.cells) committedByCell.set(item.cell, item);

  for (const node of document.querySelectorAll('.cell')) {
    const index = Number(node.dataset.cell);
    const tent = tentative.get(index);
    const conf = committedByCell.get(index);
    const tag = node.querySelector('.tag');
    const dot = node.querySelector('.dot');
    node.style.background = '#14181d';
    node.classList.toggle('filled', false);
    if (tent) {
      node.style.background = tent.entry?.hex ?? '#14181d';
      node.classList.add('filled');
      tag.textContent = tent.preview ? `${tent.name}…` : (tent.entry?.name ?? tent.name);
      dot.style.background = tent.preview ? 'var(--tentative)' : 'var(--committed)';
      dot.style.boxShadow = tent.preview ? '0 0 0 3px rgba(217,164,65,0.22)' : 'none';
    } else if (conf) {
      node.style.background = conf.hex ?? '#14181d';
      node.classList.add('filled');
      tag.textContent = conf.name;
      dot.style.background = 'var(--committed)';
      dot.style.boxShadow = 'none';
    } else {
      tag.textContent = '空';
      dot.style.background = 'transparent';
      dot.style.boxShadow = 'none';
    }
  }
}

function renderTentative() {
  const host = $('tentative-grid');
  const tentative = state.session.tentative;
  if (!host.children.length) {
    for (let i = 0; i < CELL_COUNT; i += 1) {
      const mini = document.createElement('div');
      mini.className = 'mini';
      mini.dataset.cell = String(i);
      mini.innerHTML = `<span class="sw"></span><span class="idx">${i}</span><span class="nm">—</span>`;
      host.appendChild(mini);
    }
  }
  let preview = null;
  for (const mini of host.children) {
    const index = Number(mini.dataset.cell);
    const entry = tentative.get(index);
    const sw = mini.querySelector('.sw');
    const nm = mini.querySelector('.nm');
    if (entry) {
      mini.classList.add('active');
      mini.classList.toggle('preview', entry.preview);
      sw.style.background = entry.entry?.hex ?? 'transparent';
      sw.style.opacity = entry.preview ? '0.45' : '0.8';
      nm.textContent = entry.preview ? `${entry.name}…` : (entry.entry?.name ?? entry.name);
      nm.style.color = '#fff';
      if (entry.preview) preview = entry;
    } else {
      mini.classList.remove('active', 'preview');
      sw.style.background = 'transparent';
      nm.textContent = '—';
      nm.style.color = '';
    }
  }
  if (state.partial && state.partial.cell >= 0) {
    const mini = host.querySelector(`.mini[data-cell="${state.partial.cell}"]`);
    if (mini) {
      const resolved = resolveLoose(state.partial.name);
      mini.classList.add('active', 'preview');
      mini.querySelector('.sw').style.background = resolved?.hex ?? 'transparent';
      mini.querySelector('.sw').style.opacity = '0.35';
      const nm = mini.querySelector('.nm');
      nm.textContent = `${state.partial.name}…`;
      nm.style.color = 'var(--tentative)';
      preview = preview ?? { name: state.partial.name, entry: resolved, live: true };
    }
  }
  const note = $('preview-note');
  if (state.partial) {
    const resolved = resolveLoose(state.partial.name);
    note.innerHTML = `接收中：<span class="dash">${escapeHtml(state.partial.name || '…')}</span>${resolved ? ` → <strong>${escapeHtml(resolved.name)}</strong>` : ''}（未闭合，不落定）`;
  } else if (preview) {
    note.innerHTML = `预览：<span class="dash">${escapeHtml(preview.name)}</span> → <strong>${escapeHtml(preview.entry?.name ?? '?')}</strong>（缺末字，尚未确认）`;
  } else if (tentative.size) {
    note.textContent = `${tentative.size} 格暂定，待确认。`;
  } else {
    note.textContent = '暂无暂定改色';
  }
}

function resolveLoose(name) {
  if (!name) return null;
  const resolved = resolveName(name);
  return resolved.status === 'exact' || resolved.status === 'prefix' ? resolved.entry : null;
}

function renderCanvas() {
  const strip = $('canvas-strip');
  const canvas = state.session.canvas;
  if (canvas.length && state.followLatest) state.currentCanvas = canvas.length - 1;
  strip.innerHTML = '';
  canvas.forEach((frame, index) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'frame-chip';
    chip.classList.toggle('active', index === state.currentCanvas);
    chip.title = `第 ${index + 1} 帧 · ${frame.cells.length} 格`;
    for (let c = 0; c < CELL_COUNT; c += 1) {
      const cell = frame.cells.find((item) => item.cell === c);
      const dot = document.createElement('span');
      dot.style.background = cell?.hex ?? '#161c22';
      chip.appendChild(dot);
    }
    chip.addEventListener('click', () => { state.currentCanvas = index; state.followLatest = false; renderCanvas(); });
    strip.appendChild(chip);
  });
  if (state.currentCanvas === null && canvas.length) state.currentCanvas = canvas.length - 1;
  if (state.currentCanvas >= canvas.length) state.currentCanvas = canvas.length - 1;

  const current = $('canvas-current');
  current.innerHTML = '';
  const frame = canvas[state.currentCanvas] ?? null;
  for (let c = 0; c < CELL_COUNT; c += 1) {
    const div = document.createElement('div');
    div.className = 'cv';
    const item = frame?.cells.find((x) => x.cell === c);
    if (item) {
      div.style.background = item.hex;
      div.innerHTML = `<span class="nm">${escapeHtml(item.name)}</span>`;
    }
    current.appendChild(div);
  }
}

function renderEvents() {
  const list = $('events');
  const events = state.session.events;
  for (let i = state.lastEventIndex; i < events.length; i += 1) {
    const event = events[i];
    const li = document.createElement('li');
    const kind = EVENT_KIND[event.type] ?? event.type;
    li.className = String(event.type);
    const sw = event.entry ? `<span class="sw" style="background:${event.entry.hex}"></span>` : '';
    li.innerHTML = `<span class="kind">${kind}</span>${sw}<span class="msg">${escapeHtml(describeEvent(event, kind))}</span>`;
    list.appendChild(li);
    list.scrollTop = list.scrollHeight;
  }
  state.lastEventIndex = events.length;
  $('event-count').textContent = `${events.length} 条`;
}

const EVENT_KIND = {
  [EVENT.CONFIG]: '配置',
  [EVENT.PREVIEW]: '预览',
  [EVENT.TENTATIVE]: '暂定',
  [EVENT.WITHDRAW]: '撤回',
  [EVENT.COMMIT]: '确认',
  [EVENT.REJECT]: '拒绝',
  [EVENT.SUMMARY]: '收流',
  [EVENT.MALFORMED]: '异常',
};

function describeEvent(event, kind) {
  switch (event.type) {
    case EVENT.CONFIG: return `配置 ${event.cells} 格 · ${event.recording}`;
    case EVENT.PREVIEW: return event.entry ? `格 ${event.cell} 缺末字「${event.name}」→ ${event.entry.name}` : `格 ${event.cell ?? '?'} 未解析「${event.name}」`;
    case EVENT.TENTATIVE: return `格 ${event.cell} → ${event.name}`;
    case EVENT.WITHDRAW: return `撤回 ${event.removed} 格暂定`;
    case EVENT.COMMIT: return `确认 ${event.cells.length} 格（第 ${event.canvasIndex + 1} 帧）`;
    case EVENT.REJECT: return `拒绝 ${event.name ?? ''}（${event.why}）`;
    case EVENT.SUMMARY: return `收流 ${event.summary?.commits ?? '?'} 帧`;
    case EVENT.MALFORMED: return `异常记录 ${event.why}`;
    default: return kind;
  }
}

function renderStream() {
  const pre = $('stream');
  pre.textContent = state.streamText;
  pre.scrollTop = pre.scrollHeight;
}

function renderStats() {
  const s = state.session;
  const open = state.reader;
  $('stats').textContent =
    `记录 ${state.recordsSeen} · 暂定 ${s.tentative.size} · 帧 ${s.canvas.length} · 拒绝 ${s.rejects} · 块 ${open.records} → ${open.malformed} 异常`;
}

function setStatus(text) {
  $('status').textContent = text;
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

async function runSelfCheck() {
  const id = $('recording-select').value || 'palette-tour';
  const result = $('selfcheck-result');
  result.className = 'selfcheck-result';
  result.textContent = '自检中…';
  let bytes;
  try {
    const res = await fetch(`/api/recording/${encodeURIComponent(id)}`);
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch {
    result.textContent = '录制加载失败';
    result.classList.add('bad');
    return;
  }
  const canonical = (chunks) => {
    const session = new Session();
    const reader = new RecordReader((rec) => session.apply(rec));
    for (const chunk of chunks) reader.push(chunk);
    return JSON.stringify({
      records: reader.records,
      malformed: reader.malformed,
      canvas: session.canvas,
      events: session.events,
    });
  };
  const base = canonical([bytes]);
  let splits = 0;
  let mismatches = 0;
  for (let at = 1; at < bytes.length; at += 1) {
    if (canonical([bytes.subarray(0, at), bytes.subarray(at)]) !== base) mismatches += 1;
    splits += 1;
  }
  const bytewise = Array.from({ length: bytes.length }, (_, i) => bytes.subarray(i, i + 1));
  const byteMatch = canonical(bytewise) === base;
  const ok = mismatches === 0 && byteMatch;
  result.classList.add(ok ? 'ok' : 'bad');
  result.textContent = ok
    ? `一致 · ${bytes.length} 字节 · ${splits} 个断点 · 逐字节 OK`
    : `不一致 · ${mismatches} 个断点 · 逐字节 ${byteMatch ? 'OK' : 'FAIL'}`;
}

// Expose a tiny harness for automated UI checks.
window.__inkframe = {
  state,
  get: () => ({
    records: state.recordsSeen,
    canvas: state.session.canvas,
    tentative: [...state.session.tentative.entries()],
    events: state.session.events,
  }),
};
