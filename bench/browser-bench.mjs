// Benchmark: 32 concurrent replays inside one browser process pinned to two
// cores, aggregate ingest ~3 MiB/s, measuring per-confirm "bytes fully
// received -> committed canvas visible" latency and reporting P95.
//
// Run:  taskset -c 0,1 node bench/browser-bench.mjs
// Env:  STREAMS=32 MBPS=3 DURATION=15 PORT=4317

import { chromium } from 'playwright';
import { launchEnv } from '../test/harness.mjs';
import { readFileSync } from 'node:fs';
import { compileRecording } from '../src/recording.js';

const env = launchEnv();
const STREAMS = Number(process.env.STREAMS ?? 32);
const MBPS = Number(process.env.MBPS ?? 3);
const DURATION = Number(process.env.DURATION ?? 15);
const PORT = Number(process.env.PORT ?? 4317);

const scenario = JSON.parse(readFileSync(new URL('../recordings/palette-tour.scenario.json', import.meta.url)));
const compiled = compileRecording(scenario);
const recordBytes = Buffer.from(compiled.bytes);

const browser = await chromium.launch({ env, args: ['--disable-gpu'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
page.on('pageerror', (e) => console.log('PAGEERROR', e.message));
page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE', m.text()); });

await page.goto(`http://localhost:${PORT}/`, { waitUntil: 'domcontentloaded' });
await page.addScriptTag({ type: 'module', content: benchModule() });

const result = await page.evaluate(
  (args) => window.__bench.run(args),
  { recordBase64: recordBytes.toString('base64'), streams: STREAMS, mbps: MBPS, duration: DURATION },
);

console.log(JSON.stringify(result.summary, null, 2));
console.log('per-stream sample:', JSON.stringify(result.perStream.slice(0, 6)));
await browser.close();

function benchModule() {
  return `
import { RecordReader } from '/src/reader.js';
import { Session } from '/src/session.js';

window.__bench = {
  async run({ recordBase64, streams, mbps, duration }) {
    const bin = Uint8Array.from(atob(recordBase64), (c) => c.charCodeAt(0));
    const rateBytesPerSec = mbps * 1024 * 1024;
    const totalFeed = Math.floor(rateBytesPerSec * duration);
    const perStreamFeed = Math.ceil(totalFeed / streams);
    const chunkSize = 256;

    const host = document.createElement('div');
    host.style.cssText = 'display:grid;grid-template-columns:repeat(8,1fr);gap:6px;width:1600px;';
    document.body.appendChild(host);

    const lanes = [];
    for (let s = 0; s < streams; s += 1) {
      const zone = document.createElement('div');
      zone.style.cssText = 'display:grid;grid-template-columns:repeat(4,1fr);gap:2px;background:#0d1115;padding:2px;';
      const cells = [];
      for (let c = 0; c < 12; c += 1) {
        const d = document.createElement('div');
        d.style.cssText = 'aspect-ratio:1/1;background:#171c22;transition:none;';
        zone.appendChild(d);
        cells.push(d);
      }
      host.appendChild(zone);
      const lane = {
        id: s,
        cells,
        session: new Session(),
        reader: null,
        queue: new Uint8Array(0),
        sent: 0,
        pending: [],
        commits: 0,
      };
      lane.reader = new RecordReader((rec) => {
        const before = lane.session.canvas.length;
        lane.session.apply(rec);
        if (lane.session.canvas.length > before) {
          const receivedAt = performance.now();
          lane.commits += 1;
          lane.pending.push({ receivedAt, index: lane.session.canvas.length - 1, cells: lane.session.canvas.at(-1).cells });
        }
      });
      // Prime each lane with enough repetitions to reach its byte quota.
      const reps = Math.ceil(perStreamFeed / bin.length);
      const padded = new Uint8Array(reps * bin.length);
      for (let r = 0; r < reps; r += 1) padded.set(bin, r * bin.length);
      lane.queue = padded.subarray(0, perStreamFeed);
      lanes.push(lane);
    }

    const samples = [];
    let fed = 0;
    const startedAt = performance.now();
    const bytesPerFrame = rateBytesPerSec / 60;
    let carry = 0;

    await new Promise((resolve) => {
      const frame = () => {
        carry += bytesPerFrame;
        let budget = Math.floor(carry);
        carry -= budget;
        // Round-robin across lanes, one chunk at a time.
        let progressed = true;
        while (budget > 0 && progressed) {
          progressed = false;
          for (const lane of lanes) {
            if (budget <= 0) break;
            if (lane.sent >= lane.queue.length) continue;
            const take = Math.min(chunkSize, lane.queue.length - lane.sent, budget);
            lane.reader.push(lane.queue.subarray(lane.sent, lane.sent + take));
            lane.sent += take;
            fed += take;
            budget -= take;
            progressed = true;
          }
        }

        // Paint pending commits and timestamp once styles are applied.
        const painting = [];
        for (const lane of lanes) {
          while (lane.pending.length) painting.push([lane, lane.pending.shift()]);
        }
        for (const [lane, commit] of painting) {
          for (const item of commit.cells) {
            if (item.cell < 12) lane.cells[item.cell].style.background = item.hex;
          }
        }

        if (painting.length) {
          requestAnimationFrame(() => {
            for (const [lane, commit] of painting) {
              const node = lane.cells[commit.cells.find((c) => c.cell < 12)?.cell ?? 0];
              const bg = node ? getComputedStyle(node).backgroundColor : '';
              const paintedAt = performance.now();
              samples.push({ stream: lane.id, frame: commit.index, latency: paintedAt - commit.receivedAt, bg });
            }
          });
        }

        const elapsed = performance.now() - startedAt;
        if (fed >= totalFeed && lanes.every((l) => l.sent >= l.queue.length)) resolve();
        else if (elapsed > duration * 1000 + 500) resolve();
        else requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });

    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))));

    const latencies = samples.map((s) => s.latency).sort((a, b) => a - b);
    const pick = (p) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))] ?? 0;
    const visibleFailures = samples.filter((s) => !s.bg || s.bg === 'rgba(0, 0, 0, 0)').length;

    return {
      summary: {
        streams,
        mbps,
        durationSec: duration,
        bytesFed: fed,
        commitsObserved: samples.length,
        commitsExpected: lanes.reduce((n, l) => n + l.commits, 0),
        p50Ms: round(pick(0.5)),
        p95Ms: round(pick(0.95)),
        p99Ms: round(pick(0.99)),
        maxMs: round(latencies.at(-1) ?? 0),
        visibleFailures,
        framesPerStream: lanes.map((l) => l.session.canvas.length),
        finalSig: hashOf(lanes[0].session.canvas),
        framesAllEqual: lanes.every((l) => l.session.canvas.length === lanes[0].session.canvas.length),
        sigAllEqual: lanes.every((l) => hashOf(l.session.canvas) === hashOf(lanes[0].session.canvas)),
      },
      perStream: summarize(samples),
    };
  },
};

function hashOf(canvas) {
  const text = JSON.stringify(canvas.map((f) => f.cells.map((c) => [c.cell, c.name])));
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16);
}

function summarize(samples) {
  const groups = new Map();
  for (const s of samples) {
    if (!groups.has(s.stream)) groups.set(s.stream, []);
    groups.get(s.stream).push(s.latency);
  }
  return [...groups.entries()].map(([stream, list]) => {
    const sorted = [...list].sort((a, b) => a - b);
    const pick = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
    return { stream, n: sorted.length, p50: round(pick(0.5)), p95: round(pick(0.95)), max: round(sorted.at(-1)) };
  });
}

const round = (n) => Math.round(n * 10) / 10;
`;
}
