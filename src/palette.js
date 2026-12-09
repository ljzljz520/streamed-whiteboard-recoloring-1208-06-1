// Golden colour-palette. Shared by recordings, tests, the UI and the bench.
//
// 朱砂"红" carries literal double quotes on purpose: a recording that
// transports it forces escaped-quote handling. 石青 / 石绿 share the prefix
// 石, so "石" is ambiguous and must never resolve.

export const PALETTE = Object.freeze([
  { id: 0, name: '珊瑚红', hex: '#e05a4f', ink: '#ffffff' },
  { id: 1, name: '琥珀金', hex: '#d9a441', ink: '#231c0d' },
  { id: 2, name: '松石绿', hex: '#2e9e8f', ink: '#ffffff' },
  { id: 3, name: '黛蓝', hex: '#33577f', ink: '#ffffff' },
  { id: 4, name: '月白', hex: '#eef1f2', ink: '#1d2a33' },
  { id: 5, name: '胭脂', hex: '#b93657', ink: '#ffffff' },
  { id: 6, name: '竹青', hex: '#7c9a68', ink: '#1b2415' },
  { id: 7, name: '藤紫', hex: '#7b63a3', ink: '#ffffff' },
  { id: 8, name: '墨玉黑', hex: '#232a30', ink: '#f3f5f6' },
  { id: 9, name: '琉璃黄', hex: '#e8c15a', ink: '#2a210b' },
  { id: 10, name: '朱砂"红"', hex: '#c93a3f', ink: '#ffffff' },
  { id: 11, name: '霜灰', hex: '#a7b0b8', ink: '#1c252b' },
  { id: 12, name: '石青', hex: '#4f7fa8', ink: '#ffffff' },
  { id: 13, name: '石绿', hex: '#6f9a7c', ink: '#1b2415' },
  { id: 14, name: '湖蓝', hex: '#3d7ea6', ink: '#ffffff' },
]);

export const COLS = 4;
export const ROWS = 3;
export const CELL_COUNT = COLS * ROWS;

const exactMap = new Map();
const prefixMap = new Map();

for (const entry of PALETTE) {
  exactMap.set(entry.name, entry);
  const chars = Array.from(entry.name);
  for (let k = 1; k < chars.length; k += 1) {
    const prefix = chars.slice(0, k).join('');
    const bucket = prefixMap.get(prefix);
    if (bucket) bucket.push(entry);
    else prefixMap.set(prefix, [entry]);
  }
}

/**
 * Resolve an (possibly partial) colour name.
 *   exact     – a palette entry, safe to commit
 *   prefix    – strict prefix of exactly one entry; previewable, not committable
 *   ambiguous – prefix shared by several entries; unresolved
 *   unknown   – nothing matches
 */
export function resolveName(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return { status: 'unknown', entry: null };
  }
  const exact = exactMap.get(text);
  if (exact) return { status: 'exact', entry: exact };
  const bucket = prefixMap.get(text);
  if (bucket) {
    return bucket.length === 1
      ? { status: 'prefix', entry: bucket[0] }
      : { status: 'ambiguous', entry: null };
  }
  return { status: 'unknown', entry: null };
}

export function entryByName(name) {
  return exactMap.get(name) ?? null;
}

export function entryById(id) {
  return PALETTE.find((entry) => entry.id === id) ?? null;
}
