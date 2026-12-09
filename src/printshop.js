// Print sample ticket shop (印刷样票).
//
// The shop is a deterministic fold over completed wire records plus printer
// actions. It is deliberately independent of the byte reader: the reader only
// ever hands over fully closed records, and every effect below is keyed by
// stable identity so fragmented, interleaved or re-delivered bytes converge on
// the same book.
//
// Ticket lifecycle:
//
//   submit s.*   -> reserved  (one colour sheet is earmarked: balance - 1)
//   lock         -> locked    (printer holds the ticket, awaiting sign-off)
//   sign         -> signed    (the physical sheet leaves with the printer;
//                              one entry lands on the author's seat sheet)
//   withdraw w.* while reserved/locked -> cancelled
//                              (reservation released: balance + 1, no voucher)
//   withdraw w.* while signed -> reversed
//                              (the signed sheet is already gone; exactly one
//                              reversal voucher 冲销凭据 is produced)
//
// Identity is (author, plate, edition). Two authors may both use the name
// "湖蓝" on plate 3; their tickets and every withdrawal stay strictly separate.
// Duplicate delivery of the same record key or the same business edition never
// consumes a second sheet and never issues a second voucher.
//
// The append-only `ledger` is the independent 底簿: projections (paper balance,
// tickets, the two seats' physical sign sheets, vouchers) are all derivable by
// folding it. `PrintShop.fromLedger` rebuilds a live shop for reconnect
// verification; replaying already processed records into it stays deduped.

import { parseHead } from './wire.js';
import { resolveName } from './palette.js';

export const AUTHOR_SEATS = Object.freeze([
  { id: 'A', name: '甲席', label: '作者甲' },
  { id: 'B', name: '乙席', label: '作者乙' },
]);

export const TICKET_STATUS = Object.freeze({
  RESERVED: 'reserved',
  LOCKED: 'locked',
  SIGNED: 'signed',
  CANCELLED: 'cancelled',
  REVERSED: 'reversed',
});

export const LEDGER_TYPE = Object.freeze({
  CONFIRMED_FRAME: 'confirmed-frame',
  CONFIRMED_BLOCKS: 'confirmed-blocks',
  SUBMIT_ACCEPTED: 'submit-accepted',
  SUBMIT_REJECTED: 'submit-rejected',
  SUBMIT_DUPLICATE: 'submit-duplicate',
  TICKET_CANCELLED: 'ticket-cancelled',
  WITHDRAW_MISS: 'withdraw-miss',
  WITHDRAW_NOOP: 'withdraw-noop',
  TICKET_LOCKED: 'ticket-locked',
  TICKET_SIGNED: 'ticket-signed',
  REVERSAL_VOUCHER: 'reversal-voucher',
  RECORD_DUPLICATE: 'record-duplicate',
  RECORD_IGNORED: 'record-ignored',
  MESSAGE: 'message',
});

const HEX_RE = /^#?([0-9a-fA-F]{6})$/;

export function ticketKey(author, plate, edition) {
  return `${author}:${plate}:${edition}`;
}

export function voucherId(key) {
  return `RV-${key}`;
}

export function signingId(key) {
  return `SG-${key}`;
}

export function normalizeHex(value) {
  if (typeof value !== 'string') return null;
  const m = HEX_RE.exec(value.trim());
  return m ? `#${m[1].toLowerCase()}` : null;
}

function recordIdentity(rec, head) {
  const p = rec?.payload;
  if (p && typeof p === 'object' && typeof p.rid === 'string' && p.rid.length > 0) {
    return p.rid;
  }
  return typeof rec?.head === 'string' && rec.head.length > 0 ? rec.head : `head-${head?.kind ?? '?'}`;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Fold a ledger event list into a plain read model. This is the reconnect /
 * audit projection: it must agree item by item with a live shop snapshot.
 */
export function projectLedger(events, options = {}) {
  const authors = options.authors ?? AUTHOR_SEATS;
  const paperStock = options.paperStock ?? 64;
  const model = {
    paperStock,
    balance: paperStock,
    blocks: new Map(),
    tickets: new Map(),
    vouchers: new Map(),
    seats: new Map(authors.map((a) => [a.id, { author: a.id, name: a.name, signings: [] }])),
    seen: new Set(),
    stats: {
      records: 0, duplicates: 0, rejected: 0, submits: 0, withdrawals: 0,
      locks: 0, signs: 0, cancels: 0, reversals: 0, messages: 0,
    },
  };
  for (const ev of events) reduceEvent(model, ev);
  return model;
}

function reduceEvent(m, ev) {
  const s = m.stats;
  if (ev.key) m.seen.add(ev.key);
  switch (ev.type) {
    case LEDGER_TYPE.CONFIRMED_FRAME:
    case LEDGER_TYPE.CONFIRMED_BLOCKS:
      for (const block of ev.cells ?? []) {
        m.blocks.set(block.plate, { name: block.name, hex: block.hex, frame: block.frame ?? null });
      }
      break;
    case LEDGER_TYPE.SUBMIT_ACCEPTED: {
      s.submits += 1;
      m.balance -= 1;
      const ticket = clone(ev.ticket);
      ticket.issuedSeq = ev.seq;
      m.tickets.set(ticket.key, ticket);
      break;
    }
    case LEDGER_TYPE.SUBMIT_REJECTED:
      s.rejected += 1;
      break;
    case LEDGER_TYPE.SUBMIT_DUPLICATE:
      s.duplicates += 1;
      break;
    case LEDGER_TYPE.RECORD_DUPLICATE:
      s.duplicates += 1;
      break;
    case LEDGER_TYPE.RECORD_IGNORED:
      s.ignored += 1;
      break;
    case LEDGER_TYPE.MESSAGE:
      s.messages += 1;
      break;
    case LEDGER_TYPE.TICKET_CANCELLED: {
      s.cancels += 1;
      s.withdrawals += 1;
      m.balance += 1;
      const ticket = m.tickets.get(ev.key);
      if (ticket) {
        ticket.status = TICKET_STATUS.CANCELLED;
        ticket.cancelledSeq = ev.seq;
        ticket.cancelledAt = ev.at ?? null;
        ticket.cancelFrom = ev.fromStatus ?? null;
      }
      break;
    }
    case LEDGER_TYPE.WITHDRAW_MISS:
    case LEDGER_TYPE.WITHDRAW_NOOP:
      s.withdrawals += 1;
      break;
    case LEDGER_TYPE.TICKET_LOCKED: {
      s.locks += 1;
      const ticket = m.tickets.get(ev.key);
      if (ticket) {
        ticket.status = TICKET_STATUS.LOCKED;
        ticket.lockedSeq = ev.seq;
        ticket.lock = { operator: ev.operator ?? 'printer', at: ev.at ?? null };
      }
      break;
    }
    case LEDGER_TYPE.TICKET_SIGNED: {
      s.signs += 1;
      const ticket = m.tickets.get(ev.key);
      if (ticket) {
        ticket.status = TICKET_STATUS.SIGNED;
        ticket.signedSeq = ev.seq;
        ticket.signing = clone(ev.signing);
      }
      const seat = m.seats.get(ev.signing?.author);
      if (seat && ev.signing) seat.signings.push(clone(ev.signing));
      break;
    }
    case LEDGER_TYPE.REVERSAL_VOUCHER: {
      s.reversals += 1;
      s.withdrawals += 1;
      m.vouchers.set(ev.voucher.key, clone(ev.voucher));
      const ticket = m.tickets.get(ev.key);
      if (ticket) {
        ticket.status = TICKET_STATUS.REVERSED;
        ticket.reversedSeq = ev.seq;
        ticket.reversalId = ev.voucher.id;
      }
      const seat = m.seats.get(ev.voucher.author);
      const signing = seat?.signings.find((x) => x.key === ev.key);
      if (signing) signing.reversalId = ev.voucher.id;
      break;
    }
    default:
      break;
  }
}

export class PrintShop {
  constructor(options = {}) {
    this.authors = options.authors ?? AUTHOR_SEATS;
    this.paperStock = options.paperStock ?? 64;
    this.now = options.now ?? (() => Date.now());
    this.ledger = [];
    this.listeners = new Set();
    this._resetProjections();
    if (Array.isArray(options.blocks)) this.confirmBlocks(options.blocks, { source: 'seed' });
  }

  _resetProjections() {
    this.balance = this.paperStock;
    this.blocks = new Map();
    this.tickets = new Map();
    this.vouchers = new Map();
    this.seats = new Map(this.authors.map((a) => [
      a.id, { author: a.id, name: a.name, signings: [] },
    ]));
    this.seen = new Set();
    this.stats = {
      records: 0, duplicates: 0, rejected: 0, submits: 0, withdrawals: 0,
      locks: 0, signs: 0, cancels: 0, reversals: 0, messages: 0, ignored: 0,
    };
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Append a confirmed ledger event and fold it into the live projections. */
  _append(type, data = {}) {
    const ev = { seq: this.ledger.length + 1, type, at: this.now(), ...data };
    this.ledger.push(ev);
    reduceEvent(this._modelLike(), ev);
    for (const fn of this.listeners) {
      try { fn(ev); } catch { /* listener errors must not break the fold */ }
    }
    return ev;
  }

  // reduceEvent talks to a structural model; the shop itself exposes the same
  // Map/fields, so pass `this` (it has every projection the reducer touches).
  _modelLike() {
    return this;
  }

  /** Register already-confirmed colour blocks (plate -> settled colour). */
  confirmBlocks(cells, meta = {}) {
    const list = (cells ?? []).map((c) => ({
      plate: Number(c.plate ?? c.cell),
      name: c.name,
      hex: normalizeHex(c.hex) ?? c.hex,
      frame: c.frame ?? null,
    })).filter((c) => Number.isInteger(c.plate) && c.name && c.hex);
    return this._append(LEDGER_TYPE.CONFIRMED_BLOCKS, { key: meta.key ?? `seed:${list.map((c) => c.plate).join('.')}`, cells: list });
  }

  /**
   * Feed one completed reader record. Returns a small outcome descriptor.
   * Every call is idempotent under record identity and business key.
   */
  apply(rec) {
    this.stats.records += 1;
    const head = parseHead(rec?.head);
    if (!head) {
      this._append(LEDGER_TYPE.RECORD_IGNORED, { head: rec?.head ?? null, why: 'bad-head' });
      return { routed: false, outcome: 'ignored' };
    }
    if (rec.malformed || rec.payload === null || typeof rec.payload !== 'object') {
      this._append(LEDGER_TYPE.RECORD_IGNORED, { head: rec.head, why: 'bad-json' });
      return { routed: false, outcome: 'ignored' };
    }

    const key = recordIdentity(rec, head);
    if (this.seen.has(key)) {
      this._append(LEDGER_TYPE.RECORD_DUPLICATE, { key, head: rec.head });
      return { routed: true, outcome: 'duplicate', key };
    }
    this.seen.add(key);

    switch (head.kind) {
      case 'k':
        return this._onConfirmFrame(head, rec.payload, key);
      case 's':
        return this._onSubmit(head, rec.payload, key);
      case 'w':
        return this._onWithdraw(head, rec.payload, key);
      case 'm':
        this._append(LEDGER_TYPE.MESSAGE, {
          key, author: head.author,
          text: typeof rec.payload.text === 'string' ? rec.payload.text : '',
        });
        return { routed: true, outcome: 'message' };
      default:
        // c / p / x / q belong to the whiteboard Session; the shop only needs k.
        return { routed: false, outcome: 'whiteboard-record' };
    }
  }

  _onConfirmFrame(head, payload, key) {
    const names = Array.isArray(payload.cells) ? payload.cells : null;
    if (!names) {
      this._append(LEDGER_TYPE.RECORD_IGNORED, { key, head: head.kind, why: 'confirm-shape' });
      return { routed: true, outcome: 'ignored' };
    }
    const cells = [];
    names.forEach((value, plate) => {
      if (value === null || value === undefined) return;
      const name = typeof value === 'string' ? value : (typeof value?.name === 'string' ? value.name : null);
      if (!name) return;
      const resolved = resolveName(name);
      if (resolved.status === 'exact') {
        cells.push({ plate, name: resolved.entry.name, hex: resolved.entry.hex, frame: head.frame ?? null });
      }
    });
    this._append(LEDGER_TYPE.CONFIRMED_FRAME, { key, frame: head.frame ?? null, cells });
    return { routed: true, outcome: 'confirmed-frame', plates: cells.map((c) => c.plate) };
  }

  _authorName(author) {
    return this.authors.find((a) => a.id === author)?.name ?? author;
  }

  _onSubmit(head, payload, recordKey_) {
    const { author, plate, edition } = head;
    if (!this.authors.some((a) => a.id === author)) {
      this._append(LEDGER_TYPE.SUBMIT_REJECTED, {
        key: recordKey_, author, plate, edition, reason: 'unknown-author',
      });
      return { routed: true, outcome: 'rejected', reason: 'unknown-author' };
    }
    const name = typeof payload.name === 'string' ? payload.name.trim() : '';
    const hex = normalizeHex(payload.hex);
    if (!name || !hex) {
      this._append(LEDGER_TYPE.SUBMIT_REJECTED, {
        key: recordKey_, author, plate, edition, name: payload.name ?? null,
        hex: typeof payload.hex === 'string' ? payload.hex : null, reason: 'bad-color-value',
      });
      return { routed: true, outcome: 'rejected', reason: 'bad-color-value' };
    }

    const key = ticketKey(author, plate, edition);
    const existing = this.tickets.get(key);
    if (existing) {
      // Same business edition re-declared (retry / repeated tail / replay):
      // the existing ticket is the only one that may ever consume paper.
      this._append(LEDGER_TYPE.SUBMIT_DUPLICATE, {
        key, recordKey: recordKey_, author, plate, edition,
        status: existing.status,
      });
      return { routed: true, outcome: 'duplicate', ticket: clone(existing) };
    }

    const block = this.blocks.get(plate);
    if (!block) {
      this._append(LEDGER_TYPE.SUBMIT_REJECTED, {
        key: recordKey_, businessKey: key, author, plate, edition, name, hex,
        reason: 'color-unconfirmed',
      });
      return { routed: true, outcome: 'rejected', reason: 'color-unconfirmed' };
    }
    if (block.name !== name || block.hex !== hex) {
      this._append(LEDGER_TYPE.SUBMIT_REJECTED, {
        key: recordKey_, businessKey: key, author, plate, edition, name, hex,
        block: { name: block.name, hex: block.hex }, reason: 'color-mismatch',
      });
      return { routed: true, outcome: 'rejected', reason: 'color-mismatch' };
    }

    const ticket = {
      id: `T-${key}`,
      key,
      author,
      authorName: this._authorName(author),
      plate,
      edition,
      name,
      hex,
      status: TICKET_STATUS.RESERVED,
      recordKey: recordKey_,
      issuedSeq: null,
      lockedSeq: null,
      signedSeq: null,
      cancelledSeq: null,
      reversedSeq: null,
      lock: null,
      signing: null,
      reversalId: null,
    };
    const ev = this._append(LEDGER_TYPE.SUBMIT_ACCEPTED, { key, ticket });
    ticket.issuedSeq = ev.seq;
    const stored = this.tickets.get(key);
    if (stored) stored.issuedSeq = ev.seq;
    return { routed: true, outcome: 'accepted', ticket: clone(this.tickets.get(key)) };
  }

  _onWithdraw(head, _payload, recordKey_) {
    const { author, plate, edition } = head;
    const key = ticketKey(author, plate, edition);
    const ticket = this.tickets.get(key);
    if (!ticket) {
      this._append(LEDGER_TYPE.WITHDRAW_MISS, {
        key: recordKey_, businessKey: key, author, plate, edition, reason: 'no-ticket',
      });
      return { routed: true, outcome: 'miss', key };
    }

    if (ticket.status === TICKET_STATUS.CANCELLED) {
      this._append(LEDGER_TYPE.WITHDRAW_NOOP, {
        key: recordKey_, businessKey: key, author, plate, edition, reason: 'already-cancelled',
      });
      return { routed: true, outcome: 'noop', status: ticket.status };
    }
    if (ticket.status === TICKET_STATUS.REVERSED || this.vouchers.has(key)) {
      this._append(LEDGER_TYPE.WITHDRAW_NOOP, {
        key: recordKey_, businessKey: key, author, plate, edition, reason: 'already-reversed',
      });
      return { routed: true, outcome: 'noop', status: ticket.status, voucher: this.vouchers.get(key) ? clone(this.vouchers.get(key)) : null };
    }

    if (ticket.status === TICKET_STATUS.SIGNED) {
      const voucher = {
        id: voucherId(key),
        key,
        ticketId: ticket.id,
        author,
        authorName: ticket.authorName,
        plate,
        edition,
        name: ticket.name,
        hex: ticket.hex,
        reason: 'withdraw-after-sign',
        at: this.now(),
      };
      this._append(LEDGER_TYPE.REVERSAL_VOUCHER, { key, voucher });
      return { routed: true, outcome: 'reversed', voucher: clone(this.vouchers.get(key)) };
    }

    // reserved or locked-but-not-signed: only the reservation is cancelled.
    const fromStatus = ticket.status;
    this._append(LEDGER_TYPE.TICKET_CANCELLED, {
      key,
      author,
      plate,
      edition,
      name: ticket.name,
      hex: ticket.hex,
      fromStatus,
      reason: 'author-withdraw',
      at: this.now(),
    });
    return { routed: true, outcome: 'cancelled', ticket: clone(this.tickets.get(key)) };
  }

  _resolveRef(ref) {
    if (ref && typeof ref === 'object') {
      if (typeof ref.key === 'string') return this.tickets.get(ref.key) ?? null;
      if (ref.author !== undefined && ref.plate !== undefined && ref.edition !== undefined) {
        return this.tickets.get(ticketKey(ref.author, ref.plate, ref.edition)) ?? null;
      }
      if (typeof ref.ticketId === 'string') {
        for (const t of this.tickets.values()) if (t.id === ref.ticketId) return t;
      }
    }
    if (typeof ref === 'string') return this.tickets.get(ref) ?? null;
    return null;
  }

  /** Printer locks a ticket (作者 + 版次, plate included on the ticket). */
  lock(ref, operator = 'printer-1') {
    const ticket = this._resolveRef(ref);
    if (!ticket) return { ok: false, reason: 'unknown-ticket' };
    if (ticket.status === TICKET_STATUS.LOCKED) {
      return { ok: true, idempotent: true, ticket: clone(ticket) };
    }
    if (ticket.status !== TICKET_STATUS.RESERVED) {
      return { ok: false, reason: `cannot-lock-${ticket.status}`, ticket: clone(ticket) };
    }
    const at = this.now();
    this._append(LEDGER_TYPE.TICKET_LOCKED, {
      key: ticket.key, operator, at, lock: { operator, at },
    });
    return { ok: true, ticket: clone(this.tickets.get(ticket.key)) };
  }

  /** Printer signs/claims a locked ticket onto the author's physical seat sheet. */
  sign(ref, operator = 'printer-1') {
    const ticket = this._resolveRef(ref);
    if (!ticket) return { ok: false, reason: 'unknown-ticket' };
    if (ticket.status === TICKET_STATUS.SIGNED) {
      return { ok: true, idempotent: true, ticket: clone(ticket), signing: clone(ticket.signing) };
    }
    if (ticket.status !== TICKET_STATUS.LOCKED) {
      return { ok: false, reason: `not-locked-${ticket.status}`, ticket: clone(ticket) };
    }
    const at = this.now();
    const signing = {
      id: signingId(ticket.key),
      key: ticket.key,
      ticketId: ticket.id,
      author: ticket.author,
      authorName: ticket.authorName,
      plate: ticket.plate,
      edition: ticket.edition,
      name: ticket.name,
      hex: ticket.hex,
      operator,
      at,
      reversalId: null,
    };
    this._append(LEDGER_TYPE.TICKET_SIGNED, { key: ticket.key, signing });
    const stored = this.tickets.get(ticket.key);
    return {
      ok: true,
      ticket: clone(stored),
      signing: clone(this.seats.get(ticket.author).signings.at(-1)),
    };
  }

  ticket(ref) {
    const t = this._resolveRef(ref);
    return t ? clone(t) : null;
  }

  seatSheet(author) {
    const seat = this.seats.get(author);
    return seat ? clone(seat) : null;
  }

  vouchersList() {
    return [...this.vouchers.values()].map((v) => clone(v)).sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Ordered submit / withdrawal action sequences as confirmed by the book. */
  sequences() {
    const submissions = [];
    const withdrawals = [];
    for (const ev of this.ledger) {
      if (ev.type === LEDGER_TYPE.SUBMIT_ACCEPTED) {
        submissions.push({
          seq: ev.seq, key: ev.key, author: ev.ticket.author, plate: ev.ticket.plate,
          edition: ev.ticket.edition, name: ev.ticket.name, hex: ev.ticket.hex,
        });
      } else if (ev.type === LEDGER_TYPE.TICKET_CANCELLED) {
        withdrawals.push({
          seq: ev.seq, key: ev.key, author: ev.author, plate: ev.plate, edition: ev.edition,
          outcome: 'cancelled', fromStatus: ev.fromStatus ?? null,
        });
      } else if (ev.type === LEDGER_TYPE.REVERSAL_VOUCHER) {
        withdrawals.push({
          seq: ev.seq, key: ev.key, author: ev.voucher.author, plate: ev.voucher.plate,
          edition: ev.voucher.edition, outcome: 'reversed', voucherId: ev.voucher.id,
        });
      } else if (ev.type === LEDGER_TYPE.WITHDRAW_MISS) {
        withdrawals.push({
          seq: ev.seq, key: ev.businessKey ?? ev.key, author: ev.author, plate: ev.plate,
          edition: ev.edition, outcome: 'miss',
        });
      } else if (ev.type === LEDGER_TYPE.WITHDRAW_NOOP) {
        withdrawals.push({
          seq: ev.seq, key: ev.businessKey ?? ev.key, author: ev.author, plate: ev.plate,
          edition: ev.edition, outcome: 'noop', reason: ev.reason,
        });
      }
    }
    return { submissions, withdrawals };
  }

  /** Serializable item-by-item projection for UI and tests. */
  snapshot() {
    return {
      paperStock: this.paperStock,
      balance: this.balance,
      blocks: [...this.blocks.entries()]
        .map(([plate, b]) => ({ plate, name: b.name, hex: b.hex, frame: b.frame }))
        .sort((a, b) => a.plate - b.plate),
      tickets: [...this.tickets.values()]
        .map((t) => clone(t))
        .sort((a, b) => (a.issuedSeq ?? 0) - (b.issuedSeq ?? 0) || a.key.localeCompare(b.key)),
      vouchers: this.vouchersList(),
      seats: this.authors.map((a) => clone(this.seats.get(a.id))),
      stats: { ...this.stats },
      ledgerLength: this.ledger.length,
    };
  }

  /** The item-by-item book projection the reconnect check compares. */
  bookProjection() {
    const s = this.snapshot();
    return {
      paperStock: s.paperStock,
      balance: s.balance,
      blocks: s.blocks,
      tickets: s.tickets,
      vouchers: s.vouchers,
      seats: s.seats,
    };
  }

  /**
   * Rebuild a live shop from the append-only ledger (reconnect). The rebuilt
   * book is compared item by item; already processed record keys are restored
   * so a replay of delivered records cannot issue anything twice.
   */
  static fromLedger(events, options = {}) {
    const shop = new PrintShop({
      authors: options.authors ?? AUTHOR_SEATS,
      paperStock: options.paperStock ?? 64,
      now: options.now,
    });
    shop.ledger = events.map((ev) => clone(ev));
    for (const ev of shop.ledger) reduceEvent(shop, ev);
    return shop;
  }

  reconnectVerify() {
    const rebuilt = PrintShop.fromLedger(this.ledger, {
      authors: this.authors,
      paperStock: this.paperStock,
      now: this.now,
    });
    const live = this.bookProjection();
    const restored = rebuilt.bookProjection();
    return {
      ok: JSON.stringify(live) === JSON.stringify(restored),
      live,
      restored,
      rebuilt,
    };
  }
}
