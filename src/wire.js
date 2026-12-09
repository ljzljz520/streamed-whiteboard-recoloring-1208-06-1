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
// Print sample tickets (印刷样票) carry author-scoped heads so two authors may
// use the same colour name or plate number without colliding:
//     s.author.plate.edition.seq  submit a sample ticket  { rid, name, hex }
//     w.author.plate.edition.seq  withdraw that edition  { rid }
//     m.author.seq                free-text message       { text }
// The `m` records are conversation chatter: a colour name inside `text` is
// never a declaration and must never produce a ticket.
//
// `frame` counts proposals; `seq` is a mod-100 transport counter for loss and
// reorder detection; `cell`/`plate` indexes the board (0-11 on the whiteboard).
// `edition` is the per (author, plate) print version. Proposals are idempotent
// per transport seq; the tentative board is a fold over proposals, so any
// delivery split produces the same final tentative state.

export const LF = 0x0a;
export const US = 0x1f;

const HEAD_RE = /^(?:([cq])\.(\d{2})|([pxk])\.(\d+)\.(\d{2})(?:\.(\d+))?)$/;
const PRINT_HEAD_RE = /^([sw])\.([A-Za-z][A-Za-z0-9_-]{0,7})\.(\d+)\.(\d+)\.(\d{2})$/;
const MESSAGE_HEAD_RE = /^m\.([A-Za-z][A-Za-z0-9_-]{0,7})\.(\d{2})$/;

export const AUTHOR_RE = /^[A-Za-z][A-Za-z0-9_-]{0,7}$/;

export function seqMod(n) {
  return String(((n % 100) + 100) % 100).padStart(2, '0');
}

export function headFor(kind, { frame, seq, cell, author, plate, edition } = {}) {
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
    case 's':
    case 'w':
      return `${kind}.${author}.${plate}.${edition}.${s}`;
    case 'm':
      return `m.${author}.${s}`;
    default:
      throw new Error(`unknown record kind ${kind}`);
  }
}

export function parseHead(head) {
  const text = head ?? '';
  const print = PRINT_HEAD_RE.exec(text);
  if (print) {
    return {
      kind: print[1],
      author: print[2],
      plate: Number(print[3]),
      edition: Number(print[4]),
      seq: Number(print[5]),
    };
  }
  const message = MESSAGE_HEAD_RE.exec(text);
  if (message) return { kind: 'm', author: message[1], seq: Number(message[2]) };
  const m = HEAD_RE.exec(text);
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
