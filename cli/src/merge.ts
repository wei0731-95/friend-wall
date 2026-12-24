import { rmSync } from 'node:fs';
import path from 'node:path';
import type { MergeReport } from '../../web/lib/service.ts';
import { findChecks, packageManager, runCommand } from './checks.ts';
import { fetchMain, findRepo, git, isAncestor, mainName, mainRef, midway, statusOf, tryGit, type Repo } from './git.ts';
import { alive, log, readConfig, workspaceState, type Config } from './state.ts';
import { sync, tracked } from './sync.ts';

export type MergeResult = MergeReport & { nothing?: boolean };
type Say = (note: string) => Promise<void> | void;

/** 這些檔案常常放密碼或金鑰，不能自動 commit。範本（.env.example）可以。 */
const SECRET = /(^|\/)(\.env(\.(?!example$|sample$|template$)[^/]+)?|[^/]*\.(pem|p12|pfx|keystore)|id_(rsa|ed25519|ecdsa)|credentials\.json|service[-_]?account[^/]*\.json)$/i;
/** 由工具產生的套件鎖定檔：檢查時會被更新，衝突時重新產生就好。 */
const LOCK = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|poetry\.lock|uv\.lock|Pipfile\.lock|Cargo\.lock)$/;
export const CHECK_LOG = '.wall/local/check.log';

type Lock = { pid: number };
/** 正在併回主線時，AI 先不要改檔。 */
export function merging(root: string): boolean {
  const state = workspaceState(root);
  const lock = state.read<Lock>('merging');
  return Boolean(lock && state.age('merging.json') < 3600 && alive(lock.pid));
}

const dirtyFiles = (root: string) => (statusOf(root) ?? '').split('\0').filter((e) => /^.. /.test(e)).map((e) => ({ file: e.slice(3), untracked: e.startsWith('??') }));

/** 檢查、合併最新主線、再檢查一次、推上 GitHub。任何一步不成功，兩邊的修改都原封不動。 */
export async function mergeWork(root: string, say: Say): Promise<MergeResult> {
  const state = workspaceState(root);
  if (merging(root)) return fail('已經有另一個程式正在併回主線');
  state.write('merging', { pid: process.pid });
  try {
    const repo = findRepo(root);
    const config = repo && readConfig(repo.root);
    if (!repo || !config) return fail('這個專案沒有接協作牆');
    return await steps(repo, config, say);
  } catch (err) {
    log(`merge: ${err instanceof Error ? err.stack : err}`);
    return fail(`連不上協作牆，先不併：${err instanceof Error ? err.message : err}`);
  } finally {
    state.remove('merging');
  }
}

const fail = (note: string, help?: string): MergeResult => ({ state: 'failed', note, help });

async function steps(repo: Repo, config: Config, say: Say): Promise<MergeResult> {
  const { root } = repo;
  if (repo.branch === 'HEAD' || !repo.head) return fail('現在不在任何分支上，請先切到你的分支');
  if (midway(root)) return fail('有一個合併或 rebase 做到一半，請先處理完');
  await say('抓最新的主線');
  if (!fetchMain(root, config.base, 60_000)) return fail('連不上 GitHub，或沒有權限。請在終端機執行 git fetch 看看原因');
  let main = mainRef(root, config.base);
  if (!main?.ref.startsWith('refs/remotes/')) return fail('找不到 GitHub 上的主線');
  const base = mainName(main.ref).replace(/^HEAD$/, config.base ?? 'main');

  const dirty = dirtyFiles(root);
  const secrets = dirty.filter((d) => SECRET.test(d.file)).map((d) => d.file);
  if (secrets.length) return fail(`${secrets.slice(0, 3).join('、')} 可能有密碼或金鑰，沒有自動加入。請先加到 .gitignore`);
  if (dirty.length) {
    const title = (await sync(repo, config, { event: 'watch' }))?.title;
    git(root, ['add', '-A']);
    const done = tryGit(root, ['commit', '-m', title || '更新'], { timeout: 300_000 });
    if (!done.ok) return fail(`存檔（commit）沒有成功：${done.err.split('\n').at(-1) || '請在終端機執行 git commit 看原因'}`);
  }
  const head = () => git(root, ['rev-parse', 'HEAD'])!.trim();
  if (isAncestor(root, head(), main.sha)) return { state: 'merged', note: '沒有要併的修改', nothing: true };

  // 送出目前的內容，確定沒有還在等人同意的決定。連不上就不併。
  const { gate } = (await sync({ ...repo, head: head() }, config, { event: 'watch', scan: true, force: true, timeout: 20_000 }))!;
  if (gate === null) return fail('沒辦法確認有沒有要等的決定，請再試一次');
  if (gate.length) return { state: 'gated', note: gate.join('；') };

  const logFile = path.join(root, CHECK_LOG);
  rmSync(logFile, { force: true });
  const check = async (when: string): Promise<{ failed?: string; ran: string[] }> => {
    const ran: string[] = [];
    for (const c of findChecks(root, config.check)) {
      const name = `${c.command.replace(/^"[^"]*[\\/]/, '"').replaceAll('"', '')}${c.cwd ? `（${c.cwd}）` : ''}`;
      await say(`${when}：${name}`);
      if (!(await runCommand(root, c, logFile))) return { failed: name, ran };
      ran.push(name);
    }
    // 檢查時更新的鎖定檔就是剛剛測過的內容，一起併回去，不然主線會缺一塊。
    const locks = dirtyFiles(root).map((d) => d.file).filter((f) => LOCK.test(f));
    if (locks.length) {
      git(root, ['add', '--', ...locks]);
      tryGit(root, ['commit', '-m', '更新套件鎖定檔']);
    }
    return { ran };
  };

  let checked: string[] = [];
  let tested = '';
  for (let round = 0; round < 3; round++) {
    if (!isAncestor(root, main.sha, head())) {
      // 先確定自己這邊是好的，合併後壞掉才知道是兩邊不合。
      if (round === 0) {
        const own = await check('檢查');
        if (own.failed) return fail(`紀錄在 ${CHECK_LOG}`, `檢查沒過：${own.failed}`);
      }
      const before = head();
      const merged = tryGit(root, ['merge', '-m', '合併最新主線', main.sha], { timeout: 120_000 });
      if (!merged.ok) {
        const files = (git(root, ['diff', '--name-only', '--diff-filter=U', '-z']) ?? '').split('\0').filter(Boolean);
        // 只有鎖定檔衝突：先用主線的，等一下安裝和檢查時會補上這邊的套件。
        const solved = files.length > 0 && files.every((f) => LOCK.test(f))
          && tryGit(root, ['checkout', '--theirs', '--', ...files]).ok && tryGit(root, ['add', '--', ...files]).ok && tryGit(root, ['commit', '--no-edit']).ok;
        if (!solved) git(root, ['merge', '--abort']);
        if (!solved) return files.length
          ? fail(`兩邊的修改都還在。請跟 AI 說「合併 origin/${base}，處理衝突」，處理好再併一次`, `和主線的新內容衝突：${files.filter((f) => !LOCK.test(f)).slice(0, 5).join('、')}`)
          : fail(`合併主線沒有成功：${merged.err.split('\n')[0]}`);
      }
      await refreshPackages(root, before, logFile, say);
    }
    if (tested !== head()) {
      const start = head();
      const result = await check(round || checked.length ? '合併主線後再檢查一次' : '檢查');
      tested = head();
      if (git(root, ['diff', '--name-only', start, tested])?.trim().split('\n').some((f) => f && !LOCK.test(f))) return fail('檢查的時候檔案又被改了，請再按一次');
      if (result.failed) return fail(`紀錄在 ${CHECK_LOG}`, `檢查沒過：${result.failed}`);
      checked = result.ran;
    }
    const touched = dirtyFiles(root).filter((d) => !d.untracked && tracked(d.file));
    if (head() !== tested || touched.length) return fail(`檢查的時候檔案又被改了${touched.length ? `（${touched[0].file}）` : ''}，請再按一次`);

    await say('推上 GitHub');
    const push = tryGit(root, ['push', 'origin', `${tested}:refs/heads/${base}`], { timeout: 120_000, env: { WALL_PUSH: '1' } });
    fetchMain(root, config.base, 60_000);
    if (push.ok) return { state: 'merged', note: checked.length ? `${checked.join('、')} 通過` : '沒有檢查（專案沒有測試，也沒有 build）' };
    const next = mainRef(root, config.base)!;
    // 剛好有人先推了：拿他的版本再合併、再檢查一次。
    if (next.sha === main.sha) {
      const saved = tryGit(root, ['push', 'origin', `HEAD:refs/heads/${repo.branch === base ? `wall/${tested.slice(0, 7)}` : repo.branch}`], { timeout: 120_000 });
      return fail(`GitHub 不讓這台電腦直接推到 ${base}（可能是分支保護或權限）。${saved.ok ? '分支已經推上去，請到 GitHub 開 Pull Request' : '請在終端機執行 git push 看原因'}`);
    }
    main = next;
  }
  return fail('一直有人同時在推，請等一下再試');
}

/** 隊友加了套件：合併後先安裝，不然檢查一定不會過。 */
async function refreshPackages(root: string, before: string, logFile: string, say: Say) {
  const files = (git(root, ['diff', '--name-only', '-z', before, 'HEAD']) ?? '').split('\0');
  const folders = new Set(files.filter((f) => /(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/.test(f)).map((f) => path.dirname(f)));
  for (const cwd of [...folders].slice(0, 5)) {
    const command = `${packageManager(path.join(root, cwd))} install`;
    await say(`安裝新的套件：${command}`);
    await runCommand(root, { command, cwd }, logFile);
  }
}
