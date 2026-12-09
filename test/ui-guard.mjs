import { chromium } from 'playwright';
import { launchEnv } from './harness.mjs';
const env = launchEnv();
const browser = await chromium.launch({ env });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
await page.goto('http://localhost:4317/', { waitUntil: 'networkidle' });

// 1) User picks a cell and a palette colour -> committed immediately.
await page.locator('.cell[data-cell="0"]').click();
await page.locator('.palette button', { hasText: '松石绿' }).click();
const afterUser = await page.evaluate(() => {
  const g = window.__inkframe.get();
  return { frames: g.canvas.length, last: g.canvas.at(-1)?.cells ?? [] };
});

// 2) Play the partial-guard recording and inspect rejects.
await page.selectOption('#recording-select', 'partial-guard');
await page.waitForFunction(() => window.__inkframe.state.run?.plan?.units > 0);
await page.click('#play');
await page.waitForFunction(() => !window.__inkframe.state.playing && window.__inkframe.state.run.cursor >= window.__inkframe.state.run.plan.units, null, { timeout: 15000 });
const guardState = await page.evaluate(() => {
  const g = window.__inkframe.get();
  return {
    frames: g.canvas.length,
    final: g.canvas.at(-1).cells.map((c) => [c.cell, c.name]),
    rejects: g.events.filter((e) => e.type === 'reject').map((e) => e.name),
    previews: g.events.filter((e) => e.type === 'preview').map((e) => e.name),
    committedAny: g.canvas.flatMap((f) => f.cells.map((c) => c.name)),
  };
});
console.log('afterUser', JSON.stringify(afterUser));
console.log('guard', JSON.stringify(guardState));
console.log('badCommitted', ['珊','珊瑚','石','朱砂'].filter((n) => guardState.committedAny.includes(n)));
console.log('errors', errors.length ? errors : 'none');
await page.screenshot({ path: '/tmp/ui-guard.png', fullPage: true });
await browser.close();
