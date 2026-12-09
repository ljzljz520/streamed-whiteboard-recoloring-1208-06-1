// Incremental, byte-at-a-time record reader.
//
// Fed arbitrary slices of one recording, it assumes nothing about UTF-8,
// JSON or record boundaries: every byte split must yield the same ordered
// completion events, including splits inside a Chinese character or a `\"`
// escape.
//
// Buffer layout while a record is open: [0, len) holds the unfinished record,
// `cursor` is the scan position. When the LF at index `p` closes a record the
// record is emitted, the tail [p+1, len) is shifted to the front, and scanning
// resumes at 0 with fresh record state. JSON payloads are decoded only on
// completion; `partialPayload()` exposes their in-progress raw bytes.

const QUOTE = 0x22;
const BRACE_OPEN = 0x7b;
const BRACE_CLOSE = 0x7d;
const ESC = 0x5c;
const LF = 0x0a;
const US = 0x1f;
const SP = 0x20;

const PHASE_HEAD = 0;
const PHASE_PAYLOAD = 1;

const utf8 = new TextDecoder('utf-8', { fatal: false });

export class RecordReader {
  constructor(onRecord) {
    this.buf = new Uint8Array(2048);
    this.len = 0;
    this.cursor = 0;
    this.records = 0;
    this.malformed = 0;
    this.onRecord = onRecord ?? null;
    this._resetRecord();
  }

  reset() {
    this.len = 0;
    this.records = 0;
    this.malformed = 0;
    this._resetRecord();
  }

  _resetRecord() {
    this.phase = PHASE_HEAD;
    this.headEnd = -1;
    this.payloadStart = -1;
    this.payloadStarted = false;
    this.payloadDone = false;
    this.depth = 0;
    this.inString = false;
    this.escaped = false;
    this.cursor = 0;
  }

  _grow(extra) {
    if (this.len + extra <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < this.len + extra) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  push(bytes) {
    if (bytes.length === 0) return 0;
    this._grow(bytes.length);
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
    let progressed = true;
    while (progressed && this.cursor < this.len) {
      progressed = this.phase === PHASE_HEAD ? this._scanHead() : this._scanPayload();
    }
    return bytes.length;
  }

  /** Returns false when the buffer is exhausted for this chunk. */
  _scanHead() {
    const buf = this.buf;
    const len = this.len;
    let i = this.cursor;
    while (i < len) {
      const b = buf[i];
      if (b === US) {
        this.headEnd = i;
        this.payloadStart = i + 1;
        this.phase = PHASE_PAYLOAD;
        this.cursor = i + 1;
        return true;
      }
      if (b === LF) {
        this.headEnd = i;
        this._commit(i, null, false);
        return true;
      }
      i += 1;
    }
    this.cursor = i;
    return false;
  }

  _scanPayload() {
    const buf = this.buf;
    const len = this.len;
    let i = this.cursor;

    if (this.payloadDone) {
      while (i < len && buf[i] === SP) i += 1;
      if (i >= len) { this.cursor = i; return false; }
      if (buf[i] === LF) {
        this._commit(i, this._decodePayload(this._closedAt), false);
        return true;
      }
      this.malformed += 1;
      while (i < len && buf[i] !== LF) i += 1;
      if (i >= len) { this.cursor = i; return false; }
      this._commit(i, null, true);
      return true;
    }

    if (!this.payloadStarted) {
      while (i < len && buf[i] === SP) i += 1;
      if (i >= len) { this.cursor = i; return false; }
      const b = buf[i];
      if (b === LF) { this._commit(i, null, false); return true; }
      if (b !== BRACE_OPEN) {
        while (i < len && buf[i] !== LF) i += 1;
        if (i >= len) { this.cursor = i; return false; }
        this.malformed += 1;
        this._commit(i, null, true);
        return true;
      }
      this.payloadStarted = true;
      this.depth = 1;
      this.inString = false;
      this.escaped = false;
      i += 1;
    }

    while (i < len) {
      const b = buf[i];
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (b === ESC) this.escaped = true;
        else if (b === QUOTE) this.inString = false;
      } else if (b === QUOTE) {
        this.inString = true;
      } else if (b === BRACE_OPEN) {
        this.depth += 1;
      } else if (b === BRACE_CLOSE) {
        this.depth -= 1;
        if (this.depth === 0) {
          this.payloadDone = true;
          this._closedAt = i;
          i += 1;
          while (i < len && buf[i] === SP) i += 1;
          if (i >= len) { this.cursor = i; return false; }
          if (buf[i] === LF) {
            this._commit(i, this._decodePayload(this._closedAt), false);
            return true;
          }
          this.malformed += 1;
          while (i < len && buf[i] !== LF) i += 1;
          if (i >= len) { this.cursor = i; return false; }
          this._commit(i, null, true);
          return true;
        }
      }
      i += 1;
    }
    this.cursor = i;
    return false;
  }

  _decodePayload(closeAt) {
    let end = closeAt + 1;
    try {
      return JSON.parse(utf8.decode(this.buf.subarray(this.payloadStart, end)));
    } catch {
      this.malformed += 1;
      return null;
    }
  }

  _commit(lfAt, payload, malformed) {
    const head = utf8.decode(this.buf.subarray(0, this.headEnd));
    this.records += 1;
    if (this.onRecord) this.onRecord({ head, payload, malformed });
    const tail = this.len - (lfAt + 1);
    if (tail > 0) this.buf.copyWithin(0, lfAt + 1, this.len);
    this.len = tail;
    this._resetRecord();
  }

  /** Raw bytes of the currently open payload, for tentative preview. */
  partialPayload() {
    if (this.phase !== PHASE_PAYLOAD || !this.payloadStarted) return null;
    let end = this._closedAt !== undefined && this.payloadDone ? this._closedAt + 1 : this.len;
    while (end > this.payloadStart && this.buf[end - 1] === SP) end -= 1;
    if (end <= this.payloadStart) return null;
    return this.buf.subarray(this.payloadStart, end);
  }

  partialHead() {
    if (this.headEnd < 0) return null;
    return utf8.decode(this.buf.subarray(0, this.headEnd));
  }

  /**
   * Best-effort `name` value of the open record's payload, without waiting for
   * the closing brace. Only the bytes after `"name":` (up to the next unescaped
   * quote) are scanned; an incomplete string yields its longest decodable
   * prefix. Returns null when no name field is present yet.
   */
  partialName() {
    if (this.phase !== PHASE_PAYLOAD || !this.payloadStarted) return null;
    const end = this.payloadDone && this._closedAt !== undefined ? this._closedAt + 1 : this.len;
    const key = NAMED_KEY_BYTES;
    let i = this.payloadStart;
    while (i + key.length <= end) {
      let match = true;
      for (let k = 0; k < key.length; k += 1) {
        if (this.buf[i + k] !== key[k]) { match = false; break; }
      }
      if (match) break;
      i += 1;
    }
    if (i + key.length > end) return null;
    i += key.length;
    while (i < end && this.buf[i] === SP) i += 1;
    if (i >= end || this.buf[i] !== QUOTE) return null;
    i += 1;
    let value = '';
    let pending = [];
    for (; i < end; i += 1) {
      const b = this.buf[i];
      if (b === QUOTE) return value;
      if (b === ESC) {
        if (i + 1 >= end) break;
        const next = this.buf[i + 1];
        if (next === QUOTE || next === ESC || next === 0x2f) { value += String.fromCharCode(next); i += 1; continue; }
        if (next === 0x75) {
          const hex = utf8.decode(this.buf.subarray(i + 2, Math.min(end, i + 6)));
          if (hex.length === 4) { value += String.fromCharCode(parseInt(hex, 16)); i += 5; continue; }
          break;
        }
        break;
      }
      pending.push(b);
      // Decode as soon as the pending byte run is valid UTF-8 (incomplete tails
      // throw with a fatal decoder; we keep accumulating until they close).
      try {
        value += utf8fatal.decode(new Uint8Array(pending));
        pending = [];
      } catch { /* incomplete code point, keep buffering */ }
    }
    if (pending.length) {
      // Only flush a cleanly decodable run; a split code point stays buffered
      // until its remaining bytes arrive in the next chunk.
      try { value += utf8fatal.decode(new Uint8Array(pending)); } catch { /* incomplete tail */ }
    }
    return value;
  }
}

const NAMED_KEY_BYTES = new Uint8Array([0x22, 0x6e, 0x61, 0x6d, 0x65, 0x22, 0x3a]);
const utf8fatal = new TextDecoder('utf-8', { fatal: true });

