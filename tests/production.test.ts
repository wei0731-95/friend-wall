// 正式環境的走法：真正的 postgres 連線（連到測試用的資料庫）和 GitHub 登入（連到假的 GitHub）。
import assert from 'node:assert/strict';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const listen = (s: http.Server | net.Server) => new Promise<number>((done) => s.listen(0, '127.0.0.1', () => done((s.address() as AddressInfo).port)));
let login = 'Amy', refuse = '';
const github = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(req.url === '/user' ? { login, id: 77 } : refuse ? { error: refuse } : { access_token: 't' }));
});
let pg: PGlite, socket: PGLiteSocketServer, api: typeof import('../web/lib/api.ts');

before(async () => {
  const base = `http://127.0.0.1:${await listen(github)}`;
  const probe = net.createServer();
  const port = await listen(probe);
  await new Promise((done) => probe.close(done));
  pg = await PGlite.create();
  socket = new PGLiteSocketServer({ db: pg, port, host: '127.0.0.1', maxConnections: 5 });
  await socket.start();
  Object.assign(process.env, {
    DATABASE_URL: `postgres://postgres:postgres@127.0.0.1:${port}/postgres?sslmode=disable`,
    WALL_OWNER: 'amy', WALL_SECRET: 'x'.repeat(40), GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 'sec', GITHUB_BASE_URL: base, GITHUB_API_URL: base,
  });
  api = await import('../web/lib/api.ts');
});
after(async () => {
  await (await api.getDb()).close();
  await socket.stop();
  await pg.close();
  github.close();
});

async function call(method: string, url: string, opts: { cookie?: string; body?: unknown; token?: string } = {}) {
  const headers: Record<string, string> = { host: 'wall.test', 'x-forwarded-host': 'wall.test', 'x-forwarded-proto': 'https', origin: 'https://wall.test' };
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const res = await api.handleApi(new Request(`http://internal${url}`, { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined }));
  const text = await res.text();
  return { status: res.status, to: res.headers.get('location'), cookies: res.headers.getSetCookie(), data: text ? JSON.parse(text) : null };
}
async function signIn(next = '') {
  const first = await call('GET', `/api/auth/login${next && `?next=${encodeURIComponent(next)}`}`);
  const url = new URL(first.to!);
  const jar = first.cookies[0].split(';')[0];
  const back = await call('GET', `/api/auth/callback?code=x&state=${url.searchParams.get('state')}`, { cookie: jar });
  return { url, jar, back, session: back.cookies.find((c) => c.startsWith('wall_session=')) };
}

/** 在瀏覽器同意一台新電腦，拿到它的金鑰 */
async function connect(cookie: string): Promise<string> {
  const { code, secret } = (await call('POST', '/api/cli/connect', { body: { device: 'pc', repo: 'a/b' } })).data;
  await call('POST', '/api/connect', { cookie, body: { code, allow: true } });
  return (await call('POST', '/api/cli/connect/poll', { body: { secret } })).data.token;
}

test('GitHub 登入：不要求權限，名單上的人才進得來', async () => {
  const { url, jar, back, session } = await signIn();
  assert.equal(url.searchParams.get('scope'), null);
  assert.equal(url.searchParams.get('redirect_uri'), 'https://wall.test/api/auth/callback');
  assert.equal(back.to, 'https://wall.test/');
  assert.match(session!, /HttpOnly; SameSite=Lax; Max-Age=\d+; Secure/);
  assert.equal((await call('GET', '/api/auth/callback?code=x&state=nope', { cookie: jar })).to, 'https://wall.test/?error=expired');
  login = 'stranger';
  const other = await signIn();
  assert.equal(other.back.to, 'https://wall.test/?error=not_member');
  assert.equal(other.session, undefined);
  login = 'Amy';
});

test('登入後回到連接的頁面，但不會被帶去別的網站', async () => {
  assert.equal((await signIn('/connect?code=ABCD-EFGH')).back.to, 'https://wall.test/connect?code=ABCD-EFGH');
  for (const bad of ['https://evil.example', '//evil.example', '/connect?code=x&to=//evil.example', '/api/auth/logout']) assert.equal((await signIn(bad)).back.to, 'https://wall.test/');
});

test('邀請連結：陌生人用 GitHub 登入後加入，只能用一次', async () => {
  const cookie = (await signIn()).session!.split(';')[0];
  const { url } = (await call('POST', '/api/invites', { cookie })).data;
  assert.match(url, /^https:\/\/wall\.test\/invite\?code=[A-Z2-9-]{24}$/);
  const link = url.replace('https://wall.test', '');
  login = 'Dana';
  assert.equal((await signIn('/invite?code=WRONG')).back.to, 'https://wall.test/?error=invite');
  const dana = await signIn(link);
  assert.equal(dana.back.to, 'https://wall.test/');
  assert.ok(dana.session);
  login = 'eve';
  assert.equal((await signIn(link)).back.to, 'https://wall.test/?error=invite');
  login = 'Amy';
  const { members } = (await call('GET', '/api/state', { cookie })).data;
  assert.deepEqual(members.map((m: any) => m.name), ['amy', 'Dana']);
  await call('DELETE', `/api/members/${members[1].id}`, { cookie });
});

test('GitHub 登入失敗時分得出是金鑰填錯還是暫時失敗', async () => {
  for (const [reason, shown] of [['incorrect_client_credentials', 'config'], ['redirect_uri_mismatch', 'config'], ['bad_verification_code', 'github']]) {
    refuse = reason;
    const { back, session } = await signIn();
    assert.equal(back.to, `https://wall.test/?error=${shown}`);
    assert.equal(session, undefined);
  }
  refuse = '';
});

test('正式環境不能用本機登入', async () => {
  assert.equal((await call('POST', '/api/auth/local', { body: { name: 'hacker' } })).status, 403);
});

test('透過 postgres 連線登記、擋下、釋出、讀儀表', async () => {
  const cookie = (await signIn()).session!.split(';')[0];
  const [one, two] = [await connect(cookie), await connect(cookie)];
  assert.equal((await call('POST', '/api/cli/me', { token: one, body: {} })).data.email, '77+amy@users.noreply.github.com');
  const sync = (token: string, session: string, extra: object) =>
    call('POST', '/api/cli/sync', { token, body: { event: 'tool', session, tool: 'codex', workspace: session, branch: 'main', repo: 'a/b', ...extra } });
  const unit = { file: 'a.js', unit: 'S:login' };
  assert.equal((await sync(one, 's1', { check: [unit] })).data.decision, 'allow');
  assert.equal((await sync(one, 's1', { scan: { main: 'm1', units: [{ ...unit, hash: 'h1' }] } })).status, 200);
  const blocked = (await sync(two, 's2', { check: [unit] })).data;
  assert.equal(blocked.decision, 'deny');
  const claim = blocked.claims[0];
  assert.deepEqual([claim.hash, claim.main, claim.mine], ['h1', 'm1', false]);
  await sync(one, 's1', { scan: { main: 'm2', units: [] }, merged: [claim.id] });
  await sync(one, 's1', { event: 'stop' });
  const { data } = await call('GET', '/api/state', { cookie });
  assert.equal(data.me.login, 'amy');
  assert.equal(data.repo, 'a/b');
  assert.equal(data.avoided.total, 1);
  assert.ok(data.workers.some((w: any) => w.state === 'ready'));
  assert.equal((await sync(two, 's2', { check: [unit] })).data.decision, 'allow');
});

test('同一面牆的兩個專案互不影響', async () => {
  const cookie = (await signIn()).session!.split(';')[0];
  const token = await connect(cookie);
  const at = (repo: string, workspace: string, extra: object) =>
    call('POST', '/api/cli/sync', { token, body: { event: 'tool', session: 'same', tool: 'claude', workspace, branch: 'main', repo, ...extra } });
  const unit = { file: 'x.js', unit: 'S:go' };
  await at('team/one', 'w1', { scan: { main: 'm1', units: [{ ...unit, hash: 'h' }] } });
  assert.equal((await at('team/two', 'w2', { check: [unit] })).data.decision, 'allow'); // 檔名一樣，但不是同一個專案
  assert.equal((await at('Team/One', 'w3', { check: [unit] })).data.decision, 'deny'); // 大小寫不同還是同一個
  const all = (await call('GET', '/api/state', { cookie })).data.projects;
  assert.deepEqual(all.map((p: any) => [p.repo, p.mine]), [['a/b', true], ['team/one', true], ['team/two', true]]);
  const read = async (repo: string) => (await call('GET', `/api/state?project=${all.find((p: any) => p.repo === repo).id}`, { cookie })).data;
  assert.deepEqual([(await read('team/one')).avoided.total, (await read('team/two')).avoided.total], [1, 0]);
  await call('POST', `/api/tasks?project=${all[2].id}`, { cookie, body: { title: '只在第二個專案' } });
  assert.deepEqual([(await read('team/one')).board.length, (await read('team/two')).board.length], [1, 2]);
  const { data } = await call('DELETE', `/api/projects/${all[2].id}`, { cookie });
  assert.equal(data.projects.length, 2);
  await at('team/two', 'w2', {}); // 又有人開始做，就會回來
  assert.equal((await call('GET', '/api/state', { cookie })).data.projects.length, 3);
});

test('很多台電腦同時第一次接上同一個專案', async () => {
  const cookie = (await signIn()).session!.split(';')[0];
  const asked = await Promise.all(Array.from({ length: 6 }, async () => (await call('POST', '/api/cli/connect', { body: { device: 'pc', repo: 'team/new' } })).data));
  await Promise.all(asked.map(({ code }) => call('POST', '/api/connect', { cookie, body: { code, allow: true } })));
  const got = await Promise.all(asked.map(({ secret }) => call('POST', '/api/cli/connect/poll', { body: { secret } })));
  assert.ok(got.every((r) => r.data.token));
  const { projects } = (await call('GET', '/api/state', { cookie })).data;
  assert.equal(projects.filter((p: any) => p.repo === 'team/new').length, 1);
});

test('同時湧入很多請求也只有一個人登記成功', async () => {
  const cookie = (await signIn()).session!.split(';')[0];
  const token = await connect(cookie);
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    call('POST', '/api/cli/sync', { token, body: { event: 'tool', session: `r${i}`, tool: 'claude', workspace: `r${i}`, branch: 'main', repo: 'a/b', check: [{ file: 'race.js', unit: '*' }] } })));
  assert.equal(results.filter((r) => r.data.decision === 'allow').length, 1);
});

test('缺少環境變數時說明缺哪些', async () => {
  delete process.env.GITHUB_CLIENT_ID;
  const res = await call('GET', '/api/state');
  assert.equal(res.status, 503);
  assert.match(res.data.error, /GITHUB_CLIENT_ID/);
});

test('連線字串沒寫 sslmode 時要求加密', async () => {
  let first = '';
  const server = net.createServer((s) => s.once('data', (d) => { first = d.toString('hex'); s.end('N'); }).on('error', () => {}));
  const port = await listen(server);
  const { openDb } = await import('../web/lib/db.ts');
  await assert.rejects(openDb({ url: `postgres://u:p@127.0.0.1:${port}/x` }));
  server.close();
  assert.equal(first, '0000000804d2162f'); // Postgres 的 SSLRequest：帳號密碼送出前先要求加密
});
