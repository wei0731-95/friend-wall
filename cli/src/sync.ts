import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { SyncBody, SyncResult } from '../../web/lib/service.ts';
import { majorItems, planEdit, type Change } from './major.ts';
import type { Unit } from '../../web/lib/units.ts';
import { isOnMain, pendingUnits, tidy } from './diff.ts';
import { changedFiles, git, mainRef, mergeBase, readBlobs, statusOf, type Repo } from './git.ts';
import { readLogin, workspaceId, workspaceState, type Config } from './state.ts';

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function post<T>(server: string, route: string, body: unknown, token?: string, timeout = 5000): Promise<T> {
  const res = await fetch(`${server}/api/cli/${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const data = (await res.json().catch(() => ({ error: `伺服器回應 ${res.status}` }))) as any;
  if (!res.ok) throw new ApiError(data.error ?? `伺服器回應 ${res.status}`, res.status);
  return data as T;
}

// 這些檔案由工具產生，衝突時重新產生就好；.wall 是協作牆自己的設定。
const GENERATED = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|poetry\.lock|uv\.lock|Pipfile\.lock|Cargo\.lock|\.DS_Store|Thumbs\.db|[^/]+\.pyc)$/;
const FOLDERS = /^\.wall\/|(^|\/)(node_modules|__pycache__|\.next|\.venv|venv|\.pytest_cache|target\/(debug|release|doc|tmp))\//;
export const tracked = (file: string) => !GENERATED.test(file) && !FOLDERS.test(file);

export function readWork(root: string, file: string): string | null | undefined {
  try {
    const full = path.join(root, file);
    if (!statSync(full).isFile()) return undefined;
    return tidy(readFileSync(full, 'utf8'));
  } catch {
    return null;
  }
}

const MAX_FILES = 500;

/** 這個工作目錄裡，所有還沒併回主線的修改，以及其中要先問過隊友的部分。 */
export async function pendingWork(repo: Repo, main: string): Promise<NonNullable<SyncBody['scan']>> {
  const base = (repo.head && mergeBase(repo.root, repo.head, main)) || main;
  const files = changedFiles(repo.root, base).filter(tracked).slice(0, MAX_FILES);
  const olds = readBlobs(repo.root, files.map((file) => ({ ref: base, file })));
  const news = base === main ? olds : readBlobs(repo.root, files.map((file) => ({ ref: main, file })));
  const units: Unit[] = [];
  const changes: Change[] = [];
  for (const [i, file] of files.entries()) {
    const work = readWork(repo.root, file);
    if (work === undefined) continue;
    units.push(...(await pendingUnits(file, olds[i], work, news[i])));
    if (work !== (news[i] && tidy(news[i]))) changes.push({ file, before: olds[i] && tidy(olds[i]), after: work });
  }
  return { units, main, items: majorItems(changes), plan: planEdit(changes) };
}

/** 檢查大家的登記，哪些內容已經出現在主線上。 */
async function findMerged(root: string, claims: SyncResult['claims'], main: string): Promise<number[]> {
  const newer = new Map<string, boolean>();
  // 只有主線比登記時更新才算數，免得拿舊的主線誤判。
  const isNewer = (sha: string) => {
    if (!newer.has(sha)) newer.set(sha, sha !== main && git(root, ['merge-base', '--is-ancestor', sha, main]) !== null);
    return newer.get(sha)!;
  };
  const list = claims.filter((c) => c.hash && c.main && isNewer(c.main));
  const files = [...new Set(list.map((c) => c.file))];
  const texts = new Map(readBlobs(root, files.map((file) => ({ ref: main, file }))).map((t, i) => [files[i], t]));
  const merged: number[] = [];
  for (const c of list) if (await isOnMain(c.file, texts.get(c.file)!, c as any)) merged.push(c.id);
  return merged;
}

/** 分支已經刪掉的登記，本機不可能再有那些修改。 */
function findDropped(repo: Repo, claims: SyncResult['claims']): number[] {
  const mine = claims.filter((c) => c.mine && c.branch !== 'HEAD' && c.branch !== repo.branch);
  if (!mine.length) return [];
  const heads = new Set((git(repo.root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']) ?? '').split('\n'));
  return mine.filter((c) => !heads.has(c.branch)).map((c) => c.id);
}

function fingerprint(repo: Repo, main: string): string {
  const status = statusOf(repo.root) ?? '';
  const stamps = status.split('\0').filter(Boolean).map((entry) => {
    try {
      const s = statSync(path.join(repo.root, entry.slice(3)));
      return `${s.mtimeMs}:${s.size}`;
    } catch {
      return '-';
    }
  });
  return createHash('sha256').update([repo.branch, repo.head, main, status, ...stamps].join('\n')).digest('hex');
}

const rebasing = (repo: Repo) =>
  repo.branch === 'HEAD' && ['rebase-merge', 'rebase-apply'].some((d) => {
    const dir = git(repo.root, ['rev-parse', '--git-path', d])?.trim();
    try {
      return dir ? statSync(path.resolve(repo.root, dir)).isDirectory() : false;
    } catch {
      return false;
    }
  });

export type Extra = Omit<SyncBody, 'repo' | 'workspace' | 'branch' | 'scan' | 'merged' | 'dropped'> & {
  scan?: boolean;
  /** 就算檔案沒變也重新比對 */
  force?: boolean;
  /** 沒有變化、剛剛也同步過，就不用再連伺服器 */
  lazy?: boolean;
  timeout?: number;
};

/** 跟協作牆同步一次。連不上會丟出錯誤，由呼叫的人決定（一律不擋使用者）。 */
export async function sync(repo: Repo, config: Config, extra: Extra): Promise<SyncResult | null> {
  const login = readLogin(config.server);
  if (!login) throw new ApiError('這台電腦還沒連到協作牆', 401);
  const state = workspaceState(repo.root);
  const { scan, lazy, force, timeout, ...rest } = extra;
  const body: SyncBody = { ...rest, repo: config.repo, workspace: workspaceId(repo.root), branch: repo.branch };

  let print: string | null = null;
  const main = scan && !rebasing(repo) ? mainRef(repo.root, config.base) : null;
  if (main) {
    const claims = state.read<SyncResult['claims']>('claims') ?? [];
    body.dropped = findDropped(repo, claims);
    print = fingerprint(repo, main.sha);
    if (force || print !== state.read<string>('scanned')) {
      body.scan = await pendingWork(repo, main.sha);
      body.merged = await findMerged(repo.root, claims, main.sha);
    }
  }
  const news = Object.keys(rest).some((k) => !['event', 'session', 'tool'].includes(k) && rest[k as keyof typeof rest] !== undefined);
  if (lazy && !body.scan && !news && !body.dropped?.length && state.age('synced') < 60) return null;
  const result = await post<SyncResult>(config.server, 'sync', body, login.token, timeout);
  state.write('claims', result.claims);
  state.touch('synced');
  if (body.scan) state.write('scanned', print);
  return result;
}
