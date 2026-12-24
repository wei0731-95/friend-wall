import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { readJson } from './state.ts';

/** cwd 相對於專案根目錄 */
export type Check = { command: string; cwd: string };

const has = (dir: string, ...names: string[]) => names.some((n) => existsSync(path.join(dir, n)));
const read = (file: string) => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};

export function packageManager(dir: string): string {
  if (has(dir, 'pnpm-lock.yaml')) return 'pnpm';
  if (has(dir, 'yarn.lock')) return 'yarn';
  if (has(dir, 'bun.lock', 'bun.lockb')) return 'bun';
  return 'npm';
}

function checksIn(root: string, cwd: string): Check[] {
  const dir = path.join(root, cwd);
  const out: Check[] = [];
  if (has(dir, 'Cargo.toml')) out.push({ command: 'cargo test', cwd });
  const scripts = readJson<{ scripts?: Record<string, string> }>(path.join(dir, 'package.json'))?.scripts ?? {};
  const npm = packageManager(dir);
  // npm init 預設的 test 只會印錯誤，不算有測試。
  if (scripts.test && !/no test specified/.test(scripts.test)) out.push({ command: `${npm} run test`, cwd });
  else if (scripts.build) out.push({ command: `${npm} run build`, cwd });
  if (has(dir, 'pyproject.toml', 'requirements.txt', 'pytest.ini', 'conftest.py', 'setup.py', 'Pipfile')) {
    const venv = ['.venv/Scripts/python.exe', 'venv/Scripts/python.exe', '.venv/bin/python', 'venv/bin/python'].find((p) => has(dir, p));
    const python = venv ? `"${path.join(dir, venv)}"` : has(dir, 'uv.lock') ? 'uv run python' : process.platform === 'win32' ? 'python' : 'python3';
    const pytest = has(dir, 'pytest.ini', 'conftest.py', 'tests/conftest.py') || /pytest/.test(read(path.join(dir, 'pyproject.toml')) + read(path.join(dir, 'requirements.txt')) + read(path.join(dir, 'requirements-dev.txt')));
    const tests = readdirSync(dir).some((f) => /^test_.*\.py$/.test(f)) || (has(dir, 'tests') && readdirSync(path.join(dir, 'tests')).some((f) => /^test_.*\.py$|_test\.py$/.test(f)));
    if (pytest && tests) out.push({ command: `${python} -m pytest -q`, cwd });
    else if (tests) out.push({ command: `${python} -m unittest discover -s ${has(dir, 'tests') ? 'tests -t .' : '.'}`, cwd });
  }
  return out;
}

/** 專案自己的檢查：測試優先，沒有測試就 build。.wall/config.json 的 check 可以自己指定。 */
export function findChecks(root: string, custom?: string): Check[] {
  if (custom) return [{ command: custom, cwd: '' }];
  const top = checksIn(root, '');
  if (top.length) return top;
  // 前後端分資料夾的專案，往下找一層
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !['node_modules', 'target', 'dist', 'venv'].includes(d.name))
    .flatMap((d) => checksIn(root, d.name));
}

const TIMEOUT = 15 * 60_000;

/** 在專案裡執行一個指令，輸出寫到檔案。 */
export function runCommand(root: string, check: Check, logFile: string): Promise<boolean> {
  mkdirSync(path.dirname(logFile), { recursive: true });
  const log = createWriteStream(logFile, { flags: 'a' });
  log.write(`$ ${check.command}\n`);
  return new Promise((done) => {
    const child = spawn(check.command, {
      cwd: path.join(root, check.cwd), shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
      // CI=1 讓 vitest、jest 跑完就結束，不會停在監看模式。
      env: { ...process.env, CI: '1' },
    });
    const timer = setTimeout(() => {
      log.write('\n超過 15 分鐘，已停止。\n');
      if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      else try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* 已經結束了 */ }
    }, TIMEOUT);
    child.stdout.on('data', (d) => log.write(d));
    child.stderr.on('data', (d) => log.write(d));
    child.on('error', (err) => log.write(`${err.message}\n`));
    child.on('close', (code) => {
      clearTimeout(timer);
      log.end(`\n結束代碼 ${code}\n`, () => done(code === 0));
    });
  });
}
