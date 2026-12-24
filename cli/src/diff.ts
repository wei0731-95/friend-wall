import { createHash } from 'node:crypto';
import { diffArrays } from 'diff';
import type { Unit } from '../../web/lib/units.ts';
import { outline, type Outline } from './parse.ts';

export const tidy = (s: string) => s.replace(/\r\n?/g, '\n');
const normal = (s: string) => tidy(s).split('\n').map((l) => l.trimEnd()).join('\n').trim();
const hash = (s: string) => createHash('sha256').update(normal(s)).digest('hex').slice(0, 32);
const GONE = 'deleted';

/** 太大或不是文字的檔案，只能整個檔案一起登記。 */
const opaque = (s: string | null) => s !== null && (s.length > 1_000_000 || s.includes('\0'));

/** 太短的區段（例如只有一個括號）到處都是，不能拿來判斷有沒有併回主線。 */
const chunkHash = (lines: string[]) => (lines.join('').replace(/\s/g, '').length >= 12 ? hash(lines.join('\n')) : null);

/**
 * 比較修改前後，列出動到哪些函式、變數或行。
 * L 的行號以 before 為準。
 */
export async function changedUnits(file: string, before: string | null, after: string | null): Promise<Unit[]> {
  if (before !== null) before = tidy(before);
  if (after !== null) after = tidy(after);
  if (before === after) return [];
  if (before === null || after === null || opaque(before) || opaque(after)) {
    return [{ file, unit: '*', hash: after === null ? GONE : hash(after) }];
  }
  const [a, b] = [await outline(file, before), await outline(file, after)];
  const units: Unit[] = [];
  for (const unit of new Set([...a.symbols.keys(), ...b.symbols.keys()])) {
    const [x, y] = [a.symbols.get(unit), b.symbols.get(unit)];
    if (x === undefined || y === undefined || normal(x) !== normal(y)) units.push({ file, unit, hash: y === undefined ? GONE : hash(y) });
  }
  return [...units, ...changedLines(file, a, b)];
}

function changedLines(file: string, a: Outline, b: Outline): Unit[] {
  const units: Unit[] = [];
  let [i, j] = [0, 0];
  let hunk: { from: number; removed: number; added: string[] } | null = null;
  const flush = () => {
    if (!hunk) return;
    const { from, removed, added } = hunk;
    const old = a.rest.slice(from, from + removed);
    hunk = null;
    if (![...old.map((l) => l.text), ...added].some((t) => t.trim())) return;
    // 純新增沒有舊的行，用插入點前一行的位置代表。
    const start = old[0]?.line ?? a.rest[from - 1]?.line ?? 1;
    units.push({ file, unit: 'L', start, end: old.at(-1)?.line ?? start, lines: added.length, hash: chunkHash(added) });
  };
  for (const part of diffArrays(a.rest.map((l) => l.text.trimEnd()), b.rest.map((l) => l.text.trimEnd()))) {
    if (!part.added && !part.removed) {
      flush();
      i += part.value.length;
      j += part.value.length;
      continue;
    }
    hunk ??= { from: i, removed: 0, added: [] };
    if (part.removed) {
      hunk.removed += part.value.length;
      i += part.value.length;
    } else {
      hunk.added.push(...part.value);
      j += part.value.length;
    }
  }
  flush();
  return units;
}

/** 把一個版本的行號換算成另一個版本的行號。 */
export function lineMapper(from: string | null, to: string | null): (line: number) => number {
  if (from === null || to === null) return (n) => n;
  const [a, b] = [tidy(from), tidy(to)];
  if (a === b) return (n) => n;
  const blocks: [number, number, number][] = [];
  let [i, j] = [1, 1];
  for (const part of diffArrays(a.split('\n'), b.split('\n'))) {
    if (part.removed) i += part.value.length;
    else if (part.added) j += part.value.length;
    else {
      blocks.push([i, j, part.value.length]);
      i += part.value.length;
      j += part.value.length;
    }
  }
  return (n) => {
    let last = 1;
    for (const [x, y, size] of blocks) {
      if (n < x) return Math.min(last, y);
      if (n < x + size) return y + n - x;
      last = y + size;
    }
    return last;
  };
}

const near = (a: Unit, b: Unit) => a.start! <= b.end! + 1 && b.start! <= a.end! + 1;
const shift = (u: Unit, map: (n: number) => number): Unit => (u.unit === 'L' ? { ...u, start: map(u.start!), end: Math.max(map(u.start!), map(u.end!)) } : u);

/** 我改過、而且主線上還沒有的部分。行號以主線為準。 */
export async function pendingUnits(file: string, base: string | null, work: string | null, main: string | null): Promise<Unit[]> {
  const own = await changedUnits(file, base, work);
  if (!own.length || base === main) return own;
  const left = await changedUnits(file, main, work);
  if (own.some((u) => u.unit === '*') || left.some((u) => u.unit === '*')) return left;
  const map = lineMapper(base, main);
  const mapped = own.map((u) => shift(u, map));
  return left.filter((u) => mapped.some((m) => m.unit === u.unit && (u.unit !== 'L' || near(m, u))));
}

/** 準備寫入的修改會動到哪裡，以及那裡在主線上是不是已經有更新的版本。 */
export async function plannedUnits(file: string, disk: string | null, next: string | null, base: string | null, main: string | null) {
  const units = await changedUnits(file, disk, next);
  const onMain = lineMapper(disk, main);
  let stale: Unit[] = [];
  if (base !== main && units.length) {
    const news = await changedUnits(file, base, main);
    // 主線的新內容如果已經在我的檔案裡，就不算舊。
    const missing = await changedUnits(file, main, disk);
    const fromBase = lineMapper(base, main);
    stale = units.filter((u) => {
      const at = shift(u, onMain);
      const hit = (list: Unit[], map: (n: number) => number) =>
        list.some((n) => n.unit === '*' || u.unit === '*' || (n.unit === u.unit && (u.unit !== 'L' || near(shift(n, map), at))));
      return hit(news, fromBase) && hit(missing, (n) => n);
    });
  }
  return { units: units.map((u) => shift(u, onMain)), stale: stale.map((u) => shift(u, onMain)) };
}

/** 主線上的這個檔案，是否已經包含某個登記改完後的內容。 */
export async function isOnMain(file: string, main: string | null, claim: { unit: string; hash: string; lines: number | null }): Promise<boolean> {
  if (main === null) return claim.hash === GONE;
  if (claim.unit === '*') return hash(main) === claim.hash;
  const { symbols, rest } = await outline(file, tidy(main));
  if (claim.unit !== 'L') {
    const text = symbols.get(claim.unit);
    return text === undefined ? claim.hash === GONE : hash(text) === claim.hash;
  }
  const size = claim.lines ?? 0;
  for (let i = 0; size > 0 && i + size <= rest.length; i++) {
    if (hash(rest.slice(i, i + size).map((l) => l.text).join('\n')) === claim.hash) return true;
  }
  return false;
}
