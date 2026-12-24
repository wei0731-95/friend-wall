import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { baseUrl, cookie, dataDir, githubLogin, githubLoginUrl, isLocal, isLoopback, missingConfig, readCookie, safeNext, sign, verify } from './auth.ts';
import * as cards from './cards.ts';
import { markRead } from './away.ts';
import { openDb, type Db, type Row } from './db.ts';
import * as wall from './service.ts';
import { askUndo, dropUndo } from './undo.ts';

const SESSION = 'wall_session';
const STATE = 'wall_state';
const MONTH = 60 * 60 * 24 * 30;

// 開發模式會重新載入模組，連線放在 globalThis 才不會重複開。
const shared = globalThis as { __wallDb?: Promise<Db> };
export function getDb(): Promise<Db> {
  shared.__wallDb ??= openDb(isLocal() ? { dir: path.join(dataDir(), 'pg') } : { url: process.env.DATABASE_URL })
    .then(async (db) => {
      if (process.env.WALL_OWNER) await wall.addMember(db, process.env.WALL_OWNER);
      return db;
    })
    .catch((err) => {
      shared.__wallDb = undefined;
      throw err;
    });
  return shared.__wallDb;
}

export async function currentMember(req: Request, db: Db): Promise<Row | null> {
  const id = Number(verify(readCookie(req, SESSION)));
  return id ? wall.findMember(db, { id }) : null;
}

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });
const redirect = (to: string, cookies: string[] = []) => {
  const headers = new Headers({ location: to, 'cache-control': 'no-store' });
  for (const c of cookies) headers.append('set-cookie', c);
  return new Response(null, { status: 302, headers });
};

async function readBody(req: Request): Promise<any> {
  const text = await req.text();
  if (text.length > 2_000_000) throw new wall.UserError('內容太大', 413);
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new wall.UserError('不是有效的 JSON');
  }
}

export async function handleApi(req: Request): Promise<Response> {
  try {
    return await route(req);
  } catch (err) {
    if (err instanceof wall.UserError) return json({ error: err.message }, err.status);
    console.error(err);
    return json({ error: '伺服器出錯了，請看伺服器紀錄' }, 500);
  }
}

async function route(req: Request): Promise<Response> {
  const { pathname, searchParams } = new URL(req.url);
  const parts = pathname.replace(/^\/api\//, '').split('/');
  const key = `${req.method} ${parts.map((p) => (/^\d+$/.test(p) ? ':id' : p)).join('/')}`;
  const id = Number(parts.find((p) => /^\d+$/.test(p)));

  const missing = missingConfig();
  if (missing.length) throw new wall.UserError(`伺服器還沒設定好，缺少：${missing.join('、')}`, 503);
  const db = await getDb();

  // ── 電腦上的小程式 ──
  if (parts[0] === 'cli') {
    if (key === 'POST cli/connect') {
      const body = await readBody(req);
      return json(await wall.askConnect(db, body.device, body.repo));
    }
    if (key === 'POST cli/connect/poll') return json(await wall.takeConnect(db, (await readBody(req)).secret));
    const device = await wall.findDevice(db, (req.headers.get('authorization') ?? '').replace(/^Bearer /, ''));
    if (!device) throw new wall.UserError('這台電腦還沒連線，或已經被移除。請在專案資料夾執行 git wall connect。', 401);
    if (key === 'POST cli/sync') return json(await wall.sync(db, device, await readBody(req)));
    if (key === 'POST cli/me') return json(await wall.whoIs(db, device));
    if (key === 'POST cli/leave') {
      await wall.revokeDevice(db, device.id, device.member_id);
      return json({ ok: true });
    }
    throw new wall.UserError('找不到', 404);
  }

  // ── 登入 ──
  const base = baseUrl(req);
  const secure = base.startsWith('https:');
  const callback = `${base}/api/auth/callback`;
  if (key === 'GET auth/login' && !isLocal()) {
    const state = randomBytes(16).toString('hex');
    return redirect(githubLoginUrl(state, callback), [cookie(STATE, sign(`${state}|${safeNext(searchParams.get('next'))}`, 600), 600, secure)]);
  }
  if (key === 'GET auth/callback' && !isLocal()) {
    const [state, to] = verify(readCookie(req, STATE))?.split('|') ?? [];
    const clear = cookie(STATE, '', 0, secure);
    if (!state || state !== searchParams.get('state')) return redirect(`${base}/?error=expired`, [clear]);
    const result = await githubLogin(searchParams.get('code') ?? '', callback);
    if ('error' in result) return redirect(`${base}/?error=${result.error}`, [clear]);
    const next = safeNext(to);
    const invite = next.match(/^\/invite\?code=(.+)/)?.[1];
    let member = await wall.findMember(db, { login: result.login });
    if (!member && invite && (await wall.acceptInvite(db, invite, result.login))) member = await wall.findMember(db, { login: result.login });
    if (!member) return redirect(`${base}/?error=${invite ? 'invite' : 'not_member'}`, [clear]);
    if (Number.isSafeInteger(result.id)) await wall.rememberGithub(db, member.id, result.id);
    return redirect(base + (invite ? '/' : next), [clear, cookie(SESSION, sign(String(member.id), MONTH), MONTH, secure)]);
  }

  // 改資料的請求必須來自這個網站本身。
  if (req.method !== 'GET') {
    const origin = req.headers.get('origin');
    if (!origin || new URL(origin).host !== new URL(base).host) throw new wall.UserError('來源不符', 403);
  }
  if (key === 'POST auth/local') {
    if (!isLocal() || !isLoopback(req)) throw new wall.UserError('只有在自己電腦試用時才能這樣登入', 403);
    const { name } = await readBody(req);
    await wall.addMember(db, name);
    const member = await wall.findMember(db, { login: String(name).trim().replace(/^@/, '') });
    return json({ ok: true }, 200, { 'set-cookie': cookie(SESSION, sign(String(member!.id), MONTH), MONTH, secure) });
  }
  if (key === 'POST auth/logout') return json({ ok: true }, 200, { 'set-cookie': cookie(SESSION, '', 0, secure) });

  // ── 儀表 ──
  const me = await currentMember(req, db);
  if (!me) throw new wall.UserError('請先登入', 401);
  const project = Number(searchParams.get('project')) || null;
  const needProject = () => {
    if (!project) throw new wall.UserError('請先選一個專案');
    return project;
  };
  switch (key) {
    case 'GET state':
      break;
    case 'POST tasks':
      await wall.addTodo(db, needProject(), (await readBody(req)).title);
      break;
    case 'PATCH tasks/:id':
      await wall.moveTask(db, id, (await readBody(req)).status);
      break;
    case 'POST tasks/:id/merge':
    case 'DELETE tasks/:id/merge':
      await wall.setMerge(db, id, me, req.method === 'POST');
      break;
    case 'POST tasks/:id/message':
      await wall.leaveMessage(db, id, me, (await readBody(req)).text);
      break;
    case 'POST tasks/:id/undo':
      await askUndo(db, id, me, (await readBody(req)).back === true);
      break;
    case 'DELETE tasks/:id/undo':
      await dropUndo(db, id);
      break;
    case 'POST away/read':
      await markRead(db, me, needProject());
      break;
    case 'POST cards':
      await cards.createPlan(db, me, needProject(), await readBody(req));
      break;
    case 'PATCH cards/:id':
      await cards.editPlan(db, me, id, await readBody(req));
      break;
    case 'POST cards/:id/vote':
      await cards.vote(db, me, id, await readBody(req));
      break;
    case 'POST cards/:id/help':
      await cards.claimHelp(db, me, id);
      break;
    case 'POST cards/:id/close':
      await cards.resolveCard(db, me, id, await readBody(req));
      break;
    case 'POST blocks/:id/swap':
      await cards.askSwap(db, me, id, await readBody(req));
      break;
    case 'POST claims/:id/release':
      await wall.releaseClaim(db, id, me);
      break;
    case 'POST members':
      await wall.addMember(db, (await readBody(req)).login);
      break;
    case 'DELETE members/:id':
      await wall.removeMember(db, id, me);
      break;
    case 'DELETE devices/:id':
      await wall.revokeDevice(db, id, me.id);
      break;
    case 'DELETE projects/:id':
      await wall.hideProject(db, id);
      break;
    case 'POST invites':
      return json({ url: `${base}/invite?code=${await wall.createInvite(db, me)}` });
    case 'GET connect':
      return json(await wall.readConnect(db, searchParams.get('code')));
    case 'POST connect': {
      const body = await readBody(req);
      await wall.answerConnect(db, me, body.code, body.allow === true);
      return json({ ok: true });
    }
    default:
      throw new wall.UserError('找不到', 404);
  }
  return json(await wall.readState(db, me, project, searchParams.has('look')));
}
