import { chromium } from 'playwright';
import { launchEnv } from './harness.mjs';
const env = launchEnv();
const browser = await chromium.launch({ env });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
await page.goto('http://localhost:4317/', { waitUntil: 'networkidle' });

const canonical = async () => page.evaluate(() => {
  const g = window.__inkframe.get();
  return {
    records: g.records,
    frames: g.canvas.length,
    final: g.canvas.at(-1).cells.map((c) => [c.cell, c.name]),
    rejects: g.events.filter((e) => e.type === 'reject').length,
    previews: g.events.filter((e) => e.type === 'preview').map((e) => [e.cell, e.name]),
  };
});

const results = {};
for (const id of ['palette-tour', 'palette-tour-bytes', 'palette-tour-split']) {
  await page.selectOption('#recording-select', id);
  // resetRun is async; wait for transport label to reflect the mode
  await page.waitForFunction(() => window.__inkframe.state.run && window.__inkframe.state.run.plan.units > 0);
  await page.click('#play');
  const t0 = Date.now();
  await page.waitForFunction(() => !window.__inkframe.state.playing && window.__inkframe.state.run.cursor >= window.__inkframe.state.run.plan.units, null, { timeout: 30000 });
  const elapsed = Date.now() - t0;
  results[id] = { ...(await canonical()), elapsed };
}
console.log(JSON.stringify(results, null, 2));
const base = JSON.stringify({ ...results['palette-tour'], elapsed: 0 });
const bytesMode = JSON.stringify({ ...results['palette-tour-bytes'], elapsed: 0 });
const splitMode = JSON.stringify({ ...results['palette-tour-split'], elapsed: 0 });
console.log('bytewise identical:', base === bytesMode);
console.log('split identical:', base === splitMode);
console.log('errors', errors.length ? errors : 'none');
await page.screenshot({ path: '/tmp/ui-bytes.png', fullPage: true });
await browser.close();
