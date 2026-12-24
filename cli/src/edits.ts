import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { tidy } from './diff.ts';

export type Edit = { path: string; before: string | null; after: string | null };

const read = (file: string): string | null => (existsSync(file) ? tidy(readFileSync(file, 'utf8')) : null);

/** 從 AI 工具準備執行的動作，算出檔案會變成什麼樣子。算不出來就回傳空的，交給事後掃描。 */
export function proposedEdits(cwd: string, toolName: string, input: any): Edit[] {
  if (toolName === 'apply_patch') return applyPatch(cwd, String(input?.command ?? input?.patch ?? input?.input ?? ''));
  const file = input?.file_path ?? input?.notebook_path;
  if (typeof file !== 'string') return [];
  const full = path.resolve(cwd, file);
  const before = read(full);
  if (toolName === 'Write') return [{ path: full, before, after: tidy(String(input.content ?? '')) }];
  // 筆記本的儲存格沒辦法對應到行，整個檔案一起登記。
  if (toolName === 'NotebookEdit') return [{ path: full, before: null, after: '' }];
  if (toolName !== 'Edit' && toolName !== 'MultiEdit') return [];
  let after = before ?? '';
  for (const e of toolName === 'MultiEdit' ? input.edits ?? [] : [input]) {
    const from = tidy(String(e.old_string ?? ''));
    const to = tidy(String(e.new_string ?? ''));
    if (from === '') after = before === null || before.trim() === '' ? to : after;
    else if (e.replace_all) after = after.split(from).join(to);
    else after = after.replace(from, () => to);
  }
  return [{ path: full, before, after }];
}

/** Codex 的修改格式：每個檔案一段，用前後文定位，沒有行號。 */
export function applyPatch(cwd: string, patch: string): Edit[] {
  const lines = tidy(patch).split('\n');
  const edits = new Map<string, Edit>();
  const open = (name: string) => {
    const full = path.resolve(cwd, name.trim());
    if (!edits.has(full)) {
      const before = read(full);
      edits.set(full, { path: full, before, after: before });
    }
    return edits.get(full)!;
  };
  for (let i = 0; i < lines.length; ) {
    const [, action, name] = lines[i].match(/^\*\*\* (Add|Update|Delete) File: (.+)$/) ?? [];
    i++;
    if (!action) continue;
    const edit = open(name);
    let moved: Edit | null = null;
    const body: string[] = [];
    while (i < lines.length && !/^\*\*\* (Add|Update|Delete) File: |^\*\*\* End Patch/.test(lines[i])) {
      const to = lines[i].match(/^\*\*\* Move to: (.+)$/)?.[1];
      if (to) moved = open(to);
      else body.push(lines[i]);
      i++;
    }
    if (action === 'Delete') edit.after = null;
    else if (action === 'Add') edit.after = body.filter((l) => l.startsWith('+')).map((l) => l.slice(1)).join('\n') + '\n';
    else edit.after = applyHunks(edit.after ?? '', body);
    if (moved) {
      moved.after = edit.after;
      edit.after = null;
    }
  }
  return [...edits.values()];
}

function applyHunks(text: string, body: string[]): string {
  const source = text.split('\n');
  const out: string[] = [];
  let at = 0;
  let hunk: { anchor: string; from: string[]; to: string[] } | null = null;
  const flush = () => {
    if (!hunk) return;
    const { anchor, from, to } = hunk;
    hunk = null;
    if (!from.length && !to.length) return;
    let start = at;
    if (anchor) {
      const found = seek(source, [anchor], at);
      if (found >= 0) start = found + 1;
    }
    let pos = from.length ? seek(source, from, start) : source.length - (source.at(-1) === '' ? 1 : 0);
    if (pos < 0 && from.at(-1) === '') {
      from.pop();
      if (to.at(-1) === '') to.pop();
      pos = seek(source, from, start);
    }
    if (pos < at) return; // 對不上：Codex 自己也會失敗，不用擋
    out.push(...source.slice(at, pos), ...to);
    at = pos + from.length;
  };
  for (const line of body) {
    if (line.startsWith('@@')) {
      flush();
      hunk = { anchor: line.slice(2).trim(), from: [], to: [] };
      continue;
    }
    if (line.startsWith('*** End of File')) continue;
    hunk ??= { anchor: '', from: [], to: [] };
    const mark = line[0];
    const rest = line.slice(1);
    if (mark === '+') hunk.to.push(rest);
    else if (mark === '-') hunk.from.push(rest);
    else {
      hunk.from.push(mark === ' ' ? rest : line);
      hunk.to.push(mark === ' ' ? rest : line);
    }
  }
  flush();
  out.push(...source.slice(at));
  return out.join('\n');
}

/** 跟 Codex 一樣，先完全比對，再忽略行尾、前後空白。 */
function seek(source: string[], want: string[], from: number): number {
  for (const norm of [(s: string) => s, (s: string) => s.trimEnd(), (s: string) => s.trim()]) {
    for (let i = from; i + want.length <= source.length; i++) {
      if (want.every((w, k) => norm(source[i + k]) === norm(w))) return i;
    }
  }
  return -1;
}
