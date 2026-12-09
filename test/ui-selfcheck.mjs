import { chromium } from 'playwright';
import { launchEnv } from './harness.mjs';
const env = launchEnv();
const browser = await chromium.launch({ env });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto('http://localhost:4317/', { waitUntil: 'networkidle' });
for (const id of ['palette-tour', 'partial-guard']) {
  await page.selectOption('#recording-select', id);
  await page.waitForTimeout(150);
  await page.click('#selfcheck');
  await page.waitForFunction(() => document.querySelector('#selfcheck-result').textContent.includes('一致') || document.querySelector('#selfcheck-result').textContent.includes('不一致'), null, { timeout: 30000 });
  const text = await page.textContent('#selfcheck-result');
  console.log(id, '->', text);
}
console.log('errors', errors.length ? errors : 'none');
await page.selectOption('#recording-select', 'palette-tour');
await page.waitForTimeout(150);
await page.click('#selfcheck');
await page.waitForFunction(() => document.querySelector('#selfcheck-result').textContent.includes('一致'), null, { timeout: 30000 });
await page.screenshot({ path: '/tmp/ui-selfcheck.png', fullPage: true });
await browser.close();
