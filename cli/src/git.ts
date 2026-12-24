import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';

// git 執行 pre-push 時會留下這些變數，帶著走會讓其他 git 指令看錯地方。
const { GIT_DIR, GIT_INDEX_FILE, GIT_WORK_TREE, GIT_PREFIX, ...inherited } = process.env;
const ENV: NodeJS.ProcessEnv = {
  ...inherited,
  GIT_OPTIONAL_LOCKS: '0',
  // 背景抓取時絕不能跳出登入視窗或卡在等密碼。
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -oBatchMode=yes',
};

function run(cwd: string, args: string[], input?: string, timeout = 15_000): Buffer | null {
  const res = spawnSync('git', ['-c', 'core.quotepath=off', ...args], {
    cwd, input, timeout, env: ENV, windowsHide: true, maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'],
  });
  return res.status === 0 ? res.stdout : null;
}

/** 要告訴使用者為什麼失敗時用這個。 */
export function tryGit(cwd: string, args: string[], options: { timeout?: number; env?: Record<string, string>; input?: string } = {}): { ok: boolean; out: string; err: string } {
  const res = spawnSync('git', ['-c', 'core.quotepath=off', ...args], {
    cwd, input: options.input ?? '', timeout: options.timeout ?? 60_000, env: { ...ENV, ...options.env }, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  return { ok: res.status === 0, out: res.stdout ?? '', err: (res.stderr || res.error?.message || '').trim() };
}

/** 執行 git；失敗回傳 null，由呼叫的人決定怎麼辦。 */
export const git = (cwd: string, args: string[], timeout?: number) => run(cwd, args, undefined, timeout)?.toString('utf8') ?? null;

const list = (out: string | null) => (out ? out.split('\0').filter(Boolean) : []);

export type Repo = { root: string; branch: string; head: string | null };

export function findRepo(cwd: string): Repo | null {
  const root = git(cwd, ['rev-parse', '--show-toplevel'])?.trim();
  if (!root) return null;
  const branch = git(cwd, ['symbolic-ref', '--short', '-q', 'HEAD'])?.trim() || 'HEAD';
  const head = git(cwd, ['rev-parse', '-q', '--verify', 'HEAD'])?.trim() || null;
  return { root: realpathSync.native(root), branch, head };
}

/** 主線目前在哪：優先用 GitHub 上的版本，沒有遠端才用本機分支。 */
export function mainRef(root: string, base?: string): { ref: string; sha: string } | null {
  const names = base ? [`refs/remotes/origin/${base}`, `refs/heads/${base}`] : ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master'];
  const found = new Map((git(root, ['for-each-ref', '--format=%(refname) %(objectname)', ...names]) ?? '').split('\n').filter(Boolean).map((l) => l.split(' ') as [string, string]));
  const ref = names.find((n) => found.has(n));
  return ref ? { ref, sha: found.get(ref)! } : null;
}

export const mergeBase = (root: string, a: string, b: string) => git(root, ['merge-base', a, b])?.trim() || null;

export function fetchMain(root: string, base: string | undefined, timeout: number): boolean {
  return git(root, ['fetch', '--quiet', '--no-tags', 'origin', ...(base ? [base] : [])], timeout) !== null;
}

/** 跟某個版本相比，工作目錄裡有哪些檔案不同（含還沒 git add 的新檔）。 */
export function changedFiles(root: string, since: string): string[] {
  return [
    ...new Set([
      ...list(git(root, ['diff', '--name-only', '--no-renames', '--ignore-submodules', '-z', since])),
      ...list(git(root, ['ls-files', '--others', '--exclude-standard', '-z'])),
    ]),
  ];
}

export const hasCommit = (root: string, sha: string) => git(root, ['cat-file', '-e', `${sha}^{commit}`]) !== null;

/** 工作目錄的狀態摘要，用來判斷上次掃描後有沒有變。 */
export const statusOf = (root: string) => git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules']);

export function ignored(root: string, files: string[]): Set<string> {
  const res = spawnSync('git', ['-c', 'core.quotepath=off', 'check-ignore', '-z', '--stdin'], {
    cwd: root, input: files.join('\0'), env: ENV, windowsHide: true, timeout: 10_000,
  });
  return new Set(list(res.stdout?.toString('utf8') ?? ''));
}

/** 一次讀很多個版本的檔案內容，不存在就是 null。 */
export function readBlobs(root: string, specs: { ref: string; file: string }[]): (string | null)[] {
  if (!specs.length) return [];
  const out = run(root, ['cat-file', '--batch'], specs.map((s) => `${s.ref}:${s.file}\n`).join(''));
  if (!out) return specs.map(() => null);
  let at = 0;
  return specs.map(() => {
    const eol = out.indexOf(10, at);
    const header = out.toString('utf8', at, eol);
    at = eol + 1;
    const size = header.match(/^[0-9a-f]+ blob (\d+)$/)?.[1];
    if (size === undefined) {
      const other = header.match(/^[0-9a-f]+ \w+ (\d+)$/)?.[1];
      if (other) at += Number(other) + 1;
      return null;
    }
    const text = out.toString('utf8', at, at + Number(size));
    at += Number(size) + 1;
    return text;
  });
}

/** 轉成相對於專案的路徑（一律用 /）；不在專案裡就回傳 null。 */
export function relativeTo(root: string, cwd: string, file: string): string | null {
  let full = path.resolve(cwd, file);
  let rest = '';
  // Windows 路徑大小寫和短檔名可能不同，先轉成磁碟上真正的名稱。檔案還不存在就從上層資料夾轉。
  for (let dir = full; ; ) {
    try {
      full = path.join(realpathSync.native(dir), rest);
      break;
    } catch {
      const up = path.dirname(dir);
      if (up === dir) break;
      rest = path.join(path.basename(dir), rest);
      dir = up;
    }
  }
  const rel = path.relative(root, full);
  return !rel || rel.startsWith('..') || path.isAbsolute(rel) ? null : rel.replaceAll('\\', '/');
}

export const isAncestor = (root: string, a: string, b: string) => a === b || git(root, ['merge-base', '--is-ancestor', a, b]) !== null;
export const mainName = (ref: string) => ref.replace(/^refs\/(remotes\/origin|heads)\//, '');

/** 正在合併、rebase、cherry-pick 到一半，這時不能動它。 */
export function midway(root: string): boolean {
  const dir = git(root, ['rev-parse', '--absolute-git-dir'])?.trim();
  return !dir || ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'index.lock'].some((f) => existsSync(path.join(dir, f)));
}
