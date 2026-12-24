import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { joinTeam, makeTeam, startServer, type Person, type Web } from './harness.ts';

let server: Awaited<ReturnType<typeof startServer>>;
let amy: Person, ben: Person, web: Web, team: Awaited<ReturnType<typeof makeTeam>>;
before(async () => {
  server = await startServer();
  team = await makeTeam(server.url);
  [amy, ben] = team.team;
  web = team.webs[0];
});
after(() => server.close());

const makeTeamMate = () => joinTeam(server.url, team, 'cat', 'claude');
const worker = async (who: string) => (await web.state()).workers.find((w) => w.who === who);

test('開始任務後 5 秒內出現在儀表，而且不含提示內容', async () => {
  const start = Date.now();
  await amy.hook('SessionStart', { source: 'startup' });
  const { context } = await amy.prompt();
  assert.match(context!, /git wall start/);
  const state = await web.state();
  assert.ok(Date.now() - start < 5000);
  assert.equal(state.workers[0].who, 'amy');
  assert.equal(state.workers[0].state, 'working');
  assert.ok(!JSON.stringify(state).includes('不該外流'));
});

test('AI 登記任務名稱和打算改的檔案', async () => {
  const res = await amy.start('修正登入', '--files', 'src/auth.js');
  assert.equal(res.deny, null);
  const w = await worker('amy');
  assert.equal(w!.title, '修正登入');
  assert.deepEqual(w!.files, [{ file: 'src/auth.js', plan: true, units: [] }]);
});

test('只是打算改的檔案不擋人，但隊友會先知道', async () => {
  const { context } = await ben.prompt();
  assert.match(context!, /amy 的 Claude Code（修正登入）：打算改：src\/auth\.js/);
  assert.match(context!, /照常送出/);
});

test('A 正在改 login()，B 的 Codex 要改同一個函式時，寫入前被擋下', async () => {
  const mine = await amy.edit('src/auth.js', "user === 'a'", "user === 'amy'");
  assert.equal(mine.deny, null);
  const hit = await ben.edit('src/auth.js', "  return user === 'a';", "  return user === 'ben';");
  assert.match(hit.deny!, /src\/auth\.js 的 login\(\)：amy 的 Claude Code 已經改過、還沒併回主線（任務：修正登入）/);
  assert.match(ben.read('src/auth.js'), /user === 'a'/);
});

test('重試被擋很多次，只算避開一次', async () => {
  await ben.edit('src/auth.js', "  return user === 'a';", "  return user === 'ben2';");
  const { avoided } = await web.state();
  assert.equal(avoided.total, 1);
  assert.equal(avoided.days.at(-1)!.count, 1);
  assert.deepEqual([avoided.recent[0].blocked, avoided.recent[0].blocker, avoided.recent[0].label], ['ben', 'amy', 'login()']);
});

test('同一個檔案的不同函式，兩邊都能改，也都收到提醒', async () => {
  const other = await ben.edit('src/auth.js', '  return true;', '  return false;');
  assert.equal(other.deny, null);
  assert.match(`${other.context}${other.after}`, /amy 的 Claude Code（修正登入）/);
  const next = await amy.edit('src/auth.js', "'amy'", "'amy2'");
  assert.equal(next.deny, null);
  assert.match(`${next.context}${next.after}`, /ben 的 Codex 也在改 src\/auth\.js 的 logout\(\)/);
});

test('AI 停下後，儀表顯示在等誰', async () => {
  await ben.stop();
  const w = await worker('ben');
  assert.equal(w!.state, 'blocked');
  assert.deepEqual(w!.waitingFor.map(({ file, label, who }) => [file, label, who]), [['src/auth.js', 'login()', 'amy']]);
});

test('對話關掉後，還在等隊友的任務不會從儀表消失', async () => {
  const cat = await makeTeamMate();
  assert.match((await cat.edit('src/auth.js', "user === 'a'", "user === 'cat'")).deny!, /login\(\)/);
  await cat.hook('SessionEnd', { reason: 'other' });
  const w = await worker('cat');
  assert.equal(w!.state, 'offline');
  assert.equal(w!.waitingFor[0].who, 'amy');
});

test('A 用 squash 併回主線後，B 顯示可以繼續；舊分支會先被提醒合併', async () => {
  amy.git('checkout', '-q', '-b', 'fix-login');
  await amy.shell('git commit', () => amy.git('commit', '-qam', 'login'));
  await amy.stop();
  assert.equal((await worker('ben'))!.state, 'blocked', '只 commit 還沒併回，要繼續擋');

  // 像在 GitHub 上按 Squash and merge：主線多一個內容相同、但不同的 commit
  amy.git('checkout', '-q', 'main');
  amy.git('merge', '-q', '--squash', 'fix-login');
  amy.git('commit', '-qm', 'login (#1)');
  amy.git('push', '-q');
  amy.git('checkout', '-q', 'fix-login');
  await amy.shell('git push', () => {});
  await amy.stop();

  assert.equal((await worker('ben'))!.state, 'ready');
  assert.equal((await worker('cat'))!.state, 'ready', '對話已經關掉的人也要看到可以繼續');
  const { board } = await web.state();
  assert.equal(board.find((t) => t.title === '修正登入')!.status, 'done');

  const { context } = await ben.prompt();
  assert.match(context!, /amy 的 Claude Code（修正登入） 已經把 src\/auth\.js 的 login\(\) 併回主線，可以繼續了/);
  const stale = await ben.edit('src/auth.js', "  return user === 'a';", "  return user === 'ben';");
  assert.match(stale.deny!, /主線上這些地方已經有隊友的新版本.*src\/auth\.js 的 login\(\).*git merge origin\/main/s);
  assert.ok((await ben.edit('src/auth.js', "  return user === 'a';", "  return user === 'ben';")).deny, '重送一樣要擋');
  assert.equal((await ben.edit('src/auth.js', '  return false;', '  return 0;')).deny, null, '主線沒動到的地方照樣能改');
  ben.git('commit', '-qam', 'logout');
  ben.git('merge', '-q', '--no-edit', 'origin/main');
  const ok = await ben.edit('src/auth.js', "  return user === 'amy2';", "  return user === 'ben';");
  assert.equal(ok.deny, null);
  const w = await worker('ben');
  assert.deepEqual(w!.waitingFor, []);
  assert.deepEqual(w!.files[0].units.map((u) => u.label).sort(), ['login()', 'logout()']);
});

test('同時搶同一個地方，只有一個人會成功', async () => {
  const [a, b] = await Promise.all([
    amy.edit('src/style.css', '  color: red;', '  color: pink;'),
    ben.edit('src/style.css', '  color: red;', '  color: gold;'),
  ]);
  assert.equal([a, b].filter((r) => r.deny).length, 1);
  assert.match((a.deny ?? b.deny)!, /src\/style\.css 的 第 2 行/);
});

test('隊友改了函式的參數：用到它的 AI 不會被擋，但會先知道；只說一次', async () => {
  const [amy, ben] = (await makeTeam(server.url, [['fay', 'claude'], ['gus', 'codex']])).team;
  await amy.prompt();
  await amy.start('登入加密碼');
  await amy.edit('src/auth.js', 'login(user) {', 'login(user, password) {');
  await ben.prompt();
  await ben.start('首頁');
  ben.write('src/home.js', '');
  const add = (n: number) => ({ tool_name: 'Write', tool_input: { file_path: ben.file('src/home.js'), content: `export const ok${n} = () => login('x');\n` } });
  const first = await ben.hook('PreToolUse', add(1));
  assert.equal(first.deny, null);
  assert.match(first.context!, /src\/auth\.js 的 login\(\)：fay 的 Claude Code（登入加密碼） 正在改/);
  assert.doesNotMatch((await ben.hook('PreToolUse', add(2))).context ?? '', /正在改它的參數/);
  // 只改裡面的做法，用到的人不用管
  await amy.edit('src/auth.js', 'return true;', 'return false;');
  const other = await ben.hook('PreToolUse', { tool_name: 'Write', tool_input: { file_path: ben.file('src/home.js'), content: 'export const bye = () => logout();\n' } });
  assert.doesNotMatch(other.context ?? '', /正在改它的參數/);
});

test('擋到人的那一邊也會知道有人在等；對方不等了就不用說', async () => {
  const { team: [amy, ben], webs } = await makeTeam(server.url, [['hal', 'claude'], ['ivy', 'codex']]);
  await amy.prompt();
  await amy.start('改登入');
  await amy.edit('src/auth.js', "user === 'a'", "user === 'h'");
  await ben.prompt();
  await ben.start('也改登入');
  assert.ok((await ben.edit('src/auth.js', "  return user === 'a';", "  return user === 'i';")).deny);
  assert.equal((await webs[0].state()).workers.find((w) => w.who === 'ivy')!.waitingFor[0].who, 'hal');
  const told = await amy.edit('src/style.css', 'blue', 'red');
  assert.match(`${told.context}${told.after}`, /ivy 的 Codex（也改登入） 在等你改的 src\/auth\.js 的 login\(\)/);
  assert.doesNotMatch((await amy.prompt()).context ?? '', /在等你改的/);
});

test('在網頁上留話：AI 原文轉告，留話的人看得到看過了沒', async () => {
  const { team: [amy], webs } = await makeTeam(server.url, [['jan', 'claude'], ['kim', 'codex']]);
  await amy.prompt();
  await amy.start('優惠碼');
  await amy.edit('src/auth.js', "user === 'a'", "user === 'j'");
  const mine = async () => (await webs[1].state()).workers.find((w) => w.who === 'jan')!;
  const { id } = await mine();
  assert.equal((await webs[1].call('POST', `tasks/${id}/message`, { text: '欄位請用\ncoupon' })).status, 200);
  assert.deepEqual((await mine()).said.map((n) => [n.who, n.text, n.seen]), [['kim', '欄位請用 coupon', false]]);
  assert.match((await amy.prompt()).context!, /kim 留話給使用者：「欄位請用 coupon」。原文轉告/);
  assert.equal((await mine()).said[0].seen, true);
  assert.equal((await webs[1].call('POST', `tasks/${id}/message`, { text: ' ' })).status, 400);
  assert.equal((await webs[1].call('POST', 'tasks/99999/message', { text: 'x' })).status, 409);
});

test('怎麼併回和還原，每個對話只說一次；接著做的新對話、被壓縮過的對話會再說', async () => {
  const [amy] = (await makeTeam(server.url, [['lou', 'claude']])).team;
  const says = async () => /git wall merge/.test((await amy.prompt()).context ?? '');
  assert.equal(await says(), true);
  await amy.start('改登入');
  await amy.edit('src/auth.js', "user === 'a'", "user === 'l'");
  assert.equal(await says(), false);
  await amy.hook('SessionStart', { source: 'compact' });
  assert.equal(await says(), true);
  await amy.hook('SessionEnd');
  amy.session = 's2';
  assert.equal(await says(), true);
  amy.session = 's1'; // 兩個對話輪流說話，也不會一直重說
  assert.equal(await says(), false);
});
