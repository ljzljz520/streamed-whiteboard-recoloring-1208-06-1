import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RecordReader } from '../src/reader.js';
import { Session } from '../src/session.js';
import { compileRecording, deliveries } from '../src/recording.js';

const load = (name) => compileRecording(
  JSON.parse(readFileSync(new URL(`../recordings/${name}.scenario.json`, import.meta.url))),
);

const tour = load('palette-tour');
const guard = load('partial-guard');

function run(compiled, chunks) {
  const session = new Session();
  const reader = new RecordReader((rec) => session.apply(rec));
  for (const chunk of chunks) reader.push(chunk);
  return { session, records: reader.records, malformed: reader.malformed };
}

function canon(view) {
  return {
    records: view.records,
    malformed: view.malformed,
    canvas: view.session.canvas,
    events: view.session.events,
    rejects: view.session.rejects,
  };
}

for (const [name, compiled] of [['palette-tour', tour], ['partial-guard', guard]]) {
  test(`${name}: identical under whole / bytewise / every single split`, () => {
    const base = canon(run(compiled, [compiled.bytes]));
    assert.equal(base.records, compiled.records.length);

    const byte = canon(run(compiled, deliveries(compiled.bytes).bytewise));
    assert.deepEqual(byte, base);

    const splits = deliveries(compiled.bytes).splits;
    assert.equal(splits.length, compiled.bytes.length - 1);
    for (const chunks of splits) {
      assert.deepEqual(canon(run(compiled, chunks)), base);
    }
  });
}

test('partial-guard rejects every incomplete or ambiguous commit', () => {
  const view = run(guard, [guard.bytes]);
  const rejected = view.session.events.filter((e) => e.type === 'reject').map((e) => e.name);
  assert.ok(rejected.includes('珊'));
  assert.ok(rejected.includes('珊瑚'));
  assert.ok(rejected.includes('石'));
  assert.ok(rejected.includes('朱砂'));
  assert.ok(view.session.rejects >= 4);

  const committed = view.session.canvas.flatMap((f) => f.cells.map((c) => c.name));
  for (const bad of ['珊', '珊瑚', '石', '朱砂']) {
    assert.ok(!committed.includes(bad), `${bad} must never be committed`);
  }
  // The full names that shared the same confirmation did commit.
  assert.ok(committed.includes('珊瑚红'));
  assert.ok(committed.includes('石青'));
  assert.ok(committed.includes('石绿'));
  assert.ok(committed.includes('朱砂"红"'));
});

test('a preview never mutates the committed canvas', () => {
  // Feed the recording only up to just after the first preview proposal, then
  // assert canvases so far are untouched by it.
  const prefix = guard.records
    .slice(0, guard.records.findIndex((r) => r.name === '珊') + 1)
    .reduce((n, r) => n + r.bytes.length, 0);
  const view = run(guard, [guard.bytes.subarray(0, prefix)]);
  assert.equal(view.session.canvas.length, 0);
  const tent = [...view.session.tentative.values()];
  assert.equal(tent.length, 1);
  assert.equal(tent[0].preview, true);
  assert.equal(tent[0].name, '珊');
});

test('partial-guard final canvas is deterministic and quote-safe', () => {
  const view = run(guard, [guard.bytes]);
  const last = view.session.canvas.at(-1);
  assert.deepEqual(
    last.cells.map((c) => [c.cell, c.name]),
    [[0, '珊瑚红'], [1, '珊瑚红'], [2, '珊瑚红'], [3, '石青'], [4, '石青'], [5, '石绿'], [6, '朱砂"红"']],
  );
});
