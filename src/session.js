// Session state: a pure fold over wire records.
//
//   tentative: Map<cell, { name, entry, frame, preview }>  – not yet committed
//   canvas:    Array<{ at, cells:[{cell, name}] }>          – committed states
//
// A proposal with a partial-but-unique name (e.g. "珊瑚" for 珊瑚红) may be
// previewed on the tentative layer only. It never becomes a commit; a commit
// carrying that partial name is rejected, leaving the previous committed
// state untouched. A withdraw drops the tentative color of its frame. A confirm
// freezes the current tentative layer into a canvas state and clears it.
//
// All transitions are deterministic given the record order, so identical
// delivery content yields identical canvases and event lists.

import { resolveName, entryByName } from './palette.js';
import { parseHead } from './wire.js';

export const EVENT = Object.freeze({
  CONFIG: 'config',
  PREVIEW: 'preview',
  TENTATIVE: 'tentative',
  WITHDRAW: 'withdraw',
  COMMIT: 'commit',
  REJECT: 'reject',
  SUMMARY: 'summary',
  MALFORMED: 'malformed',
});

export class Session {
  constructor() {
    this.events = [];
    this.tentative = new Map();
    this.canvas = [];
    this.config = null;
    this.summary = null;
    this.rejects = 0;
    this.pending = null;
    this.cells = 0;
    this.listener = null;
  }

  onEvent(fn) {
    this.listener = fn;
  }

  _emit(event) {
    this.events.push(event);
    if (this.listener) this.listener(event);
  }

  apply(rec) {
    const head = parseHead(rec.head);
    if (!head) {
      this._emit({ type: EVENT.MALFORMED, head: rec.head, why: 'bad-head' });
      return;
    }
    if (rec.malformed || rec.payload === null) {
      this._emit({ type: EVENT.MALFORMED, head: rec.head, why: 'bad-json' });
      return;
    }
    const p = rec.payload;
    switch (head.kind) {
      case 'c':
        this.config = p;
        this.cells = p.cells;
        this._emit({ type: EVENT.CONFIG, cells: p.cells, palette: p.palette, recording: p.recording });
        break;
      case 'p':
        this._propose(head, p);
        break;
      case 'x':
        this._withdraw(head);
        break;
      case 'k':
        this._confirm(head, p);
        break;
      case 'q':
        this.summary = p;
        this._emit({ type: EVENT.SUMMARY, summary: p });
        break;
      case 's':
      case 'w':
      case 'm':
        // Print sample-ticket protocol records are folded by PrintShop; the
        // whiteboard Session has no canvas transition for them and must not
        // report them as malformed.
        break;
      default:
        this._emit({ type: EVENT.MALFORMED, head: rec.head, why: 'unknown-kind' });
    }
  }

  _propose(head, payload) {
    const cell = head.cell;
    const name = typeof payload.name === 'string' ? payload.name : '';
    if (cell === null || cell < 0 || cell >= this.cells) {
      this._emit({ type: EVENT.MALFORMED, head: head.kind, why: 'cell-range', cell });
      return;
    }
    this.pending = { frame: head.frame, cell };

    const exact = resolveName(name);
    if (exact.status === 'exact') {
      this.tentative.set(cell, { name, entry: exact.entry, frame: head.frame, preview: false });
      this._emit({ type: EVENT.TENTATIVE, frame: head.frame, cell, name, entry: exact.entry, preview: false });
      return;
    }
    if (exact.status === 'prefix') {
      this.tentative.set(cell, { name, entry: exact.entry, frame: head.frame, preview: true });
      this._emit({ type: EVENT.PREVIEW, frame: head.frame, cell, name, entry: exact.entry, preview: true });
      return;
    }
    this.tentative.delete(cell);
    this._emit({ type: EVENT.PREVIEW, frame: head.frame, cell, name, entry: null, preview: true, unresolved: exact.status });
  }

  _withdraw(head) {
    let removed = 0;
    for (const [cell, entry] of this.tentative) {
      if (entry.frame === head.frame) {
        this.tentative.delete(cell);
        removed += 1;
      }
    }
    this.pending = null;
    this._emit({ type: EVENT.WITHDRAW, frame: head.frame, removed });
  }

  _confirm(head, payload) {
    const names = Array.isArray(payload.cells) ? payload.cells : null;
    if (!names) {
      this._emit({ type: EVENT.REJECT, frame: head.frame, why: 'commit-shape' });
      return;
    }
    const entries = [];
    for (let cell = 0; cell < names.length; cell += 1) {
      const value = names[cell];
      if (value === null || value === undefined) continue;
      const name = typeof value === 'string' ? value : value.name;
      const result = resolveName(name);
      if (result.status !== 'exact') {
        this.rejects += 1;
        this._emit({ type: EVENT.REJECT, frame: head.frame, cell, name, why: `commit-${result.status}` });
        continue;
      }
      entries.push({ cell, name: result.entry.name, hex: result.entry.hex });
    }
    this.canvas.push({ at: this.canvas.length, frame: head.frame, cells: entries });
    this.tentative.clear();
    this.pending = null;
    this._emit({ type: EVENT.COMMIT, frame: head.frame, canvasIndex: this.canvas.length - 1, cells: entries });
  }

  /** Fold an ordered array of completed records. */
  ingest(records) {
    for (const rec of records) this.apply(rec);
    return this;
  }
}

export function foldRecords(records) {
  const session = new Session();
  session.ingest(records);
  return session;
}
