import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { compileRecording } from './src/recording.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 4317);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.recl': 'application/octet-stream',
};

const RECORDINGS = [
  { id: 'palette-tour', title: '色名巡游', delivery: 'whole', scenario: 'palette-tour' },
  { id: 'palette-tour-bytes', title: '色名巡游 · 逐字节', delivery: 'bytewise', scenario: 'palette-tour' },
  { id: 'palette-tour-split', title: '色名巡游 · 单断点', delivery: 'split', scenario: 'palette-tour' },
  { id: 'partial-guard', title: '缺末字守卫', delivery: 'whole', scenario: 'partial-guard' },
  { id: 'partial-guard-bytes', title: '缺末字守卫 · 逐字节', delivery: 'bytewise', scenario: 'partial-guard' },
  { id: 'partial-guard-split', title: '缺末字守卫 · 单断点', delivery: 'split', scenario: 'partial-guard' },
  { id: 'print-two-authors', title: '双作者湖蓝样票', delivery: 'whole', scenario: 'print-two-authors' },
  { id: 'print-two-authors-bytes', title: '双作者湖蓝样票 · 逐字节', delivery: 'bytewise', scenario: 'print-two-authors' },
  { id: 'print-two-authors-split', title: '双作者湖蓝样票 · 单断点', delivery: 'split', scenario: 'print-two-authors' },
];

const compiledCache = new Map();

async function compiled(scenario) {
  if (compiledCache.has(scenario)) return compiledCache.get(scenario);
  const raw = await readFile(join(ROOT, 'recordings', `${scenario}.scenario.json`), 'utf8');
  const result = compileRecording(JSON.parse(raw));
  compiledCache.set(scenario, result);
  return result;
}

function sendJson(res, value, status = 200) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function listRecordings() {
  const out = [];
  for (const rec of RECORDINGS) {
    const { records, scenario } = await compiled(rec.scenario);
    out.push({
      ...rec,
      scenario: undefined,
      records: records.length,
      paperStock: scenario.paperStock ?? null,
      authors: Array.isArray(scenario.authors) ? scenario.authors : null,
    });
  }
  return out;
}

async function sendRecording(res, id) {
  const rec = RECORDINGS.find((item) => item.id === id);
  if (!rec) return sendJson(res, { error: 'unknown recording' }, 404);
  const { bytes, records } = await compiled(rec.scenario);
  const body = Buffer.from(bytes);
  res.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-length': body.length,
    'cache-control': 'no-store',
    'x-record-count': String(records.length),
    'x-delivery': rec.delivery,
  });
  res.end(body);
}

async function sendStatic(res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  if (rel.includes('..')) return sendJson(res, { error: 'bad path' }, 400);
  let body;
  try {
    body = await readFile(join(ROOT, rel));
  } catch {
    return sendJson(res, { error: 'not found' }, 404);
  }
  const ext = rel.slice(rel.lastIndexOf('.'));
  res.writeHead(200, {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'content-length': body.length,
    'cache-control': 'no-cache',
  });
  res.end(body);
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/recordings') return sendJson(res, await listRecordings());
    if (url.pathname.startsWith('/api/recording/')) {
      return await sendRecording(res, decodeURIComponent(url.pathname.slice('/api/recording/'.length)));
    }
    return await sendStatic(res, url.pathname);
  } catch (error) {
    console.error(error);
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('internal error\n');
  }
});

server.listen(PORT, () => console.log(`inkframe whiteboard on http://localhost:${PORT}`));

export { server, PORT };
