// Browser end-to-end check for the print sample-ticket UI.
//
// Assumes `node server.mjs` is listening on http://localhost:4317.
// Run: node test/ui-print.mjs
//
// Covers:
//   - the print-two-authors recording drives the shared PrintShop through the
//     same RecordReader callback as the whiteboard Session;
//   - printer lock -> sign -> author withdrawal on B:3:1 produces exactly one
//     reversal voucher and one seat signing, balance unchanged;
//   - the manual 发起送样 form creates A:7:2 / B:7:2 and A's late withdrawal
//     cancels only A's edition (name/plate collision isolation in the UI);
//   - the 重连核验 button reports an item-by-item rebuild match;
//   - the 印刷严测自检 button runs the full 148,176-variant matrix in-page;
//   - no uncaught page errors; screenshot to /tmp/ui-print.png.

import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { launchEnv } from './harness.mjs';

const BASE = process.env.UI_BASE ?? 'http://localhost:4317';
const browser = await chromium.launch({ env: launchEnv() });
const page = await browser.newPage({ viewport: { width: 1440, height: 1400 } });
const pageErrors = [];
const consoleErrors = [];
page.on('pageerror', (error) => pageErrors.push(error.message));
page.on('console', (msg) => {
  if (msg.type() === 'error') consoleErrors.push(msg.text());
});

let failed = false;
try {
  await page.goto(BASE, { waitUntil: 'networkidle' });

  // ---- Load and play the two-author print scenario -----------------------
  await page.selectOption('#recording-select', 'print-two-authors');
  await page.waitForFunction(
    () => window.__inkframe.state.run && window.__inkframe.state.run.plan.units > 0,
    null,
    { timeout: 10000 },
  );
  await page.click('#play');
  await page.waitForFunction(
    () => !window.__inkframe.state.playing
      && window.__inkframe.state.run.cursor >= window.__inkframe.state.run.plan.units,
    null,
    { timeout: 30000 },
  );

  await page.waitForFunction(
    () => {
      const sh = window.__inkframe.state.printShop;
      return sh && sh.snapshot().tickets.length === 5 && sh.balance === 21;
    },
    null,
    { timeout: 15000 },
  );

  const book = await page.evaluate(() => {
    const sh = window.__inkframe.state.printShop;
    const snap = sh.snapshot();
    return {
      balance: snap.balance,
      tickets: snap.tickets.map((t) => ({
        key: t.key, author: t.author, plate: t.plate, edition: t.edition,
        name: t.name, hex: t.hex, status: t.status,
      })),
      seats: snap.seats.map((s) => ({ id: s.id, name: s.name, signings: s.signings.length })),
      blocks: snap.blocks,
    };
  });
  console.log('scenario book:', JSON.stringify(book, null, 2));

  assert.equal(book.balance, 21);
  assert.deepEqual(
    book.tickets.map((t) => t.key).sort(),
    ['A:3:1', 'A:3:2', 'A:7:1', 'B:3:1', 'B:5:1'].sort(),
  );
  const b31 = book.tickets.find((t) => t.key === 'B:3:1');
  assert.ok(b31, 'B:3:1 ticket present');
  assert.deepEqual(
    [b31.author, b31.plate, b31.edition, b31.name, b31.hex],
    ['B', 3, 1, '湖蓝', '#3d7ea6'],
  );
  assert.equal(book.tickets.find((t) => t.key === 'A:3:1').status, 'cancelled');
  assert.equal(book.tickets.find((t) => t.key === 'B:5:1').status, 'cancelled');

  // The ticket queue rendered every field.
  await page.waitForSelector('.ticket-row[data-key="B:3:1"] .ticket-status.badge-reserved', { timeout: 5000 });
  const rowText = await page.textContent('.ticket-row[data-key="B:3:1"]');
  for (const expected of ['乙席', '板号 3', '湖蓝', '#3d7ea6', '第 1 版']) {
    assert.ok(rowText.includes(expected), `ticket row missing "${expected}": ${rowText}`);
  }

  // ---- Printer lock -> sign -> author withdrawal (signed branch) ---------
  await page.click('button[data-action="lock"][data-key="B:3:1"]');
  await page.waitForFunction(
    () => window.__inkframe.state.printShop.ticket('B:3:1')?.status === 'locked',
    null,
    { timeout: 5000 },
  );
  await page.waitForSelector('.ticket-row[data-key="B:3:1"] .ticket-status.badge-locked');

  await page.click('button[data-action="sign"][data-key="B:3:1"]');
  await page.waitForFunction(
    () => window.__inkframe.state.printShop.ticket('B:3:1')?.status === 'signed',
    null,
    { timeout: 5000 },
  );
  await page.waitForSelector('.ticket-row[data-key="B:3:1"] .ticket-status.badge-signed');
  const seatBAfterSign = await page.evaluate(() =>
    window.__inkframe.state.printShop.seatSheet('B').signings.length);
  assert.equal(seatBAfterSign, 1);

  await page.click('button[data-action="withdraw"][data-key="B:3:1"]');
  await page.waitForFunction(
    () => window.__inkframe.state.printShop.ticket('B:3:1')?.status === 'reversed',
    null,
    { timeout: 5000 },
  );

  const chaos = await page.evaluate(() => {
    const sh = window.__inkframe.state.printShop;
    return {
      balance: sh.balance,
      vouchers: sh.vouchersList().map((v) => v.id),
      seatBSignings: sh.seatSheet('B').signings.map((s) => ({ key: s.key, reversalId: s.reversalId })),
      verify: sh.reconnectVerify().ok,
    };
  });
  console.log('B:3:1 after withdraw-after-sign:', JSON.stringify(chaos, null, 2));
  assert.equal(chaos.balance, 21, 'sign + reversal must not move paper balance');
  assert.deepEqual(chaos.vouchers, ['RV-B:3:1']);
  assert.equal(chaos.seatBSignings.length, 1);
  assert.equal(chaos.seatBSignings[0].reversalId, 'RV-B:3:1');
  assert.equal(chaos.verify, true);
  await page.waitForSelector('#print-vouchers li code');
  const voucherText = await page.textContent('#print-vouchers');
  assert.ok(voucherText.includes('RV-B:3:1'));
  assert.ok((await page.textContent('#print-seats')).includes('冲销 RV-B:3:1'));

  // ---- Manual form: same plate/colour across seats, isolated withdrawal ---
  await page.selectOption('#print-author', 'A');
  await page.selectOption('#print-plate', '7');
  await page.fill('#print-edition', '2');
  await page.click('#print-submit');
  await page.waitForFunction(
    () => window.__inkframe.state.printShop.ticket('A:7:2')?.status === 'reserved',
    null,
    { timeout: 5000 },
  );

  await page.selectOption('#print-author', 'B');
  await page.selectOption('#print-plate', '7');
  await page.fill('#print-edition', '2');
  await page.click('#print-submit');
  await page.waitForFunction(
    () => window.__inkframe.state.printShop.ticket('B:7:2')?.status === 'reserved',
    null,
    { timeout: 5000 },
  );

  const feedbackAfterSubmit = await page.textContent('#print-feedback');
  assert.ok(feedbackAfterSubmit.includes('送样已受理'), feedbackAfterSubmit);

  // A's late withdrawal hits only A:7:2.
  await page.click('button[data-action="withdraw"][data-key="A:7:2"]');
  await page.waitForFunction(
    () => window.__inkframe.state.printShop.ticket('A:7:2')?.status === 'cancelled',
    null,
    { timeout: 5000 },
  );
  const isolation = await page.evaluate(() => {
    const sh = window.__inkframe.state.printShop;
    return {
      balance: sh.balance,
      a72: sh.ticket('A:7:2')?.status,
      b72: sh.ticket('B:7:2')?.status,
      vouchers: sh.vouchersList().length,
    };
  });
  console.log('collision isolation via form:', JSON.stringify(isolation));
  assert.equal(isolation.a72, 'cancelled');
  assert.equal(isolation.b72, 'reserved', 'B\'s same-plate new edition must survive A\'s withdrawal');
  assert.equal(isolation.vouchers, 1, 'unsigned cancel creates no voucher');
  assert.equal(isolation.balance, 20, '21 + 2 submits - 1 cancel');

  // ---- Reconnect verification button --------------------------------------
  await page.click('#print-reconnect');
  await page.waitForFunction(
    () => document.querySelector('#print-reconnect-result').classList.contains('ok'),
    null,
    { timeout: 5000 },
  );
  const reconnectText = await page.textContent('#print-reconnect-result');
  console.log('reconnect result:', reconnectText);
  assert.ok(reconnectText.includes('核验通过'));

  // ---- In-page exhaustive matrix self-check -------------------------------
  await page.click('#print-matrix-selfcheck');
  await page.waitForFunction(
    () => {
      const el = document.querySelector('#print-matrix-result');
      return el.classList.contains('ok') || el.classList.contains('bad');
    },
    null,
    { timeout: 90000 },
  );
  const matrixText = await page.textContent('#print-matrix-result');
  console.log('matrix self-check:', matrixText);
  assert.ok(matrixText.includes('严测通过'), matrixText);
  assert.ok(matrixText.includes('148,176'), matrixText);
  assert.ok(matrixText.includes('0 失败'), matrixText);

  await page.screenshot({ path: '/tmp/ui-print.png', fullPage: true });
  console.log('screenshot: /tmp/ui-print.png');
} catch (error) {
  failed = true;
  console.error('UI PRINT CHECK FAILED:', error);
  await page.screenshot({ path: '/tmp/ui-print-fail.png', fullPage: true }).catch(() => {});
} finally {
  const filteredConsole = consoleErrors.filter((t) => !/favicon|Failed to load resource.*404/.test(t));
  console.log('page errors:', pageErrors.length ? pageErrors : 'none');
  console.log('console errors:', filteredConsole.length ? filteredConsole : 'none');
  await browser.close();
  if (failed || pageErrors.length || filteredConsole.length) process.exitCode = 1;
}
