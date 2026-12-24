import { workspaceState } from './state.ts';

const LIMIT = 3;
type Runs = { session: string; pending: Record<string, string>; fails: Record<string, number> };

/** 去掉每次可能不同、但不影響意思的部分，才認得出是同一個指令。 */
export const sameCommand = (command: string) =>
  command.replace(/\s+/g, ' ').trim().replace(/^cd [^&;|]+(&&|;) ?/, '').replace(/\s*(2>&1|\|\s*(tail|head|Select-Object)\b[^|&;]*)/gi, '').trim();

/** 會貼在卡片上，所以只留指令名稱，拿掉可能是密碼、網址的部分。 */
export function commandLabel(command: string): string {
  const words: string[] = [];
  for (const word of sameCommand(command).split(' ')) {
    if (!words.length && /^\w+=/.test(word)) continue;
    if (words.length === 6 || !/^[\w./:@\\-]{1,40}$/.test(word) || /:\/\/|token|secret|passw|key/i.test(word)) break;
    words.push(word);
  }
  return words.join(' ') || '某個指令';
}

const RUNNER = /\b(npm|pnpm|yarn|bun|npx|node|deno|pytest|python3?|uv|cargo|vitest|jest|tsc|eslint|make|go)\b/;
const FAILED = /\b[1-9]\d* (failed|failing)\b|test result: FAILED|npm (ERR!|error)|^FAILED |^(# |ℹ )fail [1-9]|error\[E\d+\]|could not compile|error TS\d+|Traceback \(most recent call last\)/m;
/** 接了 | tail 之後指令一定算成功，所以測試和 build 也看輸出內容。 */
export const looksFailed = (command: string, output: unknown) =>
  RUNNER.test(command) && FAILED.test(typeof output === 'string' ? output : [(output as any)?.stdout, (output as any)?.stderr].filter(Boolean).join('\n'));

/** 記錄每個指令成功或失敗。回傳剛好連續失敗滿三次的指令，或剛修好的指令。 */
export function track(root: string, session: string, change: { id?: string; started?: string; command?: string; ok?: boolean; over?: boolean }): { stuck?: string; fixed?: string } {
  const state = workspaceState(root);
  const old = state.read<Runs>('runs');
  const runs: Runs = old?.session === session ? old : { session, pending: {}, fails: {} };
  const before = JSON.stringify(runs);
  let stuck: string | undefined;
  let fixed: string | undefined;
  const failed = (command: string) => {
    runs.fails[command] = (runs.fails[command] ?? 0) + 1;
    if (runs.fails[command] < LIMIT) return;
    delete runs.fails[command];
    stuck = commandLabel(command);
    state.write('stuck', { session, command });
  };
  // Codex 的指令失敗時不會通知，只會少一個「執行完」的事件。下一個動作開始時還沒完的，就是失敗了。
  for (const [id, command] of Object.entries(runs.pending)) {
    if (id === change.id) continue;
    if (change.started || change.over) {
      delete runs.pending[id];
      failed(command);
    }
  }
  if (change.started && change.id) runs.pending[change.id] = sameCommand(change.started);
  if (change.command !== undefined) {
    const command = sameCommand(change.command);
    if (change.id) delete runs.pending[change.id];
    if (change.ok) {
      delete runs.fails[command];
      if (state.read<{ command: string }>('stuck')?.command === command) {
        state.remove('stuck');
        fixed = commandLabel(command);
      } else if (state.read<string>('was-stuck') === command) fixed = commandLabel(command);
      if (fixed) state.remove('was-stuck');
    } else failed(command);
  }
  if (JSON.stringify(runs) !== before) state.write('runs', runs);
  return { stuck, fixed };
}

/** 卡住之後先停手，直到使用者再說話。 */
export const isStuck = (root: string, session: string) => workspaceState(root).read<{ session: string }>('stuck')?.session === session;
export function letGo(root: string) {
  const state = workspaceState(root);
  const old = state.read<{ command: string }>('stuck');
  if (!old) return;
  state.write('was-stuck', old.command);
  state.remove('stuck');
}
