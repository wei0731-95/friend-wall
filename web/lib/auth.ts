import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** 沒設資料庫、也不在 Vercel 上，就是在自己電腦試用。 */
export const isLocal = () => !process.env.DATABASE_URL && !process.env.VERCEL;
export const dataDir = () => process.env.WALL_DATA_DIR || path.join(process.cwd(), '.data');

/** 正式環境還缺哪些設定。 */
export function missingConfig(): string[] {
  if (isLocal()) return [];
  return ['DATABASE_URL', 'WALL_SECRET', 'WALL_OWNER', 'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'].filter((k) => !process.env[k]);
}

let localSecret: string | undefined;
function secret(): string {
  if (process.env.WALL_SECRET) return process.env.WALL_SECRET;
  if (!isLocal()) throw new Error('缺少 WALL_SECRET');
  if (localSecret) return localSecret;
  const file = path.join(dataDir(), 'secret');
  if (!existsSync(file)) {
    mkdirSync(dataDir(), { recursive: true });
    writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600 });
  }
  return (localSecret = readFileSync(file, 'utf8'));
}

const mac = (text: string) => createHmac('sha256', secret()).update(text).digest('base64url');

export function sign(value: string, maxAgeSeconds: number): string {
  const body = `${value}.${Math.floor(Date.now() / 1000) + maxAgeSeconds}`;
  return `${body}.${mac(body)}`;
}

export function verify(token: string | undefined): string | null {
  const [, body, value, expires, sig] = token?.match(/^((.+)\.(\d+))\.([\w-]+)$/) ?? [];
  if (!body) return null;
  const a = Buffer.from(sig);
  const b = Buffer.from(mac(body));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return Number(expires) > Date.now() / 1000 ? value : null;
}

export function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get('cookie') ?? '').split(';')) {
    const at = part.indexOf('=');
    if (part.slice(0, at).trim() === name) return decodeURIComponent(part.slice(at + 1).trim());
  }
}

export function cookie(name: string, value: string, maxAge: number, secure: boolean): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

/** 使用者實際看到的網址。Vercel 會放在 forwarded 標頭裡。 */
export function baseUrl(req: Request): string {
  if (process.env.WALL_URL) return process.env.WALL_URL.replace(/\/+$/, '');
  const url = new URL(req.url);
  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host') ?? url.host;
  const proto = req.headers.get('x-forwarded-proto') ?? url.protocol.replace(':', '');
  return `${proto}://${host}`;
}

export const isLoopback = (req: Request) =>
  ['localhost', '127.0.0.1', '[::1]'].includes(new URL(`http://${req.headers.get('host') ?? 'x'}`).hostname);

/** 登入後可以直接回到的頁面，只限這個網站自己的這兩頁。 */
export const safeNext = (next: string | null) => (/^\/(connect|invite)\?code=[\w-]{1,40}$/.test(next ?? '') ? next! : '/');

const GITHUB = () => process.env.GITHUB_BASE_URL || 'https://github.com';
const GITHUB_API = () => process.env.GITHUB_API_URL || 'https://api.github.com';

/** 不要求任何權限，只確認「你是哪個 GitHub 帳號」。 */
export function githubLoginUrl(state: string, redirect: string): string {
  const url = new URL('/login/oauth/authorize', GITHUB());
  url.search = new URLSearchParams({ client_id: process.env.GITHUB_CLIENT_ID!.trim(), state, redirect_uri: redirect, allow_signup: 'false' }).toString();
  return url.href;
}

export async function githubLogin(code: string, redirect: string): Promise<{ login: string; id: number } | { error: 'config' | 'github' }> {
  const res = await fetch(new URL('/login/oauth/access_token', GITHUB()), {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: process.env.GITHUB_CLIENT_ID?.trim(), client_secret: process.env.GITHUB_CLIENT_SECRET?.trim(), code, redirect_uri: redirect }),
  });
  const { access_token: token, error } = (await res.json()) as { access_token?: string; error?: string };
  if (!token) {
    console.error(`GitHub 登入失敗：${error ?? res.status}`);
    return { error: error === 'incorrect_client_credentials' || error === 'redirect_uri_mismatch' ? 'config' : 'github' };
  }
  const user = await fetch(new URL('/user', GITHUB_API()), {
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'friend-wall' },
  });
  if (user.ok) {
    const { login, id } = (await user.json()) as { login: string; id: number };
    return { login, id };
  }
  console.error(`讀取 GitHub 帳號失敗：${user.status}`);
  return { error: 'github' };
}
