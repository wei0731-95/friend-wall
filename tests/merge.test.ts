import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { makeMergeTeam, onMain as main, startServer, until, type Person, type Web } from './harness.ts';

// 走真正的 git、檢查指令和背景程式。
let server: Awaited<ReturnType<typeof startServer>>;
let amy: Person, ben: Person, webs: Web[];
before(async () => {
  server = await startServer();
  const made = await makeMergeTeam(server.url);
  [amy, ben] = made.team;
  webs = made.webs;
});
after(async () => {
  for (const p of [amy, ben]) await p.wall('leave'); // 背景程式看到就會自己結束
  await server.close();
});

const BEN = (from: string) => `  return user === '${from}';`;
const worker = async (who: string) => (await webs[0].state()).workers.find((w) => w.who === who);

test('任務開始時自動從最新主線開分支；已經有修改就帶著走', async () => {
  await ben.prompt(); // ben 的主線落後，工作目錄是乾淨的：直接拿到新版
  assert.match(ben.read('check.js'), /failing/);
  const { context } = await ben.start('登入改用 email');
  const branch = ben.git('branch', '--show-current');
  assert.match(branch, /^wall\/email-[0-9a-f]{6}$/);
  assert.ok(context!.includes(branch));
  await amy.prompt();
  amy.write('notes.txt', '還沒存');
  await amy.start('整理樣式');
  assert.match(amy.git('branch', '--show-current'), /^wall\/[0-9a-f]{6}$/);
  assert.equal(amy.read('notes.txt'), '還沒存');
});

test('檢查沒過：不併回主線，貼出卡片，修改都還在', async () => {
  await ben.edit('src/auth.js', BEN('a'), BEN('BROKEN'));
  const res = await ben.wall('merge', '--now');
  assert.equal(res.code, 1);
  assert.match(res.err, /檢查沒過：npm run test/);
  assert.match(ben.read('.wall/local/check.log'), /1 failing/);
  assert.doesNotMatch(main(ben, 'src/auth.js'), /BROKEN/);
  assert.match(ben.read('src/auth.js'), /BROKEN/);
  const card = (await webs[0].state()).cards.find((c) => c.kind === 'help')!;
  assert.deepEqual([card.title, card.who, card.status], ['檢查沒過：npm run test', 'ben', 'open']);
  assert.equal((await worker('ben'))!.merge!.state, 'failed');
});

test('檢查通過就併回主線，任務完成，卡片自動關掉', async () => {
  await ben.hook('SessionEnd');
  ben.session = 's2'; // 關掉再開新對話接著做，沒有再寫任務名稱：算同一個任務
  await ben.prompt();
  await ben.edit('src/auth.js', BEN('BROKEN'), BEN('ben'));
  await ben.hook('SessionEnd');
  ben.session = 's3'; // 又換一個新對話才說要併
  await ben.prompt();
  await ben.stop();
  const res = await ben.wall('merge', '--now');
  assert.equal(res.code, 0, res.err);
  assert.match(ben.git('log', '--format=%s', '-3', 'origin/main'), /登入改用 email/);
  assert.match(res.out, /已併回主線。npm run test 通過/);
  assert.match(main(ben, 'src/auth.js'), /'ben'/);
  assert.match(main(ben, 'Cargo.lock'), /^\d+$/); // 檢查時產生的鎖定檔也一起併回
  assert.equal(ben.git('status', '--porcelain'), '');
  const state = await webs[0].state();
  assert.equal(state.cards.filter((c) => c.status === 'open').length, 0);
  assert.deepEqual(state.board.filter((t) => t.who === 'ben').map((t) => [t.title, t.status, t.note]), [['登入改用 email', 'done', 'npm run test 通過']]);
});

test('有沒存好的修改：隊友的電腦先不更新，只提醒；存好之後自動拿到新版', async () => {
  amy.env.WALL_NO_WATCH = '';
  await amy.stop(); // 啟動背景程式
  await until('顯示還沒更新', async () => (await webs[0].state()).members[0].devices[0].place === 'dirty');
  assert.doesNotMatch(amy.read('src/auth.js'), /'ben'/);
  assert.equal(amy.read('notes.txt'), '還沒存');
  amy.git('add', '-A');
  amy.git('commit', '-qm', '筆記');
  await until('自動拿到新版', () => amy.read('src/auth.js').includes("'ben'"));
  assert.equal(amy.read('notes.txt'), '還沒存');
  await until('顯示最新', async () => (await webs[0].state()).members[0].devices[0].place === 'latest');
  assert.match((await amy.prompt()).context!, /已經把最新主線拿進來/);
});

test('AI 正在做的時候不動它的檔案；使用者在網頁按「併回主線」，等這一輪結束才開始', async () => {
  await amy.edit('src/style.css', 'red', 'green');
  const id = (await worker('amy'))!.id;
  assert.equal((await webs[1].call('POST', `tasks/${id}/merge`)).status, 403); // 只能決定自己的
  assert.equal((await webs[0].call('POST', `tasks/${id}/merge`)).status, 200);
  await new Promise((done) => setTimeout(done, 4500));
  assert.equal((await worker('amy'))!.merge!.state, 'asked');
  await amy.stop();
  await until('併回主線', () => /green/.test(main(amy, 'src/style.css')));
  await until('任務完成', async () => (await webs[0].state()).board.some((t) => t.who === 'amy' && t.status === 'done'));
});

test('併不進去：貼出卡片，兩邊的修改都還在', async () => {
  ben.session = 's2';
  await ben.prompt();
  await ben.start('style');
  // 兩邊在同一個位置各加一個新函式：協作牆不擋，Git 合併會衝突
  ben.write('src/auth.js', `${ben.read('src/auth.js')}\nexport function fromBen() {\n  return 'ben';\n}\n`);
  ben.write('Cargo.lock', 'ben'); // 鎖定檔也不同，但真正要人處理的只有 auth.js
  await amy.prompt();
  amy.write('src/auth.js', `${amy.read('src/auth.js')}\nexport function fromAmy() {\n  return 'amy';\n}\n`);
  await amy.say('merge');
  await amy.stop();
  await until('amy 先併回', () => /fromAmy/.test(main(amy, 'src/auth.js')));

  await ben.stop();
  const res = await ben.wall('merge', '--now');
  assert.match(res.err, /和主線的新內容衝突：src\/auth\.js/);
  assert.match(ben.read('src/auth.js'), /fromBen/);
  assert.doesNotMatch(ben.read('src/auth.js'), /<<<<|fromAmy/);
  assert.match(main(ben, 'src/auth.js'), /fromAmy/);
  assert.equal(ben.git('status', '--porcelain'), '');
  assert.ok((await webs[0].state()).cards.some((c) => c.status === 'open' && c.title.startsWith('和主線的新內容衝突')));
  ben.git('reset', '-q', '--hard', 'origin/main');
});
