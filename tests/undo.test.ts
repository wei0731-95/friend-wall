// 還原、加回來、你不在時發生的事。走真正的 git、檢查指令和背景程式。
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { getDb } from '../web/lib/api.ts';
import { makeMergeTeam, onMain as main, startServer, until, Web, type Person } from './harness.ts';

let server: Awaited<ReturnType<typeof startServer>>;
let amy: Person, ben: Person, webs: Web[];
before(async () => {
  server = await startServer();
  const made = await makeMergeTeam(server.url);
  [amy, ben] = made.team;
  webs = made.webs;
  await webs[0].call('GET', 'state?look=1'); // amy 看過一次，之後離開
  amy.env.WALL_NO_WATCH = '';
});
after(async () => {
  for (const p of [amy, ben]) await p.wall('leave');
  await server.close();
});

const board = async (title: string) => (await webs[0].state()).board.find((t) => t.title === title)!;
const undoOf = async (title: string) => (await board(title)).undo!;
const settled = (title: string, state: string) => until(`${title} 變成 ${state}`, async () => (await undoOf(title)).state === state);
async function mergeAs(p: Person, title: string, change: () => unknown, summary?: string) {
  p.session = title;
  await p.prompt();
  await p.start(title);
  await change();
  if (summary) await p.say('done', summary);
  await p.stop();
  const res = await p.wall('merge', '--now');
  assert.equal(res.code, 0, res.err);
}

test('做完的說明會出現在完成的任務上，也看得到可以還原', async () => {
  await mergeAs(ben, '登入改名字', () => ben.edit('src/auth.js', "  return user === 'a';", "  return user === 'ben';"), '登入現在只認 ben。\n打開登入頁輸入 ben 試試。');
  const task = await board('登入改名字');
  assert.equal(task.summary, '登入現在只認 ben。 打開登入頁輸入 ben 試試。');
  assert.match(ben.git('log', '-4', '--format=%B', 'origin/main'), /登入現在只認 ben/);
  assert.match(task.undo!.diff, /^[0-9a-f]{40}\.\.\.[0-9a-f]{40}$/);
  assert.equal(task.undo!.diff.slice(43), ben.git('rev-parse', 'origin/main'));
  assert.deepEqual([task.status, task.undo!.state, task.undo!.back, task.undo!.with, task.undo!.clash], ['done', 'ready', false, [], []]);
});

test('隊友在網頁按還原：後來的修改留著，按的人手上沒存好的檔案不動', async () => {
  await mergeAs(ben, '藍色改綠色', () => ben.edit('src/style.css', '  color: blue;', '  color: green;'));
  await amy.prompt();
  amy.write('notes.txt', '還沒存');
  await amy.stop(); // 背景程式開始跑
  const branch = amy.git('branch', '--show-current');
  assert.equal((await webs[0].call('POST', `tasks/${(await board('登入改名字')).id}/undo`, {})).status, 200);
  await settled('登入改名字', 'undone');
  assert.match(main(amy, 'src/auth.js'), /user === 'a'/);
  assert.match(main(amy, 'src/style.css'), /green/);
  assert.equal(amy.git('log', '-1', '--format=%s|%an', 'origin/main'), '還原：登入改名字|amy');
  assert.equal(amy.read('notes.txt'), '還沒存');
  assert.equal(amy.git('branch', '--show-current'), branch);
  assert.deepEqual(readdirSync(path.join(amy.env.WALL_HOME, 'undo')), []);
  assert.equal(amy.git('worktree', 'list').split('\n').length, 1);
  assert.equal((await undoOf('登入改名字')).who, 'amy');
});

test('還原過的可以加回來；跟 AI 說也可以', async () => {
  const { id } = await board('登入改名字');
  assert.equal((await webs[0].call('POST', `tasks/${id}/undo`, {})).status, 409); // 已經還原過了
  const told = await amy.say('undo', String(id), '--back');
  assert.match(told.context!, new RegExp(`開始加回來：任務 ${id}「登入改名字」`));
  await settled('登入改名字', 'ready');
  assert.match(main(amy, 'src/auth.js'), /user === 'ben'/);
  assert.match((await amy.say('undo', '9999')).context!, /找不到可以還原的任務/);
});

test('後來又有人改了同一個地方：不還原，說明原因；訊息可以收起來', async () => {
  await mergeAs(ben, '再改登入', () => ben.edit('src/auth.js', "  return user === 'ben';", "  return user === 'ben2';"));
  const { id } = await board('登入改名字');
  await webs[0].call('POST', `tasks/${id}/undo`, {});
  await settled('登入改名字', 'failed');
  assert.match((await undoOf('登入改名字')).note!, /後來又有人改了同一個地方（src\/auth\.js）.*還原任務『登入改名字』/);
  assert.match(main(amy, 'src/auth.js'), /ben2/);
  await webs[1].call('DELETE', `tasks/${id}/undo`);
  assert.equal((await undoOf('登入改名字')).state, 'ready');
});

test('還原後檢查沒過就不動主線', async () => {
  // 檢查改成「一定要有 ben2」，還原「再改登入」就會不過
  await mergeAs(ben, '檢查更嚴格', () => ben.shell('改檢查', () => ben.write('check.js', `${ben.read('check.js')}if (!text.includes('ben2')) { console.error('少了 ben2'); process.exit(1); }\n`)));
  const { id } = await board('再改登入');
  await webs[0].call('POST', `tasks/${id}/undo`, {});
  await settled('再改登入', 'failed');
  assert.match((await undoOf('再改登入')).note!, /還原之後檢查沒過（npm run test），所以沒有動主線/);
  assert.match(amy.read('.wall/local/undo.log'), /少了 ben2/);
  assert.match(main(amy, 'src/auth.js'), /ben2/);
  await webs[0].call('DELETE', `tasks/${id}/undo`);
});

test('正在改同一個地方的人會先被提醒；按之前就看得到', async () => {
  ben.session = '接著改樣式';
  await ben.prompt();
  await ben.start('接著改樣式');
  await ben.edit('src/style.css', '  color: green;', '  color: pink;');
  assert.deepEqual((await undoOf('藍色改綠色')).clash, ['ben 的 src/style.css']);
  // cat 還沒接上電腦，由有開著的電腦代做
  const cat = await new Web(server.url).login('cat');
  await cat.call('POST', `tasks/${(await board('藍色改綠色')).id}/undo`, {});
  await settled('藍色改綠色', 'undone');
  assert.match(main(amy, 'src/style.css'), /blue/);
  const { deny } = await ben.edit('src/style.css', '  color: pink;', '  color: gold;');
  assert.match(deny!, /cat 把 ben 的 Codex（藍色改綠色） 從主線還原了，動到你也在改的 src\/style\.css/);
});

test('離開超過半小時再回來，先看到這段時間的結果；按知道了就收起來', async () => {
  assert.equal((await webs[0].state()).away, null);
  await (await getDb()).tx((q) => q(`update wall.visits set seen_at = now() - interval '2 hours'`));
  const { data } = await webs[0].call('GET', 'state?look=1');
  const items = data.away.items.map((n: any) => `${n.kind}:${n.who}:${n.title}`);
  for (const want of ['merged:ben:登入改名字', 'undone:amy:登入改名字', 'restored:amy:登入改名字', 'undone:cat:藍色改綠色', 'joined:ben:']) assert.ok(items.includes(want), `${want} 不在 ${items}`);
  assert.match(data.away.items.find((n: any) => n.title === '登入改名字' && n.kind === 'merged').text, /只認 ben/);
  assert.ok((await webs[0].call('GET', 'state?look=1')).data.away, '沒按之前重新整理還在');
  assert.equal((await webs[0].call('POST', 'away/read')).data.away, null);
  assert.equal((await webs[0].call('GET', 'state?look=1')).data.away, null);
  assert.ok(existsSync(amy.file('notes.txt')));
});
