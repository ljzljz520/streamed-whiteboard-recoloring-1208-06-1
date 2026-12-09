import { chromium } from 'playwright';
import { launchEnv } from './harness.mjs';
const env = launchEnv();
const browser = await chromium.launch({ env });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
await page.goto('http://localhost:4317/', { waitUntil: 'networkidle' });
await page.click('#play');
await page.waitForFunction(() => window.__inkframe.state.session.canvas.length > 0, null, { timeout: 5000 });
await page.waitForTimeout(200);
const mid = await page.evaluate(() => {
  const g = window.__inkframe.get();
  return { records: g.records, frames: g.canvas.length, tentative: g.tentative.map(([c, e]) => [c, e.name, e.preview]), events: g.events.length };
});
console.log('mid', JSON.stringify(mid));
await page.waitForFunction(() => !window.__inkframe.state.playing, null, { timeout: 15000 });
const end = await page.evaluate(() => {
  const g = window.__inkframe.get();
  return {
    records: g.records,
    frames: g.canvas.length,
    final: g.canvas.at(-1).cells.map((c) => c.name),
    tentative: g.tentative.map(([c, e]) => [c, e.name, e.preview]),
    rejects: g.events.filter((e) => e.type === 'reject').length,
    previews: g.events.filter((e) => e.type === 'preview').length,
  };
});
console.log('end', JSON.stringify(end));
console.log('errors', errors.length ? errors : 'none');
await page.screenshot({ path: '/tmp/ui-end.png', fullPage: true });
await browser.close();
