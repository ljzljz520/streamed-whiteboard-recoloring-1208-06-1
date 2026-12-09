import { chromium } from 'playwright';
import { launchEnv } from './harness.mjs';
const env = launchEnv();
const browser = await chromium.launch({ env });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto('http://localhost:4317/', { waitUntil: 'networkidle' });
await page.selectOption('#recording-select', 'palette-tour-bytes');
await page.waitForFunction(() => window.__inkframe.state.run?.plan?.units > 0);
// Step slowly and sample the live partial preview.
const seen = [];
for (let i = 0; i < 900; i += 1) {
  await page.click('#step');
  const snap = await page.evaluate(() => {
    const s = window.__inkframe.state;
    return { partial: s.partial, note: document.querySelector('#preview-note').textContent };
  });
  if (snap.partial) seen.push(snap.note);
}
console.log('partial frames observed:', seen.length);
console.log('sample notes:', seen.slice(0, 6));
await page.screenshot({ path: '/tmp/ui-live.png', fullPage: true });
console.log('errors', errors.length ? errors : 'none');
await browser.close();
