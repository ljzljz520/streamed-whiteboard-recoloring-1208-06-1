// Two-author streaming matrix for the print shop.
//
// The fixture is a pair of independent byte streams (one per author seat).
// `runTwoAuthorMatrix` cuts BOTH streams at every possible byte position and
// reassembles each cut pair through two independent RecordReaders in interleaved
// chunk schedules. Every variant must converge on:
//   - exactly the whole-stream records per lane (parser split tolerance);
//   - the same per-author submit/withdraw action sequence;
//   - the same ticket book (author / plate / colour / edition / status);
//   - the same paper balance.
//
// Cross-author interleaving cannot perturb one author's book because every
// ticket and withdrawal is keyed by (author, plate, edition); within a lane
// the reader preserves record order regardless of chunk cuts.

import { RecordReader } from './reader.js';
import { PrintShop } from './printshop.js';
import { recordLine } from './wire.js';

export const LAKE_BLUE = { name: '湖蓝', hex: '#3d7ea6' };

export const FIXTURE_BLOCKS = [
  { plate: 3, name: '湖蓝', hex: '#3d7ea6' },
  { plate: 5, name: '胭脂', hex: '#b93657' },
  { plate: 7, name: '黛蓝', hex: '#33577f' },
];

const CALLS_A = [
  { op: 'submit', plate: 3, edition: 1, name: '湖蓝', hex: '#3d7ea6', rid: 'fx-A-s1' },
  { op: 'message', text: '正文里顺口提到湖蓝，只是一句闲话', rid: 'fx-A-m1' },
  { op: 'submit', plate: 7, edition: 1, name: '黛蓝', hex: '#33577f', rid: 'fx-A-s2' },
  { op: 'withdraw', plate: 3, edition: 1, rid: 'fx-A-w1' },
  { op: 'submit', plate: 3, edition: 2, name: '湖蓝', hex: '#3d7ea6', rid: 'fx-A-s3' },
];

const CALLS_B = [
  { op: 'submit', plate: 3, edition: 1, name: '湖蓝', hex: '#3d7ea6', rid: 'fx-B-s1' },
  { op: 'message', text: '湖蓝', rid: 'fx-B-m1' },
  { op: 'submit', plate: 5, edition: 1, name: '胭脂', hex: '#b93657', rid: 'fx-B-s2' },
  { op: 'withdraw', plate: 5, edition: 1, rid: 'fx-B-w1' },
  { op: 'submit', plate: 3, edition: 2, name: '湖蓝', hex: '#3d7ea6', rid: 'fx-B-s3' },
];

export function encodeLane(author, calls) {
  const parts = [];
  const records = [];
  let seq = 0;
  for (const call of calls) {
    seq += 1;
    let kind;
    let headParts;
    let payload;
    if (call.op === 'submit') {
      kind = 's';
      headParts = { author, plate: call.plate, edition: call.edition, seq };
      payload = { rid: call.rid, name: call.name, hex: call.hex };
    } else if (call.op === 'withdraw') {
      kind = 'w';
      headParts = { author, plate: call.plate, edition: call.edition, seq };
      payload = { rid: call.rid };
    } else {
      kind = 'm';
      headParts = { author, seq };
      payload = { rid: call.rid, text: call.text ?? '' };
    }
    const text = recordLine(kind, headParts, payload);
    const bytes = new TextEncoder().encode(text);
    parts.push(bytes);
    records.push({ ...call, kind, text, bytes });
  }
  let total = 0;
  for (const p of parts) total += p.length;
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { bytes.set(p, at); at += p.length; }
  return { author, calls, bytes, records };
}

export function buildPrintFixture() {
  return {
    blocks: FIXTURE_BLOCKS.map((b) => ({ ...b })),
    lanes: [encodeLane('A', CALLS_A), encodeLane('B', CALLS_B)],
    expected: {
      balance: 60,
      tickets: [
        { key: 'A:3:1', author: 'A', plate: 3, edition: 1, name: '湖蓝', hex: '#3d7ea6', status: 'cancelled' },
        { key: 'A:7:1', author: 'A', plate: 7, edition: 1, name: '黛蓝', hex: '#33577f', status: 'reserved' },
        { key: 'A:3:2', author: 'A', plate: 3, edition: 2, name: '湖蓝', hex: '#3d7ea6', status: 'reserved' },
        { key: 'B:3:1', author: 'B', plate: 3, edition: 1, name: '湖蓝', hex: '#3d7ea6', status: 'reserved' },
        { key: 'B:5:1', author: 'B', plate: 5, edition: 1, name: '胭脂', hex: '#b93657', status: 'cancelled' },
        { key: 'B:3:2', author: 'B', plate: 3, edition: 2, name: '湖蓝', hex: '#3d7ea6', status: 'reserved' },
      ],
      aWithdrawals: [{ key: 'A:3:1', outcome: 'cancelled' }],
      bWithdrawals: [{ key: 'B:5:1', outcome: 'cancelled' }],
    },
  };
}

function newShop(blocks) {
  return new PrintShop({ paperStock: 64, blocks: blocks.map((b) => ({ ...b })) });
}

/** Canonical whole-byte parse of both lanes, A then B. */
export function runWholeReference(fixture) {
  const shop = newShop(fixture.blocks);
  const emitted = new Map();
  const recordCanon = {};
  for (const lane of fixture.lanes) {
    const list = [];
    emitted.set(lane.author, list);
    const reader = new RecordReader((rec) => {
      list.push(normalizeRec(rec));
      shop.apply(rec);
    });
    reader.push(lane.bytes);
    recordCanon[lane.author] = JSON.stringify(list);
  }
  return { shop, emitted, recordCanon, bookCanon: bookCanon(shop) };
}

function normalizeRec(rec) {
  return { head: rec.head, malformed: !!rec.malformed, payload: rec.payload };
}

/**
 * Compact deterministic canonical book for hot-loop comparison. Global ledger
 * seq order is intentionally omitted: cross-author chunk interleaving may
 * reorder events across seats, while per-author action order and every ticket
 * field must be identical.
 */
export function bookCanon(shop) {
  const ticketLines = [];
  for (const t of shop.tickets.values()) {
    ticketLines.push([t.key, t.status, t.name, t.hex].join('|'));
  }
  ticketLines.sort();
  const actions = { A: [], B: [] };
  const pushAction = (author, line) => { if (actions[author]) actions[author].push(line); };
  for (const ev of shop.ledger) {
    if (ev.type === 'submit-accepted') {
      const t = ev.ticket;
      pushAction(t.author, `S:${t.author}:${t.plate}:${t.edition}:${t.name}:${t.hex}`);
    } else if (ev.type === 'ticket-cancelled') {
      pushAction(ev.author, `C:${ev.author}:${ev.plate}:${ev.edition}:${ev.fromStatus ?? ''}`);
    } else if (ev.type === 'reversal-voucher') {
      const v = ev.voucher;
      pushAction(v.author, `R:${v.author}:${v.plate}:${v.edition}`);
    } else if (ev.type === 'withdraw-miss') {
      pushAction(ev.author, `M:${ev.author}:${ev.plate}:${ev.edition}`);
    } else if (ev.type === 'withdraw-noop') {
      pushAction(ev.author, `N:${ev.author}:${ev.plate}:${ev.edition}:${ev.reason ?? ''}`);
    }
  }
  return [
    `balance=${shop.balance}`,
    `tickets=${ticketLines.join(';')}`,
    `A=${actions.A.join(',')}`,
    `B=${actions.B.join(',')}`,
  ].join('#');
}

function runCutVariant(fixture, i, j, schedule) {
  const [laneA, laneB] = fixture.lanes;
  const shop = newShop(fixture.blocks);
  const emitted = { A: [], B: [] };
  const readerA = new RecordReader((rec) => { emitted.A.push(normalizeRec(rec)); shop.apply(rec); });
  const readerB = new RecordReader((rec) => { emitted.B.push(normalizeRec(rec)); shop.apply(rec); });

  const a1 = laneA.bytes.subarray(0, i);
  const a2 = laneA.bytes.subarray(i);
  const b1 = laneB.bytes.subarray(0, j);
  const b2 = laneB.bytes.subarray(j);

  if (schedule === 'cross') {
    readerA.push(a1); readerB.push(b1); readerA.push(a2); readerB.push(b2);
  } else if (schedule === 'cross-alt') {
    readerB.push(b1); readerA.push(a1); readerB.push(b2); readerA.push(a2);
  } else {
    throw new Error(`unknown schedule ${schedule}`);
  }
  return { shop, emitted };
}

function compareToReference(variant, ref) {
  if (JSON.stringify(variant.emitted.A) !== ref.recordCanon.A) {
    return { kind: 'records', author: 'A' };
  }
  if (JSON.stringify(variant.emitted.B) !== ref.recordCanon.B) {
    return { kind: 'records', author: 'B' };
  }
  const canon = bookCanon(variant.shop);
  if (canon !== ref.bookCanon) {
    return { kind: 'book', got: canon, want: ref.bookCanon };
  }
  return null;
}

/**
 * Exhaustive pairwise cut matrix: every interior byte position of both lanes
 * crossed with two chunk interleavings. Returns a compact report; `failures`
 * is capped for display but `failureCount` is exact.
 */
export function runTwoAuthorMatrix(fixture = buildPrintFixture(), options = {}) {
  const schedules = options.schedules ?? ['cross', 'cross-alt'];
  const [laneA, laneB] = fixture.lanes;
  const ref = runWholeReference(fixture);
  const failures = [];
  let failureCount = 0;
  let pairs = 0;
  let variants = 0;
  const started = performanceNow();

  for (let i = 1; i < laneA.bytes.length; i += 1) {
    for (let j = 1; j < laneB.bytes.length; j += 1) {
      pairs += 1;
      for (const schedule of schedules) {
        variants += 1;
        const variant = runCutVariant(fixture, i, j, schedule);
        const problem = compareToReference(variant, ref);
        if (problem) {
          failureCount += 1;
          if (failures.length < 20) failures.push({ i, j, schedule, ...problem });
        }
      }
    }
  }

  return {
    ok: failureCount === 0,
    laneBytes: { A: laneA.bytes.length, B: laneB.bytes.length },
    cutPositions: { A: laneA.bytes.length - 1, B: laneB.bytes.length - 1 },
    pairs,
    schedules,
    variants,
    failureCount,
    failures,
    elapsedMs: Math.round((performanceNow() - started) * 100) / 100,
    canonical: ref.bookCanon,
  };
}

/**
 * Fine-grained round-robin chunk interleave: each lane is sliced into
 * `chunkSize` byte chunks and pushes alternate between lanes, preserving each
 * lane's byte order. chunkSize=1 is a true byte-level two-author interleave.
 */
export function runChunkedInterleave(fixture = buildPrintFixture(), chunkSizes = [1, 3, 7, 16, 64]) {
  const ref = runWholeReference(fixture);
  const results = [];
  for (const chunkSize of chunkSizes) {
    const shop = newShop(fixture.blocks);
    const emitted = { A: [], B: [] };
    const readers = {};
    for (const lane of fixture.lanes) {
      readers[lane.author] = new RecordReader((rec) => {
        emitted[lane.author].push(normalizeRec(rec));
        shop.apply(rec);
      });
    }
    const cursors = { A: 0, B: 0 };
    const lanes = Object.fromEntries(fixture.lanes.map((l) => [l.author, l]));
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const author of ['A', 'B']) {
        const lane = lanes[author];
        const cur = cursors[author];
        if (cur >= lane.bytes.length) continue;
        const end = Math.min(lane.bytes.length, cur + chunkSize);
        readers[author].push(lane.bytes.subarray(cur, end));
        cursors[author] = end;
        progressed = true;
      }
    }
    const variant = { shop, emitted };
    const problem = compareToReference(variant, ref);
    results.push({ chunkSize, ok: problem === null, problem });
  }
  return { ok: results.every((r) => r.ok), results };
}

function performanceNow() {
  return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
}
