import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RecordReader } from '../src/reader.js';
import { PrintShop } from '../src/printshop.js';
import { compileRecording, deliveries } from '../src/recording.js';
import { recordLine } from '../src/wire.js';
import {
  buildPrintFixture,
  runTwoAuthorMatrix,
  runChunkedInterleave,
  runWholeReference,
  bookCanon,
  FIXTURE_BLOCKS,
} from '../src/print-matrix.js';

const FIXED_NOW = () => 1_700_000_000_000;

function fixedShop(paperStock = 64, blocks = FIXTURE_BLOCKS) {
  return new PrintShop({ paperStock, now: FIXED_NOW, blocks: blocks.map((b) => ({ ...b })) });
}

test('two-author streams: every byte cut crossed with interleaved reassembly matches whole parse', () => {
  const fixture = buildPrintFixture();
  const report = runTwoAuthorMatrix(fixture, { schedules: ['cross', 'cross-alt'] });
  assert.equal(report.ok, true, `matrix failures: ${JSON.stringify(report.failures.slice(0, 5), null, 2)}`);
  const expectedVariants = (fixture.lanes[0].bytes.length - 1)
    * (fixture.lanes[1].bytes.length - 1) * 2;
  assert.equal(report.variants, expectedVariants);
  assert.equal(report.failureCount, 0);
  // Sanity: the grid really is exhaustive over interior byte positions.
  assert.equal(report.cutPositions.A, fixture.lanes[0].bytes.length - 1);
  assert.equal(report.cutPositions.B, fixture.lanes[1].bytes.length - 1);
});

test('byte-level round-robin interleave of the two author lanes converges', () => {
  const result = runChunkedInterleave(buildPrintFixture(), [1, 2, 3, 7, 16, 64]);
  assert.equal(result.ok, true, JSON.stringify(result.results.filter((r) => !r.ok)));
  assert.equal(result.results.find((r) => r.chunkSize === 1).ok, true);
});

test('each author lane alone is split-tolerant at every byte position', () => {
  const fixture = buildPrintFixture();
  for (const lane of fixture.lanes) {
    const canonical = runWholeReference({ ...fixture, lanes: [lane] });
    const want = canonical.recordCanon[lane.author];
    for (let at = 1; at < lane.bytes.length; at += 1) {
      const emitted = [];
      const reader = new RecordReader((rec) => emitted.push({
        head: rec.head, malformed: !!rec.malformed, payload: rec.payload,
      }));
      reader.push(lane.bytes.subarray(0, at));
      reader.push(lane.bytes.subarray(at));
      assert.equal(reader.malformed, 0, `${lane.author} cut@${at} malformed`);
      assert.equal(JSON.stringify(emitted), want, `${lane.author} cut@${at} records differ`);
    }
  }
});

test('canonical whole parse prints every ticket exactly as the original orders', () => {
  const fixture = buildPrintFixture();
  const ref = runWholeReference(fixture);
  const snap = ref.shop.snapshot();
  assert.equal(snap.balance, fixture.expected.balance);
  const byKey = new Map(snap.tickets.map((t) => [t.key, t]));
  assert.equal(byKey.size, fixture.expected.tickets.length);
  for (const want of fixture.expected.tickets) {
    const got = byKey.get(want.key);
    assert.ok(got, `missing ticket ${want.key}`);
    assert.equal(got.author, want.author, `${want.key} author`);
    assert.equal(got.plate, want.plate, `${want.key} plate`);
    assert.equal(got.edition, want.edition, `${want.key} edition`);
    assert.equal(got.name, want.name, `${want.key} name`);
    assert.equal(got.hex, want.hex, `${want.key} hex`);
    assert.equal(got.status, want.status, `${want.key} status`);
  }
  const seq = ref.shop.sequences();
  assert.deepEqual(
    seq.withdrawals.filter((w) => w.author === 'A').map((w) => [w.key, w.outcome]),
    fixture.expected.aWithdrawals.map((w) => [w.key, w.outcome]),
  );
  assert.deepEqual(
    seq.withdrawals.filter((w) => w.author === 'B').map((w) => [w.key, w.outcome]),
    fixture.expected.bWithdrawals.map((w) => [w.key, w.outcome]),
  );
  // The collision case: both authors hold an independent 湖蓝 on plate 3 ed1.
  assert.ok(byKey.has('A:3:1'));
  assert.ok(byKey.has('B:3:1'));
  assert.notEqual(byKey.get('A:3:1').id, byKey.get('B:3:1').id);
});

test('a repeated tail fragment at every cut never adds a sheet or action', () => {
  const fixture = buildPrintFixture();
  const laneA = fixture.lanes[0];
  const refShop = fixedShop(64);
  const refReader = new RecordReader((rec) => refShop.apply(rec));
  refReader.push(laneA.bytes);
  const wantCanon = bookCanon(refShop);

  for (let at = 1; at < laneA.bytes.length; at += 1) {
    const shop = fixedShop(64);
    const reader = new RecordReader((rec) => shop.apply(rec));
    const prefix = laneA.bytes.subarray(0, at);
    const tail = laneA.bytes.subarray(at);
    reader.push(prefix);
    reader.push(tail);
    reader.push(tail); // 尾片重复发过来
    assert.equal(bookCanon(shop), wantCanon, `repeated tail @${at} changed the book`);
    assert.equal(shop.snapshot().tickets.length, 3, `@${at} ticket count`);
    assert.equal(shop.balance, refShop.balance, `@${at} paper balance`);
  }
});

// ---------------------------------------------------------------------------
// Locked-ticket chaos: withdrawal first fragment in flight while the printer
// locks/signs; old-edition tail repeats and the new-edition record arrive in
// interleaved chunks. Both sign branches are swept over every withdrawal cut.
// ---------------------------------------------------------------------------

function chaosRecords() {
  const enc = (text) => new TextEncoder().encode(text);
  return {
    S1: enc(recordLine('s', { author: 'A', plate: 3, edition: 1, seq: 1 }, {
      rid: 'chaos-S1', name: '湖蓝', hex: '#3d7ea6',
    })),
    W: enc(recordLine('w', { author: 'A', plate: 3, edition: 1, seq: 2 }, { rid: 'chaos-W' })),
    S2: enc(recordLine('s', { author: 'A', plate: 3, edition: 2, seq: 3 }, {
      rid: 'chaos-S2', name: '湖蓝', hex: '#3d7ea6',
    })),
  };
}

function chunkBytes(bytes, size) {
  const out = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.subarray(i, Math.min(bytes.length, i + size)));
  return out;
}

function runLockedChaos({ signed, wCut }) {
  const { S1, W, S2 } = chaosRecords();
  const shop = fixedShop(10, [{ plate: 3, name: '湖蓝', hex: '#3d7ea6' }]);
  const reader = new RecordReader((rec) => shop.apply(rec));

  // Old edition declaration arrives whole and is locked by the printer.
  reader.push(S1);
  assert.equal(shop.ticket('A:3:1').status, 'reserved');
  shop.lock({ author: 'A', plate: 3, edition: 1 }, 'printer-1');
  assert.equal(shop.ticket('A:3:1').status, 'locked');

  // The author's new withdrawal arrives as a first fragment (arbitrary cut).
  reader.push(W.subarray(0, wCut));
  assert.equal(shop.vouchersList().length, 0);
  assert.equal(shop.ticket('A:3:1').status, 'locked');

  // Race: in the signed branch the physical sheet is signed while the
  // withdrawal record is still half-transmitted.
  if (signed) {
    const sign = shop.sign({ author: 'A', plate: 3, edition: 1 }, 'printer-1');
    assert.equal(sign.ok, true);
    assert.equal(shop.ticket('A:3:1').status, 'signed');
  }

  // Complete the withdrawal.
  reader.push(W.subarray(wCut));

  // Burst after the withdrawal record has closed (reader back at a record
  // boundary). Repeated old-edition tail fragments are self-terminating suffix
  // bytes: fed to an idle parser each one commits as a garbage head record and
  // is ignored by the shop. The new edition's own bytes are delivered in chunks
  // so its record is reassembled across pushes. Foreign fragments are never
  // injected mid-record (that would merge two byte streams; the exhaustive
  // cut matrix covers arbitrary fragmentation of the canonical lanes).
  const oldTail = S1.subarray(Math.floor(S1.length * 0.55));
  const s2Pieces = chunkBytes(S2, 29);
  for (let k = 0; k < 3; k += 1) reader.push(oldTail);
  for (const piece of s2Pieces) reader.push(piece);
  reader.push(oldTail);
  reader.push(oldTail);

  // Also replay the old declaration as a cut prefix + completed tail + a
  // repeated tail of that same cut.
  const oldCut = Math.floor(S1.length / 2);
  reader.push(S1.subarray(0, oldCut));
  reader.push(S1.subarray(oldCut));
  reader.push(S1.subarray(oldCut));

  return { shop, reader };
}

for (const signed of [false, true]) {
  test(`locked chaos ${signed ? 'with sign' : 'without sign'}: every withdrawal cut converges`, () => {
    const { W } = chaosRecords();
    for (let wCut = 1; wCut < W.length; wCut += 1) {
      const { shop } = runLockedChaos({ signed, wCut });
      const t1 = shop.ticket('A:3:1');
      const t2 = shop.ticket('A:3:2');
      assert.ok(t2, `wCut ${wCut}: new edition ticket must exist`);
      assert.equal(t2.status, 'reserved');
      assert.equal(t2.name, '湖蓝');
      assert.equal(t2.hex, '#3d7ea6');

      const verify = shop.reconnectVerify();
      assert.equal(verify.ok, true, `wCut ${wCut}: reconnect book mismatch`);

      if (signed) {
        // Already signed colour paper -> exactly one reversal voucher.
        assert.equal(t1.status, 'reversed', `wCut ${wCut}`);
        assert.equal(shop.vouchersList().length, 1, `wCut ${wCut} voucher count`);
        assert.equal(shop.vouchersList()[0].id, 'RV-A:3:1');
        assert.equal(shop.stats.reversals, 1);
        const signings = shop.seatSheet('A').signings;
        assert.equal(signings.length, 1, `wCut ${wCut}: one physical sign sheet`);
        assert.equal(signings[0].reversalId, 'RV-A:3:1');
        // Paper: 10 - S1 - S2; reversal returns no sheet.
        assert.equal(shop.balance, 8, `wCut ${wCut} balance`);
      } else {
        // Not signed yet -> only the reservation is cancelled, no voucher.
        assert.equal(t1.status, 'cancelled', `wCut ${wCut}`);
        assert.equal(t1.cancelFrom, 'locked');
        assert.equal(shop.vouchersList().length, 0, `wCut ${wCut}`);
        assert.equal(shop.seatSheet('A').signings.length, 0, `wCut ${wCut}`);
        // Paper: 10 - S1 + cancel - S2.
        assert.equal(shop.balance, 9, `wCut ${wCut} balance`);
      }

      // Re-deliver all three logical records to the reconnected/rebuilt book:
      // no second ticket, voucher or sheet.
      const rebuilt = PrintShop.fromLedger(shop.ledger, { paperStock: 10, now: FIXED_NOW });
      const recs = [
        { head: 's.A.3.1.01', payload: { rid: 'chaos-S1', name: '湖蓝', hex: '#3d7ea6' }, malformed: false },
        { head: 'w.A.3.1.02', payload: { rid: 'chaos-W' }, malformed: false },
        { head: 's.A.3.2.03', payload: { rid: 'chaos-S2', name: '湖蓝', hex: '#3d7ea6' }, malformed: false },
      ];
      for (const rec of recs) rebuilt.apply(rec);
      assert.equal(rebuilt.vouchersList().length, signed ? 1 : 0);
      assert.equal(rebuilt.snapshot().tickets.length, 2);
      assert.equal(rebuilt.balance, shop.balance);
      assert.equal(rebuilt.reconnectVerify().ok, true);
    }
  });
}

test('compiled print scenario: whole / bytewise / every split yield the same print book', () => {
  const scenario = JSON.parse(readFileSync(
    new URL('../recordings/print-two-authors.scenario.json', import.meta.url),
  ));
  const compiled = compileRecording(scenario);
  assert.equal(compiled.records.length, 18);

  const runPrint = (chunks) => {
    const shop = new PrintShop({ paperStock: scenario.paperStock, authors: scenario.authors, now: FIXED_NOW });
    const reader = new RecordReader((rec) => shop.apply(rec));
    for (const chunk of chunks) reader.push(chunk);
    return { shop, reader };
  };

  const whole = runPrint([compiled.bytes]);
  assert.equal(whole.reader.malformed, 0);
  const snap = whole.shop.snapshot();
  assert.equal(snap.stats.rejected, 2); // truncated hex + unconfirmed plate
  assert.equal(snap.stats.submits, 5);
  assert.equal(snap.balance, 21);
  const wantCanon = bookCanon(whole.shop);
  const wantProjection = JSON.stringify(whole.shop.bookProjection());

  const bytewise = runPrint(deliveries(compiled.bytes).bytewise);
  assert.equal(bytewise.reader.malformed, 0);
  assert.equal(bookCanon(bytewise.shop), wantCanon);
  assert.equal(JSON.stringify(bytewise.shop.bookProjection()), wantProjection);

  let checked = 0;
  for (const chunks of deliveries(compiled.bytes).splits) {
    const variant = runPrint(chunks);
    assert.equal(variant.reader.malformed, 0);
    assert.equal(bookCanon(variant.shop), wantCanon, `split mismatch at ${checked}`);
    assert.equal(JSON.stringify(variant.shop.bookProjection()), wantProjection, `projection mismatch at split ${checked}`);
    checked += 1;
  }
  assert.equal(checked, compiled.bytes.length - 1);

  // The named collision is real in the scenario: both authors' 湖蓝 tickets.
  const keys = snap.tickets.map((t) => t.key);
  assert.ok(keys.includes('A:3:1') && keys.includes('B:3:1'));
  assert.equal(snap.tickets.find((t) => t.key === 'A:3:1').status, 'cancelled');
  assert.equal(snap.tickets.find((t) => t.key === 'B:3:1').status, 'reserved');
  assert.equal(snap.tickets.find((t) => t.key === 'A:3:2').status, 'reserved');
});

test('two-author matrix report stays usable as a browser self-check summary', () => {
  const report = runTwoAuthorMatrix(buildPrintFixture(), { schedules: ['cross'] });
  assert.equal(report.ok, true);
  assert.match(
    `${report.variants} variants`,
    /\d+ variants/,
  );
  assert.ok(report.elapsedMs >= 0);
});
