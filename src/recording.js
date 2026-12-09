// Recording compiler and delivery enumerator.
//
// `compileRecording(scenario)` -> { bytes, records, scenario }
// `deliveries(bytes)` -> { whole, bytewise, splits }
//
// A proposal whose name is a strict prefix of exactly one palette entry is a
// preview ("missing last character"). It must appear on the tentative layer
// but may never survive into a committed canvas state.

import { recordLine } from './wire.js';
import { PALETTE, resolveName } from './palette.js';

export function compileRecording(scenario) {
  const lines = [];
  const records = [];
  let seq = 0;

  const push = (kind, parts, payload, meta) => {
    seq += 1;
    const text = recordLine(kind, { ...parts, seq }, payload);
    const bytes = new TextEncoder().encode(text);
    lines.push(bytes);
    records.push({ kind, text, bytes, ...meta });
  };

  push('c', {}, {
    cells: scenario.cells,
    palette: PALETTE.map(({ id, name, hex }) => ({ id, name, hex })),
    recording: scenario.id,
    seed: scenario.seed ?? 0,
  }, { meta: 'config' });

  for (const step of scenario.steps) {
    if (step.kind === 'propose') {
      const resolved = resolveName(step.name);
      const partial = resolved.status === 'prefix';
      push('p', { frame: step.frame, cell: step.cell }, { name: step.name }, {
        frame: step.frame, cell: step.cell, name: step.name, partial,
      });
    } else if (step.kind === 'withdraw') {
      push('x', { frame: step.frame }, {}, { frame: step.frame });
    } else if (step.kind === 'confirm') {
      push('k', { frame: step.frame }, { cells: step.cells }, { frame: step.frame, cells: step.cells });
    } else if (step.kind === 'submit') {
      push('s', { author: step.author, plate: step.plate, edition: step.edition }, {
        rid: step.rid ?? `${step.author}-s-${step.plate}-${step.edition}`,
        name: step.name,
        hex: step.hex,
      }, {
        kind: 'submit', author: step.author, plate: step.plate, edition: step.edition,
        name: step.name, hex: step.hex,
      });
    } else if (step.kind === 'print-withdraw') {
      push('w', { author: step.author, plate: step.plate, edition: step.edition }, {
        rid: step.rid ?? `${step.author}-w-${step.plate}-${step.edition}`,
      }, {
        kind: 'print-withdraw', author: step.author, plate: step.plate, edition: step.edition,
      });
    } else if (step.kind === 'message') {
      push('m', { author: step.author }, {
        rid: step.rid ?? `${step.author}-m-${seq}`,
        text: step.text ?? '',
      }, { kind: 'message', author: step.author, text: step.text ?? '' });
    } else {
      throw new Error(`unknown step kind: ${step.kind}`);
    }
  }

  push('q', {}, {
    frames: scenario.steps.length,
    commits: scenario.steps.filter((s) => s.kind === 'confirm').length,
    paletteSize: PALETTE.length,
  }, { meta: 'summary' });

  return { bytes: concat(lines), records, scenario };
}

function concat(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** Enumerate the delivery shapes required by the spec. */
export function deliveries(bytes) {
  const whole = [bytes];
  const bytewise = Array.from({ length: bytes.length }, (_, i) => bytes.subarray(i, i + 1));
  const splits = [];
  for (let at = 1; at < bytes.length; at += 1) {
    splits.push([bytes.subarray(0, at), bytes.subarray(at)]);
  }
  return { whole, bytewise, splits };
}
