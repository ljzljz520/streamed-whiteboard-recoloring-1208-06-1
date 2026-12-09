// Wire format.
//
// One recording is a sequence of LF-terminated records. A record is
//     head US payload
// with US = 0x1F and payload a JSON object. With byte-by-byte delivery a record
// spends most of its life half-written; the reader must still recover exactly
// one completion per record.
//
// Heads:
//     c.seq          config   { cells, palette, recording, seed }
//     p.frame.seq.cell propose { name }  -> tentative color for that cell
//     x.frame.seq     withdraw {}        -> drop tentative colors of that frame
//     k.frame.seq     confirm  { cells } -> append a canvas state
//     q.seq           summary  { ... }   -> end-of-stream bookkeeping
//
// `frame` counts proposals; `seq` is a mod-100 transport counter for loss and
// reorder detection; `cell` indexes the board. Proposals are idempotent per
// transport seq; the tentative board is a fold over proposals, so any delivery
// split produces the same final tentative state.

export const LF = 0x0a;
export const US = 0x1f;

const HEAD_RE = /^(?:([cq])\.(\d{2})|([pxk])\.(\d+)\.(\d{2})(?:\.(\d+))?)$/;

export function seqMod(n) {
  return String(((n % 100) + 100) % 100).padStart(2, '0');
}

export function headFor(kind, { frame, seq, cell } = {}) {
  const s = seqMod(seq);
  switch (kind) {
    case 'c':
    case 'q':
      return `${kind}.${s}`;
    case 'p':
      return `p.${frame}.${s}.${cell}`;
    case 'x':
      return `x.${frame}.${s}`;
    case 'k':
      return `k.${frame}.${s}`;
    default:
      throw new Error(`unknown record kind ${kind}`);
  }
}

export function parseHead(head) {
  const m = HEAD_RE.exec(head ?? '');
  if (!m) return null;
  if (m[1]) return { kind: m[1], seq: Number(m[2]) };
  return {
    kind: m[3],
    frame: Number(m[4]),
    seq: Number(m[5]),
    cell: m[6] === undefined ? null : Number(m[6]),
  };
}

export function recordLine(kind, parts, payload) {
  return `${headFor(kind, parts)}${String.fromCharCode(US)}${JSON.stringify(payload ?? {})}\n`;
}
