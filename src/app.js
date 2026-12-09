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
import { PrintShop, AUTHOR_SEATS } from './printshop.js';
import { runTwoAuthorMatrix, buildPrintFixture } from './print-matrix.js';
import { headFor } from './wire.js';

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
  printShop: null,
  printSeq: 0,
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
  $('print-submit').addEventListener('click', () => submitManualPrint());
  $('print-author').addEventListener('change', () => updateEditionSuggestion());
  $('print-plate').addEventListener('change', () => updateEditionSuggestion());
  $('print-reconnect').addEventListener('click', () => runPrintReconnect());
  $('print-matrix-selfcheck').addEventListener('click', () => runPrintMatrixSelfCheck());
  $('print-tickets').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (btn) handlePrintAction(btn.dataset.action, btn.dataset.key);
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
  const proposeRec = { head: `p.${frame}.${seq}.${cell}`, payload: { name: entry.name }, malformed: false };
  const confirmRec = { head: `k.${frame}.${seq}`, payload: { cells: currentCanvasNames(cell, entry.name) }, malformed: false };
  state.session.apply(proposeRec);
  state.session.apply(confirmRec);
  // The operator's palette pick also settles the plate in the independent
  // print book, so a manual 送样 can reference the freshly confirmed colour.
  state.printShop?.apply(proposeRec);
  state.printShop?.apply(confirmRec);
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

  const meta = state.scenarios.find((s) => s.id === id) ?? {};
  state.session = new Session();
  state.session.onEvent(() => schedulePaint());
  state.printShop = new PrintShop({
    paperStock: Number.isFinite(meta.paperStock) ? meta.paperStock : 64,
    authors: Array.isArray(meta.authors) && meta.authors.length ? meta.authors : AUTHOR_SEATS,
  });
  state.printShop.onEvent(() => schedulePaint());
  state.printSeq = 0;
  $('print-feedback').textContent = '选择已确认色块后发起；重复版次不会多耗色纸。';
  $('print-feedback').className = 'print-feedback';
  $('print-reconnect-result').textContent = '重建底簿并逐项比对';
  $('print-reconnect-result').className = 'selfcheck-result';
  $('print-matrix-result').textContent = '148,176 个切分变体';
  $('print-matrix-result').className = 'selfcheck-result';
  $('print-matrix-selfcheck').disabled = false;
  state.reader = new RecordReader((rec) => {
    state.session.apply(rec);
    state.printShop.apply(rec);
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
    renderPrintShop();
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

// ---------------------------------------------------------------------------
// Print sample ticket shop (印刷样票面板)
// ---------------------------------------------------------------------------

const PRINT_STATUS_LABEL = {
  reserved: '待锁定',
  locked: '锁定待签',
  signed: '已签走',
  cancelled: '已取消',
  reversed: '已冲销',
};

const PRINT_LEDGER_LABEL = {
  'confirmed-frame': '确认帧色块',
  'confirmed-blocks': '登记色板',
  'submit-accepted': '送样受理',
  'submit-rejected': '送样拒绝',
  'submit-duplicate': '送样重复',
  'ticket-cancelled': '取消预约',
  'withdraw-miss': '撤回无单',
  'withdraw-noop': '撤回幂等',
  'ticket-locked': '锁定待签',
  'ticket-signed': '落签',
  'reversal-voucher': '冲销凭据',
  'record-duplicate': '记录去重',
  'record-ignored': '忽略碎片',
  message: '作者留言',
};

function nextPrintSeq() {
  state.printSeq += 1;
  return state.printSeq;
}

function printFeedback(text, ok = null) {
  const el = $('print-feedback');
  el.textContent = text;
  el.className = `print-feedback${ok === true ? ' ok' : ok === false ? ' bad' : ''}`;
}

function renderPrintShop() {
  const shop = state.printShop;
  const host = $('print-tickets');
  if (!shop) {
    host.innerHTML = '<p class="print-empty">印刷底簿尚未初始化。</p>';
    return;
  }
  const snap = shop.snapshot();
  $('print-balance').textContent = String(snap.balance);
  $('print-stock').textContent = String(snap.paperStock);
  $('print-ticket-count').textContent = `样票 ${snap.tickets.length}`;
  $('print-voucher-count').textContent = `冲销凭据 ${snap.vouchers.length}`;

  syncPrintForm(shop);

  host.innerHTML = snap.tickets.length
    ? snap.tickets.map(ticketRowHtml).join('')
    : '<p class="print-empty">还没有样票：播放「双作者湖蓝样票」录制，或在右侧用已确认色块发起送样。</p>';

  $('print-seats').innerHTML = snap.seats.map((seat) => `
    <div class="seat-sheet">
      <div class="seat-head">
        <span class="seat-name">${escapeHtml(seat.name)}</span>
        <span class="seat-count">${seat.signings.length} 单实物签单</span>
      </div>
      <ol class="sign-list">
        ${seat.signings.length
          ? seat.signings.map((s) => `
            <li class="${s.reversalId ? 'reversed' : ''}">
              <span class="sign-key">${escapeHtml(s.author)} · 板${s.plate} · 第${s.edition}版</span>
              <span class="sign-color"><i style="background:${s.hex}"></i>${escapeHtml(s.name)}<code>${s.hex}</code></span>
              <span class="sign-op">${escapeHtml(s.operator ?? '')}</span>
              ${s.reversalId ? `<span class="rev-tag">冲销 ${escapeHtml(s.reversalId)}</span>` : ''}
            </li>`).join('')
          : '<li class="sign-empty">暂无实物签单</li>'}
      </ol>
    </div>`).join('');

  $('print-vouchers').innerHTML = snap.vouchers.length
    ? snap.vouchers.map((v) => `
      <li><code>${escapeHtml(v.id)}</code> · ${escapeHtml(v.authorName)} 板${v.plate} 第${v.edition}版 · ${escapeHtml(v.name)} <code>${v.hex}</code></li>
    `).join('')
    : '<li class="voucher-empty">暂无冲销凭据（已签走的样票撤回时才开一张）</li>';

  const recent = shop.ledger.slice(-12).reverse();
  $('print-ledger').innerHTML = recent.length
    ? recent.map((ev) => `
      <li>
        <span class="led-seq">#${ev.seq}</span>
        <span class="led-type">${escapeHtml(PRINT_LEDGER_LABEL[ev.type] ?? ev.type)}</span>
        <span class="led-key" title="${escapeHtml(ledgerEventKey(ev))}">${escapeHtml(ledgerEventKey(ev))}</span>
      </li>`).join('')
    : '<li class="voucher-empty">底簿暂无已确认事件</li>';
}

function ticketRowHtml(t) {
  const actions = [];
  if (t.status === 'reserved') {
    actions.push(`<button type="button" data-action="lock" data-key="${t.key}">锁定</button>`);
    actions.push(`<button type="button" class="danger-ghost" data-action="withdraw" data-key="${t.key}">作者撤回</button>`);
  } else if (t.status === 'locked') {
    actions.push(`<button type="button" class="primary" data-action="sign" data-key="${t.key}">签领</button>`);
    actions.push(`<button type="button" class="danger-ghost" data-action="withdraw" data-key="${t.key}">作者撤回</button>`);
  } else if (t.status === 'signed') {
    actions.push(`<button type="button" class="danger-ghost" data-action="withdraw" data-key="${t.key}" title="纸已签走：仅产生一张冲销凭据">撤回冲销</button>`);
  }
  return `
    <article class="ticket-row status-${t.status}" data-key="${t.key}">
      <div class="ticket-main">
        <span class="ticket-author">${escapeHtml(t.authorName)}<em>${escapeHtml(t.author)}</em></span>
        <span class="ticket-plate">板号 ${t.plate}</span>
        <span class="ticket-swatch" style="background:${t.hex}" aria-hidden="true"></span>
        <span class="ticket-color">${escapeHtml(t.name)}<code>${t.hex}</code></span>
        <span class="ticket-edition">第 ${t.edition} 版</span>
        <span class="ticket-status badge-${t.status}">${PRINT_STATUS_LABEL[t.status] ?? t.status}</span>
      </div>
      <div class="ticket-actions">${actions.join('')}</div>
    </article>`;
}

function ledgerEventKey(ev) {
  const base = ev.key ?? ev.head ?? '';
  return ev.reason ? `${base} · ${ev.reason}` : String(base);
}

/** Rebuild the form selects only when their option set changed; keep focus/value. */
function syncPrintForm(shop) {
  const authorSel = $('print-author');
  const authorSig = shop.authors.map((a) => a.id).join(',');
  if (authorSel.dataset.sig !== authorSig) {
    authorSel.dataset.sig = authorSig;
    authorSel.innerHTML = shop.authors
      .map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}（${escapeHtml(a.id)} 席）</option>`)
      .join('');
  }

  const plateSel = $('print-plate');
  const blocks = shop.snapshot().blocks;
  const plateSig = blocks.map((b) => `${b.plate}:${b.name}:${b.hex}`).join('|');
  if (plateSel.dataset.sig !== plateSig) {
    const previous = plateSel.value;
    plateSel.dataset.sig = plateSig;
    plateSel.innerHTML = blocks.length
      ? blocks.map((b) => `<option value="${b.plate}">板 ${b.plate} · ${escapeHtml(b.name)} ${b.hex}</option>`).join('')
      : '<option value="">（暂无已确认色块）</option>';
    if (previous && [...plateSel.options].some((o) => o.value === previous)) plateSel.value = previous;
    updateEditionSuggestion();
  }
}

function updateEditionSuggestion() {
  const shop = state.printShop;
  if (!shop) return;
  const author = $('print-author').value;
  const plate = Number($('print-plate').value);
  if (!author || !Number.isInteger(plate)) return;
  let maxEdition = 0;
  for (const t of shop.tickets.values()) {
    if (t.author === author && t.plate === plate) maxEdition = Math.max(maxEdition, t.edition);
  }
  $('print-edition').value = String(maxEdition + 1);
}

function submitManualPrint() {
  const shop = state.printShop;
  if (!shop) return;
  const author = $('print-author').value;
  const plate = Number($('print-plate').value);
  const edition = Math.max(1, Number($('print-edition').value) || 1);
  const block = shop.blocks.get(plate);
  if (!block) {
    printFeedback(`板 ${plate} 还没有已确认色块：先在白板确认颜色，或播放双作者样票录制。`, false);
    return;
  }
  const seq = nextPrintSeq();
  const head = headFor('s', { author, plate, edition, seq });
  const outcome = shop.apply({
    head,
    payload: { rid: `ui-s-${seq}-${author}-${plate}-${edition}`, name: block.name, hex: block.hex },
    malformed: false,
  });
  if (outcome.outcome === 'accepted') {
    printFeedback(`送样已受理：${shop.authors.find((a) => a.id === author)?.name ?? author} · 板${plate} · 第${edition}版 · ${block.name} ${block.hex}（色纸余额 ${shop.balance}）`, true);
  } else if (outcome.outcome === 'duplicate') {
    printFeedback(`版次 ${author}:${plate}:${edition} 已存在（${outcome.ticket?.status ?? '已有样票'}）：幂等去重，未多耗色纸。`, null);
  } else {
    printFeedback(`送样被拒绝：${outcome.reason ?? outcome.outcome}（预览/未落定颜色不出单）`, false);
  }
  updateEditionSuggestion();
  paintAll();
}

function handlePrintAction(action, key) {
  const shop = state.printShop;
  if (!shop || !key) return;
  const [author, plateRaw, editionRaw] = key.split(':');
  const ref = { author, plate: Number(plateRaw), edition: Number(editionRaw) };
  const seatName = shop.authors.find((a) => a.id === author)?.name ?? author;

  if (action === 'lock') {
    const r = shop.lock(ref, 'UI印刷员');
    printFeedback(r.ok ? `已锁定 ${key}，等待印刷员签领。` : `锁定失败：${r.reason}`, r.ok);
  } else if (action === 'sign') {
    const r = shop.sign(ref, 'UI印刷员');
    printFeedback(r.ok ? `已签领 ${key}：实物色纸落到${seatName}签单。` : `签领失败：${r.reason}`, r.ok);
  } else if (action === 'withdraw') {
    const seq = nextPrintSeq();
    const head = headFor('w', { author, plate: ref.plate, edition: ref.edition, seq });
    const outcome = shop.apply({
      head,
      payload: { rid: `ui-w-${seq}-${key}` },
      malformed: false,
    });
    const messages = {
      cancelled: `撤回 ${key}：尚未签走，只取消预约并释放一张色纸。`,
      reversed: `撤回 ${key}：色纸已实际签走，仅生成一张冲销凭据 ${shop.vouchers.get(key)?.id ?? `RV-${key}`}。`,
      duplicate: `撤回 ${key} 的重复投递：已去重，没有第二张凭据。`,
      noop: `撤回 ${key}：该版次已处理过（${outcome.reason ?? 'noop'}）。`,
      miss: `撤回 ${key}：底簿中没有对应样票。`,
      ignored: `撤回 ${key} 的记录无法解析，已忽略。`,
    };
    printFeedback(messages[outcome.outcome] ?? `撤回 ${key}：${outcome.outcome}`, outcome.outcome !== 'ignored');
  }
  paintAll();
}

function runPrintReconnect() {
  const shop = state.printShop;
  const el = $('print-reconnect-result');
  if (!shop) return;
  const verify = shop.reconnectVerify();
  el.className = `selfcheck-result ${verify.ok ? 'ok' : 'bad'}`;
  el.textContent = verify.ok
    ? `核验通过 · 从底簿重建 ${verify.rebuilt.snapshot().tickets.length} 张样票、${verify.rebuilt.vouchersList().length} 张凭据，逐项一致`
    : '核验失败 · 重建底簿与当前投影不一致';
}

async function runPrintMatrixSelfCheck() {
  const btn = $('print-matrix-selfcheck');
  const el = $('print-matrix-result');
  btn.disabled = true;
  el.className = 'selfcheck-result';
  el.textContent = '严测中：两位作者所有字节切分 × 交错调度…';
  // Let the "running" label paint before the synchronous exhaustive sweep.
  await new Promise((resolve) => setTimeout(resolve, 60));
  const report = runTwoAuthorMatrix(buildPrintFixture());
  btn.disabled = false;
  el.className = `selfcheck-result ${report.ok ? 'ok' : 'bad'}`;
  el.textContent = report.ok
    ? `严测通过 · ${report.variants.toLocaleString('en-US')} 变体 = ${report.pairs.toLocaleString('en-US')} 切分对 × ${report.schedules.length} 交错调度 · ${report.failureCount} 失败 · ${report.elapsedMs}ms`
    : `严测失败 · ${report.failureCount} 个变体不一致`;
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
    print: state.printShop ? state.printShop.snapshot() : null,
  }),
  printBook: () => (state.printShop ? state.printShop.bookProjection() : null),
};
