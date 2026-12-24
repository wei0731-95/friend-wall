import { createHash } from 'node:crypto';
import { diffArrays } from 'diff';
import type { Item, PlanEdit } from '../../web/lib/cards.ts';

/** before 是分支出去時的內容，after 是現在的內容；null 代表沒有這個檔案。 */
export type Change = { file: string; before: string | null; after: string | null };

const MANY = 5;
const DB_FILE = /(^|\/)(migrations?|drizzle)\/|(^|\/)schema\.(prisma|sql|rb)$/i;
const DB_SQL = /\b(create|alter|drop)\s+(or\s+replace\s+)?(table|type|policy|(unique\s+)?index|view|schema|function|trigger)\b|\brow\s+level\s+security\b/i;
const ENV_FILE = /(^|\/)(\.env[^/]*|Dockerfile[^/]*|(docker-)?compose[^/]*\.ya?ml|Procfile|(vercel|railway)\.json|(netlify|fly|railway|wrangler)\.(toml|jsonc?))$|^\.github\/workflows\//i;
const ACCESS_FILE = /(^|\/)((permissions?|roles?|rbac|acl|polic(y|ies)|authorization|access[-_]?control|auth\.config)\.[a-z]+|middleware\.[jt]s|CODEOWNERS|[^/]+\.rules)$/i;

/** 套件清單裡有哪些套件。只看有沒有，不看版本。 */
export function packages(file: string, text: string | null): Set<string> | null {
  const name = file.split('/').at(-1)!;
  const found = new Set<string>();
  if (name === 'package.json') {
    try {
      const json = JSON.parse(text ?? '{}');
      for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) for (const key of Object.keys(json[field] ?? {})) found.add(key);
    } catch {
      return null; // 改到一半，還不是完整的 JSON
    }
    return found;
  }
  if (/^requirements[^/]*\.(txt|in)$/i.test(name)) {
    for (const line of (text ?? '').split('\n')) {
      const pkg = line.match(/^\s*([A-Za-z0-9][\w.-]*)/)?.[1];
      if (pkg) found.add(pkg.toLowerCase());
    }
    return found;
  }
  if (!['Cargo.toml', 'pyproject.toml', 'Pipfile'].includes(name)) return null;
  let section = '';
  let list = false;
  for (const raw of (text ?? '').split('\n')) {
    const line = raw.replace(/(^|\s)#.*$/, '').trim();
    const header = line.match(/^\[+\s*(.+?)\s*\]+$/)?.[1];
    if (header && !list) {
      section = header.replaceAll('"', '');
      const single = section.match(/(?:^|\.)(?:dev-|build-)?dependencies\.([\w-]+)$/)?.[1];
      if (single && name === 'Cargo.toml') found.add(single);
      continue;
    }
    const inTable = name === 'Cargo.toml' ? /(^|\.)(dev-|build-)?dependencies$/.test(section) : name === 'Pipfile' ? /^(dev-)?packages$/.test(section) : /^tool\.poetry\..*dependencies$/.test(section);
    const key = line.match(/^"?([\w.-]+)"?\s*=/)?.[1];
    if (inTable && key && key !== 'python') found.add(key.split('.')[0].toLowerCase());
    // pyproject 的 dependencies = ["requests>=2", …]，可能分很多行
    if (name === 'pyproject.toml' && ((section === 'project' && key === 'dependencies') || (/^(project\.optional-dependencies|dependency-groups)$/.test(section) && key))) list = true;
    if (list) {
      for (const m of line.matchAll(/["']\s*([A-Za-z0-9][\w.-]*)[^"']*["']/g)) found.add(m[1].toLowerCase());
      if (/\]\s*,?$/.test(line)) list = false;
    }
  }
  return found;
}

function changedLines(before: string | null, after: string | null): string[] {
  const lines: string[] = [];
  for (const part of diffArrays((before ?? '').split('\n').map((l) => l.trimEnd()), (after ?? '').split('\n').map((l) => l.trimEnd()))) {
    if (part.added || part.removed) for (const line of part.value) if (line.trim()) lines.push(`${part.added ? '+' : '-'} ${line.trim()}`);
  }
  return lines;
}
// 只算改掉的行，合併主線帶進來的其他內容不會讓大家重新投票。
const fingerprint = (lines: string[]) => createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 32);

/** 要先問過隊友的修改：增刪套件、資料庫結構、環境設定、權限、一次刪很多檔案。 */
export function majorItems(changes: Change[]): Item[] {
  const items: Item[] = [];
  for (const { file, before, after } of changes) {
    const [was, is] = [packages(file, before), packages(file, after)];
    if (was && is) {
      for (const p of is) if (!was.has(p)) items.push({ key: `add:${file}:${p}`, hash: '', file, text: `加入套件 ${p}` });
      for (const p of was) if (!is.has(p)) items.push({ key: `remove:${file}:${p}`, hash: '', file, text: `移除套件 ${p}` });
      continue;
    }
    const lines = changedLines(before, after);
    const what = DB_FILE.test(file) || (/\.sql$/i.test(file) && DB_SQL.test(lines.join('\n'))) ? '改資料庫結構'
      : ENV_FILE.test(file) ? '改環境設定'
        : ACCESS_FILE.test(file) ? '改登入或權限' : null;
    if (what && lines.length) items.push({ key: `file:${file}`, hash: fingerprint(lines), file, text: `${what} ${file}` });
  }
  const deleted = changes.filter((c) => c.after === null && c.before !== null).map((c) => c.file).sort();
  if (deleted.length > MANY) {
    const hash = fingerprint(deleted);
    for (const file of deleted.slice(0, 50)) items.push({ key: `delete:${file}`, hash, file, text: `一次刪除 ${deleted.length} 個檔案` });
  }
  return items;
}

export const LOG_TITLE = '## 決定紀錄';
const LOG_LINE = /（[^（）]*協作牆 #\d+）\s*$/;

/** PLAN.md 改了什麼。協作牆自己寫進去的紀錄不算，不然會無限循環。 */
export function planEdit(changes: Change[]): PlanEdit | null {
  const change = changes.find((c) => c.file === 'PLAN.md');
  if (!change) return null;
  const lines = changedLines(change.before, change.after).filter((l) => !LOG_LINE.test(l) && l.slice(2) !== LOG_TITLE);
  return lines.length ? { hash: fingerprint(lines), lines: lines.slice(0, 80) } : null;
}
