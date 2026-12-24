import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findChecks } from './checks.ts';
import { findRepo, git, mainRef, type Repo } from './git.ts';
import { configFile, home, readConfig, readLogin, saveLogin, workspaceState, writeJson, type Config } from './state.ts';
import { post, sync } from './sync.ts';
import { watchPid } from './watch.ts';

export class Stop extends Error {}

export function needRepo(cwd = process.cwd()): Repo {
  const repo = findRepo(cwd);
  if (!repo) throw new Stop('請先 cd 到專案資料夾（要是 Git 專案）再執行一次。');
  return repo;
}

/** 讓專案裡的 hooks 找得到這台電腦裝的小程式。 */
export function rememberSelf() {
  const self = fileURLToPath(import.meta.url);
  if (self.endsWith('.mjs')) writeJson(path.join(home(), 'cli.json'), { path: self });
}

const STUB = `// 協作牆：AI 工具的 hooks 會執行這個檔案，再轉給電腦上安裝的小程式。
// 還沒安裝的人不受影響，什麼都不會發生。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const args = process.argv.slice(1);
if (args[0]?.endsWith('run.mjs')) args.shift();

if (['start', 'help', 'card', 'plan', 'merge'].includes(args[0])) {
  // 由 AI 執行。AI 的沙盒可能不能連網路、也讀不到家目錄，所以只寫進專案裡的暫存檔，由緊接著的 hook 送出。
  const action = { do: args[0], title: '', files: [], options: [], reason: '', urgent: false };
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--files') action.files.push(...(args[++i] ?? '').split(',').map((f) => f.trim()).filter(Boolean));
    else if (args[i] === '--option') action.options.push(args[++i] ?? '');
    else if (args[i] === '--reason') action.reason = args[++i] ?? '';
    else if (args[i] === '--urgent') action.urgent = true;
    else if (args[i] === '--todo') action.todo = Number(args[++i]?.replace('#', '')) || undefined;
    else if (args[0] === 'card' && !action.id && /^#?\\d+$/.test(args[i])) action.id = Number(args[i].replace('#', ''));
    else action.title = (action.title + ' ' + args[i]).trim();
  }
  if (action.title || action.todo || action.do === 'merge') {
    const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'local');
    const file = path.join(dir, 'outbox.json');
    let list = [];
    try { list = JSON.parse(readFileSync(file, 'utf8')); } catch {}
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify([...list, action]));
    console.log({ start: '已登記任務：', help: '已請隊友幫忙：', card: '已更新卡片：', plan: '已提議改計劃：', merge: '已收到，結束這一輪後開始' }[action.do] + (action.title || (action.todo ? '#' + action.todo : '')));
  } else console.log('用法：node .wall/run.mjs ' + args[0] + ' "一句話說明"');
} else {
  let cli;
  try {
    const home = process.env.WALL_HOME || path.join(os.homedir(), '.wall');
    cli = JSON.parse(readFileSync(path.join(home, 'cli.json'), 'utf8')).path;
  } catch {}
  if (cli && existsSync(cli)) await (await import(pathToFileURL(cli).href)).main(args);
  else if (args[0] !== 'hook' && args[0] !== 'pre-push') console.log('這台電腦還沒安裝協作牆的小程式，先略過即可。');
}
`;

// 從目前資料夾往上找 .wall/run.mjs。同一行在 bash、PowerShell、cmd 都能跑，所以不能用 $ 和反引號。
const finder = (run: string) =>
  `node -e "const p=require('path'),f=require('fs');let d=${run === 'hook claude' ? 'process.env.CLAUDE_PROJECT_DIR||' : ''}process.cwd();for(;;){const s=p.join(d,'.wall','run.mjs');if(f.existsSync(s)){import(require('url').pathToFileURL(s).href);break}const n=p.dirname(d);if(n===d)break;d=n}" ${run}`;

const PRE_PUSH = `#!/bin/sh
# 協作牆：還在等隊友同意的修改，先不要推到主線
command -v node >/dev/null 2>&1 || exit 0
exec ${finder('pre-push')} "$@"
`;
/** 推到主線前先問協作牆。專案原本就有 pre-push 的話不動它。 */
export function installPrePush(root: string): boolean {
  const [dir, common] = ['hooks', '.'].map((p) => path.resolve(root, git(root, ['rev-parse', '--git-path', p])?.trim() || '.'));
  // husky 之類的工具會把 hooks 放進專案裡，那是大家共用的檔案，不要動。
  if (dir === root || !(dir + path.sep).startsWith(common + path.sep)) return false;
  const file = path.join(dir, 'pre-push');
  const old = existsSync(file) ? readFileSync(file, 'utf8') : null;
  if (old !== null && !old.includes('.wall')) return false;
  if (old !== PRE_PUSH) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, PRE_PUSH);
    chmodSync(file, 0o755);
  }
  return true;
}

const EDITS = { claude: 'Edit|Write|MultiEdit|NotebookEdit', codex: 'apply_patch' };
const SHELLS = { claude: 'Bash|PowerShell', codex: 'Bash' };

function addHooks(file: string, tool: 'claude' | 'codex') {
  let settings: any = {};
  if (existsSync(file)) {
    try {
      settings = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      throw new Stop(`${file} 不是有效的 JSON，沒有修改它。請先修好再執行一次。`);
    }
  }
  const hooks = (settings.hooks ??= {});
  const ours = (entry: any) => JSON.stringify(entry).includes('.wall');
  for (const event of Object.keys(hooks)) {
    hooks[event] = hooks[event].filter((entry: any) => !ours(entry));
    if (!hooks[event].length) delete hooks[event];
  }
  const add = (event: string, matcher?: string) =>
    (hooks[event] ??= []).push({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: finder(`hook ${tool}`), timeout: 15 }] });
  add('SessionStart');
  add('UserPromptSubmit');
  // Codex 的指令失敗時不會送出「執行後」，所以要從「執行前」就開始記。
  add('PreToolUse', tool === 'codex' ? `${EDITS[tool]}|${SHELLS[tool]}` : EDITS[tool]);
  add('PostToolUse', `${EDITS[tool]}|${SHELLS[tool]}`);
  if (tool === 'claude') add('PostToolUseFailure', SHELLS[tool]);
  add('Stop');
  add('SessionEnd');
  if (tool === 'claude') {
    // 只允許跟隊友說明的指令，免得每次都要按同意。併回主線（merge）不在裡面，會先問使用者。
    const allow = ((settings.permissions ??= {}).allow ??= []);
    for (const name of ['start', 'help', 'card', 'plan']) {
      const rule = `Bash(node .wall/run.mjs ${name}:*)`;
      if (!allow.includes(rule)) allow.push(rule);
    }
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
}

function repoName(root: string): string {
  const url = git(root, ['remote', 'get-url', 'origin'])?.trim() ?? '';
  return url.match(/[/:]([^/:]+\/[^/]+?)(?:\.git)?\/?$/)?.[1] ?? path.basename(root);
}

export function init(repo: Repo, server: string): Config {
  const old = readConfig(repo.root);
  const head = git(repo.root, ['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD'])?.trim().replace(/^origin\//, '');
  const base = old?.base ?? head ?? mainRef(repo.root)?.ref.replace(/^refs\/(remotes\/origin|heads)\//, '') ?? 'main';
  const config: Config = { server, repo: old?.repo ?? repoName(repo.root), base, ...(old?.check ? { check: old.check } : {}) };
  addHooks(path.join(repo.root, '.claude', 'settings.json'), 'claude');
  addHooks(path.join(repo.root, '.codex', 'hooks.json'), 'codex');
  writeJson(configFile(repo.root), config);
  writeFileSync(path.join(repo.root, '.wall', 'run.mjs'), STUB);
  writeFileSync(path.join(repo.root, '.wall', '.gitignore'), 'local/\n');
  installPrePush(repo.root);
  return config;
}

export async function join(server: string, code: string, deviceName?: string) {
  const repo = needRepo();
  server = new URL(server).origin;
  const existing = readConfig(repo.root);
  if (existing && existing.server !== server) throw new Stop(`這個專案已經連到 ${existing.server}，跟你輸入的網址不同。`);
  const repoId = existing?.repo ?? repoName(repo.root);
  const { token, name } = await post<{ token: string; name: string }>(server, 'join', { code, device: deviceName ?? os.hostname(), repo: repoId }, undefined, 15_000);
  saveLogin(server, { token, name });
  rememberSelf();
  installPrePush(repo.root);
  console.log(`已連線，你是 ${name}。`);
  if (!existing) {
    init(repo, server);
    console.log(`
已在專案裡加入這些檔案，請 commit 並推上 GitHub，朋友 pull 之後才會一起生效：
  .wall/  .claude/settings.json  .codex/hooks.json`);
  }
  console.log(`
接下來：
  Claude Code：重新開一個對話，第一次會問要不要信任這個資料夾。
  Codex：在專案裡打開 Codex，輸入 /hooks，把協作牆的 hooks 按信任。沒按的話不會生效。`);
}

export async function status() {
  const repo = needRepo();
  const config = readConfig(repo.root);
  const line = (ok: boolean, text: string) => console.log(`${ok ? '✓' : '✗'} ${text}`);
  if (!config) {
    line(false, '這個專案還沒接上協作牆。請到協作牆按「連接這台電腦」。');
    return false;
  }
  let good = true;
  const check = (ok: boolean, yes: string, no: string) => {
    line(ok, ok ? yes : no);
    good &&= ok;
  };
  const login = readLogin(config.server);
  check(Boolean(login), `身分：${login?.name}`, `這台電腦還沒連到 ${config.server}`);
  const main = mainRef(repo.root, config.base);
  check(Boolean(main), `主線：${main?.ref.replace(/^refs\/(remotes|heads)\//, '')}`, `找不到主線 ${config.base}，請先 git fetch`);
  for (const [name, file] of [['Claude Code', '.claude/settings.json'], ['Codex', '.codex/hooks.json']]) {
    const full = path.join(repo.root, file);
    check(existsSync(full) && readFileSync(full, 'utf8').includes('.wall'), `${name} 的 hooks 已設定`, `${name} 的 hooks 不見了，執行 wall init 補回來`);
  }
  if (!installPrePush(repo.root)) console.log('· 專案已經有自己的 pre-push，所以手動 push 到主線時，不會先檢查有沒有等人同意的決定');
  const checks = findChecks(repo.root, config.check);
  console.log(`· 併回主線前會執行：${checks.map((c) => c.command).join('、') || '沒有（找不到測試或 build）'}`);
  if (login) {
    try {
      await sync(repo, config, { event: 'watch', scan: true, timeout: 10_000 });
      check(true, `已跟 ${config.server} 同步`, '');
    } catch (err) {
      check(false, '', `連不上 ${config.server}：${err instanceof Error ? err.message : err}`);
    }
  }
  const pid = watchPid(repo.root);
  console.log(`· 背景程式：${pid ? `執行中（pid ${pid}）` : '沒在跑，AI 工具打開後會自動啟動'}`);
  return good;
}

export function leave() {
  const repo = needRepo();
  const config = readConfig(repo.root);
  if (!config) throw new Stop('這個專案沒有接協作牆。');
  workspaceState(repo.root).remove('watch'); // 背景程式下一輪看到就會自己結束
  saveLogin(config.server, null);
  console.log('這台電腦已中斷連線，hooks 不會再有作用。也可以到協作牆把這台電腦移除。');
}

/** 使用者決定先不合併主線。只對目前這個主線版本有效。 */
export function allowStale() {
  const repo = needRepo();
  const main = mainRef(repo.root, readConfig(repo.root)?.base);
  if (!main) throw new Stop('找不到主線。');
  workspaceState(repo.root).write('allow-stale', main.sha);
  console.log('好，這次先不擋舊版本上的修改。之後合併時可能要處理衝突；主線再有更新就會恢復提醒。');
}
