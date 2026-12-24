import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { makeTeam, run, startServer, type Person, type Web } from './harness.ts';

let server: Awaited<ReturnType<typeof startServer>>;
let amy: Person, ben: Person, web: Web;
before(async () => {
  server = await startServer();
  const t = await makeTeam(server.url);
  [amy, ben] = t.team;
  web = t.webs[0];
});
after(async () => {
  for (const p of [amy, ben]) await p.wall('leave');
  await new Promise((r) => setTimeout(r, 2500)); // 等背景程式自己結束
  await server.close();
});

const until = async (what: string, ok: () => Promise<boolean>, seconds = 15) => {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise((r) => setTimeout(r, 300))) if (await ok()) return;
  assert.fail(`${seconds} 秒內沒有等到：${what}`);
};
const worker = async (who: string) => (await web.state()).workers.find((w) => w.who === who);

test('背景程式不會讓呼叫它的程式卡住不結束', async () => {
  // 像 codex exec 一樣，中間那層會把自己的輸出也傳給子程式。Windows 上 Node 不會這樣，所以用 cmd。
  const env = { ...ben.env, WALL_NO_WATCH: '', WALL_WATCH_SECONDS: '1' };
  ben.write('.wall/local/in.json', JSON.stringify({ session_id: 'bg', cwd: ben.dir, hook_event_name: 'UserPromptSubmit' }));
  const line = 'node .wall/run.mjs hook codex < .wall/local/in.json > .wall/local/out.txt';
  const [shell, args] = process.platform === 'win32' ? ['cmd', ['/d', '/c', line.replaceAll('/local/', '\\local\\')]] : ['sh', ['-c', line]];
  const start = Date.now();
  const done = run(ben.dir, shell as string, args as string[], env);
  const late = new Promise((r) => setTimeout(r, 10_000, 'late'));
  assert.notEqual(await Promise.race([done, late]), 'late', '輸出一直沒有關閉');
  assert.ok(Date.now() - start < 10_000);
  await until('背景程式啟動', async () => /執行中/.test((await ben.wall('status')).out));
});

test('沒有 AI 在動時，手動修改也會被背景程式登記', async () => {
  ben.write('src/auth.js', ben.read('src/auth.js').replace('return true', 'return 1'));
  await until('logout() 出現', async () => (await worker('ben'))?.files[0]?.units[0]?.label === 'logout()');
});

test('對方在 GitHub 上併回後，不用任何人動作就變成可以繼續', async () => {
  assert.match((await amy.edit('src/auth.js', 'return true', 'return 2')).deny!, /logout\(\)/);
  await amy.stop();
  assert.equal((await worker('amy'))!.state, 'blocked');
  ben.git('commit', '-qam', 'logout');
  ben.git('push', '-q');
  await until('amy 可以繼續', async () => (await worker('amy'))?.state === 'ready');
});
