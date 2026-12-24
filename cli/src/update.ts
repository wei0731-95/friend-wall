import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { rmSync } from 'node:fs';
import path from 'node:path';
import type { SyncResult } from '../../web/lib/service.ts';
import { LOG_TITLE } from './major.ts';
import { fetchMain, git, isAncestor, mainName, mainRef, midway, readBlobs, statusOf, tryGit, type Repo } from './git.ts';
import { log, workspaceState, type Config } from './state.ts';

/** 把最新主線拿進來。有沒存好的修改就不動，只回報。 */
export function takeMain(repo: Repo, config: Config): 'latest' | 'dirty' | 'conflict' | undefined {
  const { root } = repo;
  const main = mainRef(root, config.base);
  if (!main || !repo.head || repo.branch === 'HEAD' || midway(root)) return undefined;
  if (isAncestor(root, main.sha, repo.head)) return 'latest';
  if (statusOf(root) !== '') return 'dirty';
  const merged = tryGit(root, ['merge', '-m', '合併最新主線', main.sha], { timeout: 60_000 });
  if (!merged.ok) {
    git(root, ['merge', '--abort']);
    return 'conflict';
  }
  const files = (git(root, ['diff', '--name-only', repo.head, 'HEAD']) ?? '').trim().split('\n');
  const packages = files.some((f) => /(^|\/)(package\.json|requirements[^/]*\.txt|pyproject\.toml)$/.test(f));
  const state = workspaceState(root);
  const old = state.read<string>('news');
  state.write('news', `協作牆已經把最新主線拿進來，${files.length} 個檔案有更新，之前讀過的檔案請重新讀取。${packages || old?.includes('套件') ? '套件清單也變了，執行前先重新安裝套件。' : ''}`);
  return 'latest';
}

/** 任務一開始就從最新主線開自己的分支。使用者已經在別的分支上就不動。 */
export function openBranch(repo: Repo, config: Config, title: string): string | null {
  const { root } = repo;
  const main = mainRef(root, config.base);
  if (!main || !repo.head || midway(root)) return null;
  const onBase = repo.branch === mainName(main.ref);
  const clean = statusOf(root) === '';
  // 上一個任務的分支已經併回去了，也算可以重新開始。
  const finished = repo.branch.startsWith('wall/') && clean && isAncestor(root, repo.head, main.sha);
  if (!onBase && !finished) return null;
  const words = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30).replace(/-$/, '');
  const name = `wall/${words ? `${words}-` : ''}${randomBytes(3).toString('hex')}`;
  const from = clean && isAncestor(root, repo.head, main.sha) ? main.sha : repo.head;
  const made = tryGit(root, ['switch', '--no-track', '-c', name, from]);
  if (!made.ok) {
    log(`沒有開分支：${made.err}`);
    return null;
  }
  if (finished) git(root, ['branch', '-d', repo.branch]);
  repo.branch = name;
  const moved = from !== repo.head;
  repo.head = from;
  return `已經開好這次任務的分支 ${name}。${moved ? '內容是最新的主線，之前讀過的檔案請重新讀取。' : ''}直接在這裡改，不用再開分支。`;
}

/** 把決定寫進主線的 PLAN.md。不碰工作目錄：直接在 Git 裡做一個 commit 推上去。 */
export function writeRecords(repo: Repo, config: Config, records: SyncResult['records']): { recorded: number[]; unrecorded: number[] } {
  const { root } = repo;
  const all = records.map((r) => r.id);
  const index = path.join(tmpdir(), `wall-index-${process.pid}-${Date.now()}`);
  try {
    for (let round = 0; round < 3; round++) {
      fetchMain(root, config.base, 30_000);
      const main = mainRef(root, config.base);
      if (!main?.ref.startsWith('refs/remotes/')) break;
      const old = readBlobs(root, [{ ref: main.sha, file: 'PLAN.md' }])[0];
      const fresh = records.filter((r) => !old?.includes(`協作牆 #${r.id}）`));
      if (!fresh.length) return { recorded: all, unrecorded: [] };
      const lines = fresh.map((r) => r.text).join('\n');
      const text = !old ? `# 計劃\n\n${LOG_TITLE}\n\n${lines}\n`
        : old.includes(LOG_TITLE) ? old.replace(LOG_TITLE, () => `${LOG_TITLE}\n\n${lines}`).replace(`${lines}\n\n- `, () => `${lines}\n- `)
          : `${old.trimEnd()}\n\n${LOG_TITLE}\n\n${lines}\n`;
      const env = { GIT_INDEX_FILE: index };
      const blob = tryGit(root, ['hash-object', '-w', '--stdin'], { input: text });
      const steps = blob.ok && tryGit(root, ['read-tree', main.sha], { env }).ok
        && tryGit(root, ['update-index', '--add', '--cacheinfo', `100644,${blob.out.trim()},PLAN.md`], { env }).ok;
      const tree = steps && tryGit(root, ['write-tree'], { env });
      const commit = tree && tree.ok && tryGit(root, ['commit-tree', tree.out.trim(), '-p', main.sha, '-m', `PLAN.md：記錄 ${fresh.length} 個決定`]);
      if (!commit || !commit.ok) break;
      const base = mainName(main.ref).replace(/^HEAD$/, config.base ?? 'main');
      if (tryGit(root, ['push', 'origin', `${commit.out.trim()}:refs/heads/${base}`], { env: { WALL_PUSH: '1' } }).ok) {
        fetchMain(root, config.base, 30_000);
        return { recorded: all, unrecorded: [] };
      }
    }
  } finally {
    rmSync(index, { force: true });
  }
  log('決定沒有寫進 PLAN.md，一小時後再試');
  return { recorded: [], unrecorded: all };
}
