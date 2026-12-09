import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RecordReader } from '../src/reader.js';
import { Session } from '../src/session.js';
import { compileRecording, deliveries } from '../src/recording.js';
import { parseHead, headFor, seqMod } from '../src/wire.js';
import { resolveName } from '../src/palette.js';

const scenario = JSON.parse(readFileSync(new URL('../recordings/palette-tour.scenario.json', import.meta.url)));
const compiled = compileRecording(scenario);

/** Drive one reader+session over a chunk list; return its observable state. */
function run(chunks) {
  const session = new Session();
  const reader = new RecordReader((rec) => session.apply(rec));
  for (const chunk of chunks) reader.push(chunk);
  return {
    session,
    records: reader.records,
    malformed: reader.malformed,
    seqs: session.events.filter((e) => e.frame !== undefined).map((e) => e.frame),
    canvas: session.canvas,
    events: session.events,
  };
}

function canonical(view) {
  return {
    records: view.records,
    malformed: view.malformed,
    canvas: view.canvas,
    events: view.events.map((e) => JSON.stringify(e)),
  };
}

test('whole, bytewise and every single split deliver identical state', () => {
  const base = run([compiled.bytes]);
  const bytewise = run(deliveries(compiled.bytes).bytewise);
  assert.equal(bytewise.records, compiled.records.length);
  assert.equal(bytewise.malformed, 0);

  const baseCanon = canonical(base);
  const byteCanon = canonical(bytewise);
  assert.deepEqual(byteCanon.records, baseCanon.records);
  assert.deepEqual(byteCanon.canvas, baseCanon.canvas);
  assert.deepEqual(byteCanon.events, baseCanon.events);

  const splits = deliveries(compiled.bytes).splits;
  let checked = 0;
  for (const chunks of splits) {
    const view = run(chunks);
    assert.equal(view.records, base.records, 'record count under split');
    assert.deepEqual(canonical(view).canvas, baseCanon.canvas, 'canvas under split');
    assert.deepEqual(canonical(view).events, baseCanon.events, 'events under split');
    checked += 1;
  }
  assert.equal(checked, compiled.bytes.length - 1);
});

test('every partial name never survives a commit', () => {
  const view = run([compiled.bytes]);
  const committedNames = new Set();
  for (const state of view.session.canvas) {
    for (const cell of state.cells) committedNames.add(cell.name);
  }
  for (const record of compiled.records) {
    if (record.kind !== 'p' || !record.partial) continue;
    assert.ok(!committedNames.has(record.name), `partial ${record.name} was committed`);
  }
  // The preview must have reached the tentative layer at least once.
  const previews = view.session.events.filter((e) => e.type === 'preview');
  assert.ok(previews.length >= 1);
});

test('escaped quotes in a colour name round-trip', () => {
  const quoted = compiled.records.find((r) => r.name === '朱砂"红"');
  assert.ok(quoted, 'recording carries a name with literal quotes');
  assert.match(quoted.text, /\\"/, 'recording exercises escaped quotes on the wire');
  const view = run([compiled.bytes]);
  const all = view.session.canvas.flatMap((s) => s.cells.map((c) => c.name));
  assert.ok(all.includes('朱砂"红"'));
});

test('final committed canvas matches the scenario exactly', () => {
  const view = run([compiled.bytes]);
  const last = view.session.canvas.at(-1);
  const expected = scenario.steps.filter((s) => s.kind === 'confirm').at(-1).cells;
  assert.deepEqual(last.cells.map((c) => c.name), expected);
});

test('head helpers are symmetric', () => {
  for (const kind of ['c', 'q']) {
    const h = headFor(kind, { seq: 7 });
    assert.deepEqual(parseHead(h), { kind, seq: 7 });
  }
  const p = headFor('p', { frame: 12, seq: 34, cell: 5 });
  assert.deepEqual(parseHead(p), { kind: 'p', frame: 12, seq: 34, cell: 5 });
  const x = headFor('x', { frame: 12, seq: 34 });
  assert.deepEqual(parseHead(x), { kind: 'x', frame: 12, seq: 34, cell: null });
  assert.equal(seqMod(99), '99');
  assert.equal(seqMod(100), '00');
  assert.equal(seqMod(-1), '99');
});

test('ambiguous prefixes do not resolve', () => {
  assert.equal(resolveName('石').status, 'ambiguous');
  assert.equal(resolveName('石').entry, null);
  assert.equal(resolveName('黛').status, 'prefix');
  assert.equal(resolveName('黛').entry.name, '黛蓝');
  assert.equal(resolveName('朱砂').status, 'prefix');
  assert.equal(resolveName('朱砂"红"').status, 'exact');
  assert.equal(resolveName('珊瑚').status, 'prefix');
  assert.equal(resolveName('').status, 'unknown');
});
