import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SyncResult } from '../../web/lib/service.ts';
import { fetchMain, findRepo, hasCommit, type Repo } from './git.ts';
import { merging, mergeWork } from './merge.ts';
import { installPrePush } from './setup.ts';
import { alive, log, readConfig, readJson, home, workspaceState, type Config } from './state.ts';
import { ApiError, sync } from './sync.ts';
import { takeMain, writeRecords } from './update.ts';

const EVERY = (Number(process.env.WALL_WATCH_SECONDS) || 30) * 1000;
const HOUR = 3600;

type Lock = { pid: number };
/** 背景程式正在跑就回傳它的 pid。 */
export function watchPid(root: string): number | null {
  const state = workspaceState(root);
  const lock = state.read<Lock>('watch');
  return lock && state.age('watch.json') < (EVERY / 1000) * 3 + 60 && alive(lock.pid) ? lock.pid : null;
}

/** 確保這個工作目錄有一個背景程式在顧。 */
export async function ensureWatch(root: string) {
  if (process.env.WALL_NO_WATCH || watchPid(root)) return;
  const cli = readJson<{ path: string }>(path.join(home(), 'cli.json'))?.path;
  const bin = path.join(path.dirname(cli ?? fileURLToPath(import.meta.url)), 'bin.mjs');
  if (!existsSync(bin)) return;
  const options = { cwd: home(), stdio: 'ignore', windowsHide: true } as const;
  if (process.platform === 'win32') {
    // Windows 會讓子程式繼承 AI 工具的輸出，背景程式活著，codex exec 之類的指令就不會結束。
    // Start-Process 不繼承，所以多繞這一步。要等它做完，不然這個程式一結束它也會被關掉。
    const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;
    const command = `Start-Process -WindowStyle Hidden -FilePath ${quote(process.execPath)} -ArgumentList ${[bin, 'watch', root].map((a) => quote(`"${a}"`)).join(',')}`;
    await new Promise<void>((done) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { ...options, timeout: 8000 });
      child.on('error', (err) => { log(`背景程式沒有啟動：${err.message}`); done(); });
      child.on('exit', (code) => { if (code) log(`背景程式沒有啟動：代碼 ${code}`); done(); });
    });
  } else spawn(process.execPath, [bin, 'watch', root], { ...options, detached: true }).unref();
}

/** 讓背景程式馬上跑一輪，不用等 30 秒。 */
export const wake = (root: string) => workspaceState(root).touch('wake');

/** 併回主線，並把過程回報給協作牆。 */
export async function mergeAndReport(root: string, show: (note: string) => void = () => {}) {
  const repo = findRepo(root)!;
  const config = readConfig(repo.root)!;
  const report = (state: 'running' | 'gated' | 'failed' | 'merged', note: string, help?: string, scan = false) =>
    sync(findRepo(root)!, config, { event: 'watch', scan, force: scan, report: { state, note, help }, timeout: 20_000 }).catch((err) => log(`回報失敗：${err.message}`));
  const result = await mergeWork(repo.root, async (note) => {
    show(note);
    await report('running', note);
  });
  await report(result.state, result.note, result.help, result.state === 'merged');
  return result;
}

/** 有空的時候做：寫決定、併回主線、拿新版。 */
async function chores(repo: Repo, config: Config, result: SyncResult) {
  const state = workspaceState(repo.root);
  if (result.records.length) await sync(repo, config, { event: 'watch', ...writeRecords(repo, config, result.records), timeout: 10_000 });
  if (result.working || merging(repo.root)) return;
  if (result.merge) {
    await mergeAndReport(repo.root);
    return;
  }
  const place = takeMain(repo, config);
  if (place && place !== state.read('place')) {
    await sync(findRepo(repo.root)!, config, { event: 'watch', place, scan: true, timeout: 10_000 });
    state.write('place', place);
  }
}

/**
 * 每 30 秒掃描一次修改、每 60 秒抓一次主線。
 * AI 沒在用、手上也沒有等著併回或等著別人的事，一小時後自己結束；最久 24 小時。
 */
export async function watch(root: string) {
  const state = workspaceState(root);
  if (watchPid(root)) return;
  state.write('watch', { pid: process.pid });
  installPrePush(root);
  // 檢查可能要跑好幾分鐘，這段時間也要讓別人知道背景程式還活著。
  const beat = setInterval(() => state.read<Lock>('watch')?.pid === process.pid && state.write('watch', { pid: process.pid }), EVERY);
  beat.unref();
  for (;;) {
    const repo = findRepo(root);
    const config = repo && readConfig(repo.root);
    if (!repo || !config) break;
    if (state.read<Lock>('watch')?.pid !== process.pid) return; // 被另一個取代，或使用者要求停止
    state.write('watch', { pid: process.pid });
    let busy = true;
    try {
      // 有人看過更新的主線，就不等下一次，馬上抓。
      const newer = state.read<string>('main');
      if (state.age('fetched') >= (EVERY / 1000) * 1.8 || (newer && newer !== state.read('fetched-for') && !hasCommit(root, newer))) {
        state.write('fetched-for', newer);
        state.touch('fetched');
        fetchMain(repo.root, config.base, 20_000);
      }
      const result = await sync(repo, config, { event: 'watch', scan: true, timeout: 10_000 });
      busy = result?.busy ?? true;
      if (result?.main) state.write('main', result.main);
      if (result) await chores(findRepo(root)!, config, result);
    } catch (err) {
      log(`watch: ${err instanceof Error ? err.message : err}`);
      if (err instanceof ApiError && [401, 409].includes(err.status)) break;
    }
    const idle = state.age('active');
    if (idle > 24 * HOUR || (idle > HOUR && !busy)) break;
    const since = Date.now();
    while (Date.now() - since < EVERY && state.age('wake') * 1000 > Date.now() - since) await new Promise((done) => setTimeout(done, Math.min(1000, EVERY)));
  }
  if (state.read<Lock>('watch')?.pid === process.pid) state.remove('watch');
}
