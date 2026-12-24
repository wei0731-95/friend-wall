import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const home = () => process.env.WALL_HOME || path.join(os.homedir(), '.wall');

export function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** 先寫到旁邊再換上去，兩個程式同時寫也不會留下半個檔案。 */
export function writeJson(file: string, data: unknown, mode?: number) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { mode });
  for (let tries = 0; ; tries++) {
    try {
      return renameSync(temp, file);
    } catch (err) {
      // Windows 上別的程式剛好在讀時會失敗，稍等再試。
      if (tries >= 5) {
        rmSync(temp, { force: true });
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

export const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** check：併回主線前要跑的指令，不寫就自動找 */
export type Config = { server: string; repo: string; base?: string; check?: string };
export const configFile = (root: string) => path.join(root, '.wall', 'config.json');
export function readConfig(root: string): Config | null {
  const config = readJson<Config>(configFile(root));
  return config?.server ? { ...config, server: config.server.replace(/\/+$/, '') } : null;
}

type Credentials = Record<string, { token: string; name: string }>;
const credentialsFile = () => path.join(home(), 'credentials.json');
export const readLogin = (server: string) => readJson<Credentials>(credentialsFile())?.[server] ?? null;
export function saveLogin(server: string, login: { token: string; name: string } | null) {
  const all = readJson<Credentials>(credentialsFile()) ?? {};
  if (login) all[server] = login;
  else delete all[server];
  writeJson(credentialsFile(), all, 0o600);
}

export const workspaceId = (root: string) =>
  createHash('sha256').update(process.platform === 'win32' ? root.toLowerCase() : root).digest('hex').slice(0, 16);

/** 每個工作目錄自己的暫存狀態，刪掉也沒關係。 */
export function workspaceState(root: string) {
  const dir = path.join(home(), 'state', workspaceId(root));
  const file = (name: string) => path.join(dir, name);
  return {
    dir,
    read: <T>(name: string) => readJson<T>(file(`${name}.json`)),
    write: (name: string, data: unknown) => writeJson(file(`${name}.json`), data),
    remove: (name: string) => rmSync(file(`${name}.json`), { force: true }),
    /** 記下某件事剛發生過 */
    touch(name: string) {
      mkdirSync(dir, { recursive: true });
      if (!existsSync(file(name))) writeFileSync(file(name), '');
      utimesSync(file(name), new Date(), new Date());
    },
    /** 距離上次發生過了幾秒 */
    age(name: string): number {
      try {
        return (Date.now() - statSync(file(name)).mtimeMs) / 1000;
      } catch {
        return Infinity;
      }
    },
  };
}

export function log(message: string) {
  try {
    const file = path.join(home(), 'wall.log');
    mkdirSync(home(), { recursive: true });
    if (existsSync(file) && statSync(file).size > 1_000_000) renameSync(file, `${file}.old`);
    appendFileSync(file, `${new Date().toISOString()} ${message}\n`);
  } catch {
    // 寫不了紀錄不該影響使用者的工作
  }
}
