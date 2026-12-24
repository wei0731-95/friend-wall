// 模擬一個小團隊：一個遠端 repo、每人一份 clone、各自的 ~/.wall，走真正的 hooks 指令。
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { getDb, handleApi } from '../web/lib/api.ts';
import { installScript } from '../web/lib/install.ts';
import type { State } from '../web/lib/service.ts';

const temps: string[] = [];
export const temp = (name: string) => {
  temps.push(mkdtempSync(path.join(os.tmpdir(), `wall-${name}-`)));
  return temps.at(-1)!;
};
process.on('exit', () => {
  for (const dir of temps) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // 背景程式可能還抓著，留給系統清
    }
  }
});
const windows = process.platform === 'win32';
export const bin = process.env.WALL_BIN ?? path.resolve(import.meta.dirname, '..', process.env.CARGO_TARGET_DIR ?? 'cli/target', 'debug', windows ? 'wall.exe' : 'wall');
if (!existsSync(bin)) throw new Error(`找不到 ${bin}，先執行 npm run build:cli`);
process.env.WALL_CLI_VERSION ??= ''; // 測試時不要自動更新
export const downloads: Record<string, () => Buffer> = {};
downloads[`/bin/wall-${windows ? 'windows' : process.platform === 'darwin' ? 'mac' : 'linux'}-${process.arch}.gz`] = () => gzipSync(readFileSync(bin), { level: 1 });

export async function startServer() {
  process.env.WALL_DATA_DIR ??= temp('data');
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const request = new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers: req.headers as any, body: body.length ? body : undefined });
    const { pathname } = new URL(request.url);
    const script = pathname.match(/^\/install\.(sh|ps1)$/)?.[1] as 'sh' | 'ps1' | undefined;
    const response = script ? installScript(request, script) : downloads[pathname] ? new Response(new Uint8Array(downloads[pathname]())) : await handleApi(request);
    response.headers.forEach((v, k) => k !== 'set-cookie' && res.setHeader(k, v));
    const cookies = response.headers.getSetCookie();
    if (cookies.length) res.setHeader('set-cookie', cookies);
    res.statusCode = response.status;
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    pause: () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }),
    resume: () => new Promise<void>((done) => server.listen(Number(new URL(url).port), '127.0.0.1', done)),
    async close() {
      server.close();
      server.closeAllConnections();
      await (await getDb()).close();
    },
  };
}

export function sh(cwd: string, command: string, args: string[], env: Record<string, string> = {}) {
  const res = spawnSync(command, args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`${command} ${args.join(' ')} 失敗：${res.stderr || res.stdout}`);
  return res.stdout.trim();
}

/** 非同步執行：伺服器在同一個程序裡，不能用 spawnSync 卡住它。args 是 null 就當成使用者在終端機打的一整行。 */
export function run(cwd: string, command: string, args: string[] | null, env: Record<string, string>, input = '', watch?: (out: string) => void) {
  return new Promise<{ code: number; out: string; err: string }>((done) => {
    const child = spawn(command, args ?? [], { cwd, env: { ...process.env, ...env }, windowsHide: true, shell: !args });
    let [out, err] = ['', ''];
    child.stdout.on('data', (d) => { out += d; watch?.(out); });
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => done({ code: code ?? -1, out, err }));
    child.stdin.on('error', () => {}); // 有些指令不讀輸入就結束了
    child.stdin.end(input);
  });
}

export class Web {
  url: string;
  cookie = '';
  /** 網頁上選的專案 */
  project: number | null = null;
  constructor(url: string) {
    this.url = url;
  }
  async call(method: string, route: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(`${this.url}/api/${route}${this.project ? `${route.includes('?') ? '&' : '?'}project=${this.project}` : ''}`, {
      method, redirect: 'manual', headers: { origin: this.url, cookie: this.cookie, ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie()) this.cookie = c.split(';')[0];
    const text = await res.text();
    return { status: res.status, headers: res.headers, data: text ? JSON.parse(text) : null };
  }
  async login(name: string) {
    await this.call('POST', 'auth/local', { name });
    return this;
  }
  state = async (): Promise<State> => (await this.call('GET', 'state')).data;
}

export type HookResult = { deny: string | null; context: string | null; message: string | null };

let calls = 0;
export class Person {
  name: string;
  dir: string;
  env: Record<string, string>;
  tool: 'claude' | 'codex';
  session = 's1';
  constructor(name: string, dir: string, tool: 'claude' | 'codex') {
    this.name = name;
    this.dir = dir;
    this.tool = tool;
    this.env = { WALL_HOME: temp(`home-${name}`), WALL_NO_WATCH: '1', WALL_NO_BROWSER: '1' };
  }
  git = (...args: string[]) => sh(this.dir, 'git', args);
  file = (name: string) => path.join(this.dir, name);
  read = (name: string) => readFileSync(this.file(name), 'utf8');
  write(name: string, text: string) {
    mkdirSync(path.dirname(this.file(name)), { recursive: true });
    writeFileSync(this.file(name), text);
  }
  wall = (...args: string[]) => run(this.dir, bin, args, this.env);
  /** 執行連接，並在「瀏覽器」按下連接。 */
  connect = (web: Web, ...args: string[]) => approving(web, (watch) => run(this.dir, bin, ['connect', web.url, ...args], this.env, '', watch));
  /** 設定檔裡真正的那一行指令 */
  #line = '';
  get line() {
    const file = { claude: '.claude/settings.json', codex: '.codex/hooks.json' }[this.tool];
    return (this.#line ||= JSON.parse(this.read(file)).hooks.Stop.at(-1).hooks[0].command as string);
  }

  async hook(event: string, extra: Record<string, unknown> = {}): Promise<HookResult> {
    const payload = { session_id: `${this.name}-${this.session}`, cwd: this.dir, hook_event_name: event, ...extra };
    const res = await run(this.dir, this.line, null, this.env, JSON.stringify(payload));
    if (res.code !== 0 || res.err) throw new Error(`hook ${event} 失敗：${res.code} ${res.err}`);
    const data = res.out ? JSON.parse(res.out) : {};
    const h = data.hookSpecificOutput ?? {};
    return { deny: h.permissionDecision === 'deny' ? h.permissionDecisionReason : null, context: h.additionalContext ?? null, message: data.systemMessage ?? null };
  }
  prompt = () => this.hook('UserPromptSubmit', { prompt: '不該外流的提示內容' });
  stop = () => this.hook('Stop');

  /** 像 AI 一樣改檔：先過 PreToolUse，被擋就不寫；寫完再跑 PostToolUse。 */
  async edit(file: string, from: string, to: string) {
    const text = this.read(file).replaceAll('\r\n', '\n');
    if (!text.includes(from)) throw new Error(`${file} 裡找不到 ${from}`);
    const call = this.tool === 'claude'
      ? { tool_name: 'Edit', tool_input: { file_path: this.file(file), old_string: from, new_string: to } }
      : { tool_name: 'apply_patch', tool_input: { command: `*** Begin Patch\n*** Update File: ${this.file(file)}\n@@\n${from.split('\n').map((l) => `-${l}`).join('\n')}\n${to.split('\n').map((l) => `+${l}`).join('\n')}\n*** End Patch` } };
    const pre = await this.hook('PreToolUse', call);
    if (pre.deny) return { ...pre, after: null };
    this.write(file, text.replace(from, () => to));
    const post = await this.hook('PostToolUse', call);
    return { ...pre, after: post.context };
  }
  /** 執行一個指令並回報成功或失敗，跟兩種 AI 工具真實的行為一樣：Codex 失敗時只有「執行前」。 */
  async command(command: string, ok: boolean, output = '') {
    const call = { tool_name: 'Bash', tool_input: { command }, tool_use_id: `call-${++calls}` };
    const pre = this.tool === 'codex' ? await this.hook('PreToolUse', call) : null;
    if (pre?.deny) return pre;
    if (ok) return this.hook('PostToolUse', { ...call, tool_response: this.tool === 'codex' ? output : { stdout: output, stderr: '' } });
    return this.tool === 'codex' ? pre! : this.hook('PostToolUseFailure', { ...call, error: 'Exit code 1' });
  }
  /** AI 執行 git wall 的指令。家目錄故意指到不存在的地方，像在沙盒裡一樣。 */
  say = (...args: string[]) =>
    this.shell(`git wall ${args[0]} …`, async () => {
      const res = await run(this.dir, 'git', ['wall', ...args], { WALL_HOME: path.join(this.env.WALL_HOME, 'none') });
      if (res.code !== 0) throw new Error(`git wall ${args[0]} 失敗：${res.err}`);
    });
  start = (...args: string[]) => this.say('start', ...args);
  /** 用終端機指令做事，之後才跑 PostToolUse。 */
  async shell(command: string, action: () => unknown) {
    await action();
    return this.hook('PostToolUse', { tool_name: 'Bash', tool_input: { command } });
  }
}

/** 等小程式印出代碼，就用這個人的瀏覽器按「連接」。 */
export function approving<T>(web: Web, go: (watch: (out: string) => void) => T, allow = true): T {
  let code: string | undefined;
  return go((out) => {
    if (code || !(code = out.match(/connect\?code=([A-Z2-9-]+)/)?.[1])) return;
    void web.call('POST', 'connect', { code, allow });
  });
}

const APP = `export function login(user) {
  return user === 'a';
}

export function logout() {
  return true;
}
`;

export async function makeTeam(url: string, people: [string, 'claude' | 'codex'][] = [['amy', 'claude'], ['ben', 'codex']]) {
  const origin = path.join(temp('origin'), 'app.git');
  mkdirSync(origin);
  sh(origin, 'git', ['init', '-q', '--bare', '-b', 'main']);
  const team: Person[] = [];
  const webs: Web[] = [];
  for (const [name, tool] of people) {
    const dir = path.join(temp(name), 'app');
    sh(path.dirname(dir), 'git', ['clone', '-q', '-c', 'core.autocrlf=false', origin, dir]);
    const p = new Person(name, dir, tool);
    p.git('config', 'user.name', name);
    p.git('config', 'user.email', `${name}@example.invalid`);
    if (!team.length) {
      p.git('checkout', '-q', '-b', 'main');
      p.write('src/auth.js', APP);
      p.write('src/style.css', 'a {\n  color: red;\n}\n\nb {\n  color: blue;\n}\n');
      p.git('add', '-A');
      p.git('commit', '-qm', 'init');
      p.git('push', '-q', '-u', 'origin', 'main');
      p.git('remote', 'set-head', 'origin', 'main');
    }
    const web = await new Web(url).login(name);
    const done = await p.connect(web, '--name', `${name} 的電腦`);
    if (done.code !== 0) throw new Error(done.err || done.out);
    web.project = (await web.state()).project;
    team.push(p);
    webs.push(web);
  }
  return { team, webs, origin };
}

/** 後來才加入的朋友：clone 之後只要連接，專案設定已經在裡面。 */
export async function joinTeam(url: string, team: { origin: string }, name: string, tool: 'claude' | 'codex') {
  const dir = path.join(temp(name), 'app');
  sh(path.dirname(dir), 'git', ['clone', '-q', '-c', 'core.autocrlf=false', team.origin, dir]);
  const p = new Person(name, dir, tool);
  const done = await p.connect(await new Web(url).login(name));
  if (done.code !== 0) throw new Error(done.err || done.out);
  return p;
}

/** 有測試指令的專案，背景程式每 2 秒跑一次。檢查時會改到鎖定檔，跟 cargo test 一樣。 */
export async function makeMergeTeam(url: string) {
  process.env.WALL_WATCH_SECONDS = '2';
  const made = await makeTeam(url);
  const [amy] = made.team;
  amy.write('package.json', JSON.stringify({ scripts: { test: 'node check.js' } }));
  amy.write('check.js', `const fs = require('fs');
const text = fs.readFileSync('src/auth.js', 'utf8');
if (text.includes('BROKEN')) { console.error('1 failing'); process.exit(1); }
fs.writeFileSync('Cargo.lock', String(text.length + fs.readFileSync('src/style.css').length));
`);
  amy.git('add', '-A');
  amy.git('commit', '-qm', '測試');
  amy.git('push', '-q');
  return made;
}

export async function until<T>(what: string, get: () => Promise<T> | T, seconds = 25): Promise<NonNullable<T>> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise((done) => setTimeout(done, 300))) {
    try {
      const got = await get();
      if (got) return got;
    } catch {
      // 檔案還沒出現
    }
  }
  throw new Error(`等不到：${what}`);
}
/** GitHub 主線上的檔案內容 */
export const onMain = (p: Person, file: string) => {
  p.git('fetch', '-q');
  return p.git('show', `origin/main:${file}`);
};
