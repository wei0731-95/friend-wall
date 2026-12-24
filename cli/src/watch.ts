import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchMain, findRepo } from './git.ts';
import { log, readConfig, readJson, home, workspaceState } from './state.ts';
import { ApiError, sync } from './sync.ts';

const EVERY = (Number(process.env.WALL_WATCH_SECONDS) || 30) * 1000;
const HOUR = 3600;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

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

/**
 * 每 30 秒掃描一次修改、每 60 秒抓一次主線。
 * AI 沒在用、手上也沒有等著併回或等著別人的事，一小時後自己結束；最久 24 小時。
 */
export async function watch(root: string) {
  const state = workspaceState(root);
  if (watchPid(root)) return;
  state.write('watch', { pid: process.pid });
  for (;;) {
    const repo = findRepo(root);
    const config = repo && readConfig(repo.root);
    if (!repo || !config) break;
    if (state.read<Lock>('watch')?.pid !== process.pid) return; // 被另一個取代，或使用者要求停止
    state.write('watch', { pid: process.pid });
    let busy = true;
    try {
      if (state.age('fetched') >= 55) {
        state.touch('fetched');
        fetchMain(repo.root, config.base, 20_000);
      }
      const result = await sync(repo, config, { event: 'watch', scan: true, timeout: 10_000 });
      busy = result?.busy ?? true;
    } catch (err) {
      log(`watch: ${err instanceof Error ? err.message : err}`);
      if (err instanceof ApiError && [401, 409].includes(err.status)) break;
    }
    const idle = state.age('active');
    if (idle > 24 * HOUR || (idle > HOUR && !busy)) break;
    await new Promise((done) => setTimeout(done, EVERY));
  }
  if (state.read<Lock>('watch')?.pid === process.pid) state.remove('watch');
}
