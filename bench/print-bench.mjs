// Print-shop dispatch bench (印刷样票压测).
//
// Paces RATE short submit calls per second across the two author lanes
// (one RecordReader per seat, one shared PrintShop), then locks + signs each
// ticket and measures the time from sign-off completion to an asynchronous
// retrieval of the correct ticket (the printer read path). Every retrieved
// ticket is checked field-by-field against the original order
// (author / plate / edition / name / hex / status + seat signing).
//
// Exit code is non-zero when the 150 ms retrieval SLA is breached, any
// ticket is wrong, or not every call completed its sign + retrieval.
//
// Env: RATE=80 (calls/s), DURATION=10 (seconds), SLA_MS=150.

import { performance } from 'node:perf_hooks';
import { RecordReader } from '../src/reader.js';
import { PrintShop, AUTHOR_SEATS } from '../src/printshop.js';
import { recordLine } from '../src/wire.js';

const RATE = Number(process.env.RATE ?? 80);
const DURATION = Number(process.env.DURATION ?? 10);
const SLA_MS = Number(process.env.SLA_MS ?? 150);
const TOTAL = Math.max(1, Math.round(RATE * DURATION));
const INTERVAL_MS = 1000 / RATE;

// Twelve settled plates, one palette colour each. The shop is seeded with
// these blocks so every well-formed declaration is accepted.
const PLATE_COLORS = [
  { name: '珊瑚红', hex: '#e05a4f' },
  { name: '琥珀金', hex: '#d9a441' },
  { name: '松石绿', hex: '#2e9e8f' },
  { name: '黛蓝', hex: '#33577f' },
  { name: '月白', hex: '#eef1f2' },
  { name: '胭脂', hex: '#b93657' },
  { name: '竹青', hex: '#7c9a68' },
  { name: '藤紫', hex: '#7b63a3' },
  { name: '墨玉黑', hex: '#232a30' },
  { name: '琉璃黄', hex: '#e8c15a' },
  { name: '霜灰', hex: '#a7b0b8' },
  { name: '湖蓝', hex: '#3d7ea6' },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function percentile(sortedAsc, p) {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.ceil(p * sortedAsc.length) - 1);
  return sortedAsc[idx];
}

function statsOf(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = samples.reduce((acc, x) => acc + x, 0);
  return {
    n: samples.length,
    avg: samples.length ? sum / samples.length : 0,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    max: sorted.at(-1) ?? 0,
  };
}

async function main() {
  const shop = new PrintShop({ paperStock: TOTAL + 8, authors: AUTHOR_SEATS });
  shop.confirmBlocks(
    PLATE_COLORS.map((c, i) => ({ plate: i + 1, name: c.name, hex: c.hex })),
    { key: 'bench-plates' },
  );

  const lastOutcome = { A: null, B: null };
  const readers = {};
  for (const seat of AUTHOR_SEATS) {
    readers[seat.id] = new RecordReader((rec) => {
      lastOutcome[seat.id] = shop.apply(rec);
    });
  }

  const editionCounters = new Map(); // author:plate -> next edition
  const retrieveLatencies = [];
  const processLatencies = [];
  let dispatched = 0;
  let accepted = 0;
  let locked = 0;
  let signed = 0;
  let retrieved = 0;
  let mismatches = 0;
  const mismatchDetails = [];

  const waitForRetrievals = async (deadlineMs = 10000) => {
    const deadline = performance.now() + deadlineMs;
    while (retrieved < TOTAL && performance.now() < deadline) {
      await sleep(5);
    }
  };

  const dispatchOne = (n) => {
    const author = AUTHOR_SEATS[n % AUTHOR_SEATS.length].id;
    const plateIndex = n % PLATE_COLORS.length;
    const plate = plateIndex + 1;
    const color = PLATE_COLORS[plateIndex];
    const counterKey = `${author}:${plate}`;
    const edition = (editionCounters.get(counterKey) ?? 0) + 1;
    editionCounters.set(counterKey, edition);
    const key = `${author}:${plate}:${edition}`;
    const rid = `bench-${n}`;

    const t0 = performance.now();
    const text = recordLine('s', { author, plate, edition, seq: n + 1 }, {
      rid, name: color.name, hex: color.hex,
    });
    const bytes = new TextEncoder().encode(text);
    lastOutcome[author] = null;
    readers[author].push(bytes);
    const applyOutcome = lastOutcome[author];
    if (applyOutcome?.outcome === 'accepted') accepted += 1;

    const lockRes = shop.lock(key, 'bench-printer');
    if (lockRes.ok) locked += 1;
    const signRes = shop.sign(key, 'bench-printer');
    if (signRes.ok) signed += 1;
    const signedAt = performance.now();
    processLatencies.push(signedAt - t0);

    // Async printer read path after sign-off: the ticket must come back with
    // every field matching the original order, inside the SLA window.
    setImmediate(() => {
      const ticket = shop.ticket(key);
      const sheet = shop.seatSheet(author);
      const fieldOk = !!ticket
        && ticket.status === 'signed'
        && ticket.author === author
        && ticket.plate === plate
        && ticket.edition === edition
        && ticket.name === color.name
        && ticket.hex === color.hex
        && ticket.id === `T-${key}`;
      const seatOk = !!sheet?.signings.some(
        (s) => s.key === key && s.author === author && s.plate === plate
          && s.edition === edition && s.name === color.name && s.hex === color.hex,
      );
      if (!fieldOk || !seatOk) {
        mismatches += 1;
        if (mismatchDetails.length < 5) {
          mismatchDetails.push({ key, fieldOk, seatOk, ticket: ticket ? {
            status: ticket.status, author: ticket.author, plate: ticket.plate,
            edition: ticket.edition, name: ticket.name, hex: ticket.hex,
          } : null });
        }
      }
      retrieveLatencies.push(performance.now() - signedAt);
      retrieved += 1;
    });

    dispatched += 1;
  };

  console.log(`print bench: RATE=${RATE}/s DURATION=${DURATION}s TOTAL=${TOTAL} SLA=${SLA_MS}ms`);
  const runStart = performance.now();
  let nextDue = runStart;
  for (let n = 0; n < TOTAL; n += 1) {
    nextDue = runStart + n * INTERVAL_MS;
    const now = performance.now();
    if (now < nextDue) await sleep(nextDue - now);
    dispatchOne(n);
  }
  const dispatchEnd = performance.now();

  await waitForRetrievals();
  const drainEnd = performance.now();

  const retrieve = statsOf(retrieveLatencies);
  const process = statsOf(processLatencies);
  const slaViolations = retrieveLatencies.filter((x) => x > SLA_MS).length;
  const achievedRate = (TOTAL / ((dispatchEnd - runStart) / 1000));
  const verify = shop.reconnectVerify();
  const snapshot = shop.snapshot();

  const report = {
    config: { rate: RATE, duration: DURATION, total: TOTAL, slaMs: SLA_MS },
    achievedDispatchPerSec: Math.round(achievedRate * 10) / 10,
    dispatchSpanMs: Math.round((dispatchEnd - runStart) * 100) / 100,
    drainMs: Math.round((drainEnd - dispatchEnd) * 100) / 100,
    counts: { dispatched, accepted, locked, signed, retrieved, mismatches },
    retrieveMs: {
      avg: round3(retrieve.avg), p50: round3(retrieve.p50), p95: round3(retrieve.p95),
      p99: round3(retrieve.p99), max: round3(retrieve.max),
      slaViolations,
    },
    processMs: {
      avg: round3(process.avg), p99: round3(process.p99), max: round3(process.max),
    },
    book: {
      paperStock: shop.paperStock,
      balance: shop.balance,
      expectedBalance: shop.paperStock - accepted,
      tickets: snapshot.tickets.length,
      seatSignings: snapshot.seats.reduce((acc, s) => acc + s.signings.length, 0),
      vouchers: snapshot.vouchers.length,
      ledgerEvents: shop.ledger.length,
      reconnectOk: verify.ok,
    },
    mismatchDetails,
  };

  console.log('');
  console.log('counts      ', JSON.stringify(report.counts));
  console.log('dispatch    ', `${report.achievedDispatchPerSec} calls/s achieved over ${report.dispatchSpanMs}ms`);
  console.log('process ms  ', `avg=${report.processMs.avg} p99=${report.processMs.p99} max=${report.processMs.max}`);
  console.log('retrieve ms ', `avg=${report.retrieveMs.avg} p50=${report.retrieveMs.p50} p95=${report.retrieveMs.p95} p99=${report.retrieveMs.p99} max=${report.retrieveMs.max}`);
  console.log(`SLA ${SLA_MS}ms  `, `violations=${slaViolations}`);
  console.log('book        ', JSON.stringify(report.book));
  if (mismatchDetails.length) console.log('mismatches  ', JSON.stringify(mismatchDetails, null, 2));
  console.log('');
  console.log(JSON.stringify(report, null, 2));

  const ok = retrieved === TOTAL
    && accepted === TOTAL
    && signed === TOTAL
    && mismatches === 0
    && slaViolations === 0
    && retrieve.max <= SLA_MS
    && report.book.balance === report.book.expectedBalance
    && verify.ok;
  console.log(ok ? `BENCH PASS: ${RATE} calls/s, every ticket retrieved within ${SLA_MS}ms`
    : 'BENCH FAIL: see report above');
  process.exitCode = ok ? 0 : 1;
}

function round3(x) {
  return Math.round(x * 1000) / 1000;
}

main().catch((error) => {
  console.error('bench crashed:', error);
  process.exitCode = 1;
});
