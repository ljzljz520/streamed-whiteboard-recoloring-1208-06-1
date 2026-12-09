import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PrintShop, TICKET_STATUS, ticketKey } from '../src/printshop.js';
import { recordLine, headFor } from '../src/wire.js';

const FIXED_NOW = () => 1_700_000_000_000;

function makeShop(options = {}) {
  return new PrintShop({ paperStock: options.paperStock ?? 64, now: FIXED_NOW, ...options });
}

/** Build and apply one wire record through the shop. */
function send(shop, kind, parts, payload) {
  const head = headFor(kind, parts);
  const text = recordLine(kind, parts, payload);
  const rec = { head, payload, malformed: false, raw: text };
  return shop.apply(rec);
}

function submit(shop, author, plate, edition, extra = {}) {
  return send(shop, 's', { author, plate, edition, seq: extra.seq ?? edition }, {
    rid: extra.rid ?? `r-${author}-${plate}-${edition}`,
    name: extra.name ?? '湖蓝',
    hex: extra.hex ?? '#3d7ea6',
  });
}

function withdraw(shop, author, plate, edition, extra = {}) {
  return send(shop, 'w', { author, plate, edition, seq: extra.seq ?? edition + 50 }, {
    rid: extra.rid ?? `w-${author}-${plate}-${edition}`,
  });
}

function seedLake(shop, plate = 3) {
  shop.confirmBlocks([{ plate, name: '湖蓝', hex: '#3d7ea6' }], { key: `seed-${plate}` });
}

test('a ticket is issued only for a colour already confirmed on that plate', () => {
  const shop = makeShop();
  seedLake(shop, 3);

  const ok = submit(shop, 'A', 3, 1);
  assert.equal(ok.outcome, 'accepted');
  const t = shop.ticket({ author: 'A', plate: 3, edition: 1 });
  assert.equal(t.status, TICKET_STATUS.RESERVED);
  assert.deepEqual(
    [t.author, t.plate, t.edition, t.name, t.hex],
    ['A', 3, 1, '湖蓝', '#3d7ea6'],
  );
  assert.equal(shop.balance, 63); // one colour sheet earmarked

  // No confirmed block on plate 9 -> preview / unsettled colour never出单.
  const noBlock = submit(shop, 'A', 9, 1, { name: '琉璃黄', hex: '#e8c15a', rid: 'r-a9' });
  assert.equal(noBlock.outcome, 'rejected');
  assert.equal(noBlock.reason, 'color-unconfirmed');
  assert.equal(shop.tickets.size ?? shop.snapshot().tickets.length, 1);
  assert.equal(shop.balance, 63);

  // A complete record carrying a half colour value is rejected at value level.
  const halfHex = submit(shop, 'A', 3, 2, { hex: '#3d7', rid: 'r-half' });
  assert.equal(halfHex.outcome, 'rejected');
  assert.equal(halfHex.reason, 'bad-color-value');
  assert.equal(shop.snapshot().tickets.length, 1);

  // Declared colour must match the settled block on the plate.
  const mismatch = submit(shop, 'A', 3, 3, { name: '黛蓝', hex: '#33577f', rid: 'r-mm' });
  assert.equal(mismatch.outcome, 'rejected');
  assert.equal(mismatch.reason, 'color-mismatch');
  assert.equal(shop.balance, 63);

  // Uppercase / no-hash hex normalises and matches the palette value.
  const upper = submit(shop, 'A', 3, 4, { hex: '3D7EA6', rid: 'r-upper' });
  assert.equal(upper.outcome, 'accepted');
  assert.equal(shop.ticket('A:3:4').hex, '#3d7ea6');
  assert.equal(shop.balance, 62);
});

test('a k confirm registers only exact palette colours; prefixes stay unconfirmed', () => {
  const shop = makeShop();
  // 湖 is the unique prefix of 湖蓝 -> preview only, must not register.
  shop.apply({
    head: 'k.0.01', payload: { cells: [null, '湖'] }, malformed: false,
  });
  assert.equal(shop.blocks.has(1), false);
  const early = submit(shop, 'A', 1, 1);
  assert.equal(early.outcome, 'rejected');
  assert.equal(early.reason, 'color-unconfirmed');

  // 石 is ambiguous (石青/石绿) and registers nothing either.
  shop.apply({ head: 'k.1.02', payload: { cells: [null, null, '石'] }, malformed: false });
  assert.equal(shop.blocks.has(2), false);

  // The exact full name settles the block and the sample can be issued.
  shop.apply({ head: 'k.2.03', payload: { cells: [null, null, null, '湖蓝'] }, malformed: false });
  assert.deepEqual(shop.blocks.get(3), { name: '湖蓝', hex: '#3d7ea6', frame: 2 });
  assert.equal(submit(shop, 'A', 3, 1).outcome, 'accepted');
});

test('free-text mentions of the same colour name never create tickets', () => {
  const shop = makeShop();
  seedLake(shop);
  const msg = send(shop, 'm', { author: 'A', seq: 1 }, {
    rid: 'm1', text: '正文里顺口提到湖蓝，还有 {"name":"湖蓝"} 的假结构',
  });
  assert.equal(msg.outcome, 'message');
  assert.equal(shop.snapshot().tickets.length, 0);
  assert.equal(shop.stats.messages, 1);

  // A garbage head (e.g. a re-sent tail fragment without framing) is ignored.
  shop.apply({ head: '正文里的湖蓝尾巴', payload: null, malformed: false });
  assert.equal(shop.snapshot().tickets.length, 0);
  assert.equal(shop.stats.ignored, 1);
  assert.equal(shop.balance, 64);
});

test('two authors sharing name and plate stay isolated; one withdrawal hits only its own', () => {
  const shop = makeShop();
  seedLake(shop, 3);

  const a1 = submit(shop, 'A', 3, 1);
  const b1 = submit(shop, 'B', 3, 1);
  assert.equal(a1.outcome, 'accepted');
  assert.equal(b1.outcome, 'accepted');
  assert.ok(shop.ticket('A:3:1'));
  assert.ok(shop.ticket('B:3:1'));
  assert.notEqual(shop.ticket('A:3:1').id, shop.ticket('B:3:1').id);
  assert.equal(shop.balance, 62);

  // A's late withdrawal cancels only A's edition.
  const wa = withdraw(shop, 'A', 3, 1);
  assert.equal(wa.outcome, 'cancelled');
  assert.equal(shop.ticket('A:3:1').status, TICKET_STATUS.CANCELLED);
  assert.equal(shop.ticket('B:3:1').status, TICKET_STATUS.RESERVED);
  assert.equal(shop.balance, 63); // A's sheet released; B's still earmarked

  // B's own withdrawal is required to cancel B.
  const wb = withdraw(shop, 'B', 3, 1);
  assert.equal(wb.outcome, 'cancelled');
  assert.equal(shop.ticket('B:3:1').status, TICKET_STATUS.CANCELLED);
  assert.equal(shop.balance, 64);
});

test('duplicate records and repeated business editions never consume extra paper', () => {
  const shop = makeShop();
  seedLake(shop);
  const rec = {
    head: 's.A.3.1.01',
    payload: { rid: 'dup-1', name: '湖蓝', hex: '#3d7ea6' },
    malformed: false,
  };
  assert.equal(shop.apply(rec).outcome, 'accepted');
  assert.equal(shop.apply(rec).outcome, 'duplicate'); // exact record replay
  assert.equal(shop.snapshot().tickets.length, 1);
  assert.equal(shop.balance, 63);

  // Same (author, plate, edition) re-declared with a new transport identity
  // (retried call / repeated tail) is the same business ticket.
  const retry = shop.apply({
    head: 's.A.3.1.02',
    payload: { rid: 'dup-2', name: '湖蓝', hex: '#3d7ea6' },
    malformed: false,
  });
  assert.equal(retry.outcome, 'duplicate');
  assert.equal(shop.snapshot().tickets.length, 1);
  assert.equal(shop.balance, 63);

  // Withdrawal replay is exactly-once too.
  const wRec = { head: 'w.A.3.1.03', payload: { rid: 'w-dup' }, malformed: false };
  assert.equal(shop.apply(wRec).outcome, 'cancelled');
  assert.equal(shop.apply(wRec).outcome, 'duplicate');
  assert.equal(shop.balance, 64);
  const laterW = shop.apply({ head: 'w.A.3.1.04', payload: { rid: 'w-late' }, malformed: false });
  assert.equal(laterW.outcome, 'noop');
  assert.equal(laterW.reason ?? shop.ledger.at(-1).reason, 'already-cancelled');
  assert.equal(shop.balance, 64);
});

test('printer locks and signs by author + plate + edition onto the right seat sheet', () => {
  const shop = makeShop();
  seedLake(shop, 3);
  submit(shop, 'A', 3, 1);
  submit(shop, 'B', 3, 1);

  // Sign without a lock is rejected.
  const earlySign = shop.sign({ author: 'A', plate: 3, edition: 1 });
  assert.equal(earlySign.ok, false);
  assert.match(earlySign.reason, /^not-locked/);

  const lockA = shop.lock({ author: 'A', plate: 3, edition: 1 }, 'printer-周');
  assert.equal(lockA.ok, true);
  assert.equal(lockA.ticket.status, TICKET_STATUS.LOCKED);
  assert.equal(shop.lock({ author: 'A', plate: 3, edition: 1 }).idempotent, true);

  const signA = shop.sign({ author: 'A', plate: 3, edition: 1 }, 'printer-周');
  assert.equal(signA.ok, true);
  assert.equal(signA.ticket.status, TICKET_STATUS.SIGNED);
  assert.deepEqual(
    [signA.signing.author, signA.signing.plate, signA.signing.edition, signA.signing.name, signA.signing.hex],
    ['A', 3, 1, '湖蓝', '#3d7ea6'],
  );
  // The sign lands on 甲席 only; 乙席 sheet stays empty until B is signed.
  assert.equal(shop.seatSheet('A').signings.length, 1);
  assert.equal(shop.seatSheet('B').signings.length, 0);

  shop.lock({ author: 'B', plate: 3, edition: 1 });
  shop.sign({ author: 'B', plate: 3, edition: 1 }, 'printer-吴');
  assert.equal(shop.seatSheet('B').signings.length, 1);
  assert.equal(shop.seatSheet('A').signings.length, 1);

  // Idempotent sign / unknown key handling.
  assert.equal(shop.sign({ author: 'A', plate: 3, edition: 1 }).idempotent, true);
  assert.equal(shop.lock({ author: 'A', plate: 99, edition: 1 }).ok, false);
  assert.equal(shop.sign({ author: 'A', plate: 99, edition: 1 }).ok, false);
  // Paper was earmarked at issue; signing does not move the balance again.
  assert.equal(shop.balance, 62);
});

test('withdraw after sign produces exactly one reversal voucher', () => {
  const shop = makeShop({ paperStock: 10 });
  seedLake(shop, 3);
  submit(shop, 'A', 3, 1, { rid: 'signed-s' });
  shop.lock('A:3:1');
  shop.sign('A:3:1');

  const w = withdraw(shop, 'A', 3, 1, { rid: 'signed-w' });
  assert.equal(w.outcome, 'reversed');
  assert.equal(w.voucher.id, 'RV-A:3:1');
  assert.equal(shop.ticket('A:3:1').status, TICKET_STATUS.REVERSED);
  assert.equal(shop.vouchersList().length, 1);
  assert.equal(shop.seatSheet('A').signings[0].reversalId, 'RV-A:3:1');
  // The signed sheet is already physical: reversal does not return paper.
  assert.equal(shop.balance, 9);

  // Same withdrawal record replayed -> record dedup, still one voucher.
  const wRec = { head: 'w.A.3.1.51', payload: { rid: 'signed-w' }, malformed: false };
  assert.equal(shop.apply(wRec).outcome, 'duplicate');
  // A brand-new withdrawal instruction for the same signed ticket -> no second voucher.
  const again = withdraw(shop, 'A', 3, 1, { rid: 'signed-w-late', seq: 77 });
  assert.equal(again.outcome, 'noop');
  assert.equal(shop.vouchersList().length, 1);
  assert.equal(shop.stats.reversals, 1);
  assert.equal(shop.balance, 9);
});

test('withdraw while locked but unsigned only cancels the reservation', () => {
  const shop = makeShop({ paperStock: 10 });
  seedLake(shop, 3);
  submit(shop, 'A', 3, 1);
  shop.lock('A:3:1');
  assert.equal(shop.ticket('A:3:1').status, TICKET_STATUS.LOCKED);

  const w = withdraw(shop, 'A', 3, 1);
  assert.equal(w.outcome, 'cancelled');
  assert.equal(w.ticket.status, TICKET_STATUS.CANCELLED);
  assert.equal(w.ticket.cancelFrom, TICKET_STATUS.LOCKED);
  assert.equal(shop.vouchersList().length, 0);
  assert.equal(shop.seatSheet('A').signings.length, 0);
  assert.equal(shop.balance, 10); // reservation released
});

test('paper balance and seat sheets follow the confirmed event order', () => {
  const shop = makeShop({ paperStock: 10 });
  shop.confirmBlocks([
    { plate: 3, name: '湖蓝', hex: '#3d7ea6' },
    { plate: 7, name: '黛蓝', hex: '#33577f' },
  ], { key: 'seed-two' });

  submit(shop, 'A', 3, 1, { rid: 'p1' });          // balance 9
  submit(shop, 'B', 3, 1, { rid: 'p2' });          // balance 8
  shop.lock('A:3:1'); shop.sign('A:3:1');          // A seat signing #1
  withdraw(shop, 'A', 3, 1, { rid: 'p3' });        // signed -> voucher, balance 8
  submit(shop, 'A', 7, 1, { name: '黛蓝', hex: '#33577f', rid: 'p4' }); // 7
  shop.lock('A:7:1');
  withdraw(shop, 'A', 7, 1, { rid: 'p5' });        // locked -> cancel, balance 8

  assert.equal(shop.balance, 8);
  const seq = shop.sequences();
  assert.deepEqual(seq.submissions.map((s) => s.key), ['A:3:1', 'B:3:1', 'A:7:1']);
  assert.deepEqual(seq.withdrawals.map((w) => [w.key, w.outcome]), [
    ['A:3:1', 'reversed'],
    ['A:7:1', 'cancelled'],
  ]);
  assert.deepEqual(shop.seatSheet('A').signings.map((s) => s.key), ['A:3:1']);
  assert.equal(shop.seatSheet('A').signings[0].reversalId, 'RV-A:3:1');
  assert.deepEqual(shop.seatSheet('B').signings, []);
  assert.equal(shop.vouchersList()[0].id, 'RV-A:3:1');

  // The ledger itself is append-only and ordered.
  assert.ok(shop.ledger.every((ev, i) => ev.seq === i + 1));
});

test('reconnect rebuilds the independent book item by item and replay stays safe', () => {
  const shop = makeShop({ paperStock: 12 });
  seedLake(shop, 3);
  const recs = [];
  recs.push({ head: 's.A.3.1.01', payload: { rid: 'rc-s1', name: '湖蓝', hex: '#3d7ea6' }, malformed: false });
  recs.push({ head: 's.B.3.1.02', payload: { rid: 'rc-s2', name: '湖蓝', hex: '#3d7ea6' }, malformed: false });
  for (const rec of recs) shop.apply(rec);
  shop.lock('A:3:1');
  shop.sign('A:3:1');
  shop.apply({ head: 'w.A.3.1.03', payload: { rid: 'rc-w1' }, malformed: false });

  const verify = shop.reconnectVerify();
  assert.equal(verify.ok, true, JSON.stringify(verify.live).slice(0, 400));

  // Rebuilt shop is a live shop: its projections match and its seen keys restore.
  const rebuilt = PrintShop.fromLedger(shop.ledger, { paperStock: 12, now: FIXED_NOW });
  assert.equal(rebuilt.balance, shop.balance);
  assert.equal(rebuilt.vouchersList().length, 1);
  assert.equal(rebuilt.seatSheet('A').signings.length, 1);

  // Re-deliver the already issued records to the reconnected shop: no new
  // tickets, sheets or vouchers (record keys restore; business keys guard too).
  for (const rec of recs) rebuilt.apply(rec);
  rebuilt.apply({ head: 'w.A.3.1.03', payload: { rid: 'rc-w1' }, malformed: false });
  const recheck = rebuilt.reconnectVerify();
  assert.equal(recheck.ok, true);
  assert.equal(rebuilt.snapshot().tickets.length, 2);
  assert.equal(rebuilt.vouchersList().length, 1);
  assert.equal(rebuilt.balance, shop.balance);
});

test('unknown author declarations are rejected without a ticket', () => {
  const shop = makeShop();
  seedLake(shop);
  const r = send(shop, 's', { author: 'C', plate: 3, edition: 1, seq: 1 }, {
    rid: 'c1', name: '湖蓝', hex: '#3d7ea6',
  });
  assert.equal(r.outcome, 'rejected');
  assert.equal(r.reason, 'unknown-author');
  assert.equal(shop.snapshot().tickets.length, 0);
});

test('ticketKey is stable and matches the printer lookup convention', () => {
  assert.equal(ticketKey('A', 3, 1), 'A:3:1');
  const shop = makeShop();
  seedLake(shop);
  submit(shop, 'A', 3, 1);
  assert.equal(shop.ticket('A:3:1').key, ticketKey('A', 3, 1));
  assert.equal(shop.ticket({ author: 'A', plate: 3, edition: 1 }).id, 'T-A:3:1');
});
