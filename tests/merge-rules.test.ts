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
  amy.env.WALL_NO_WATCH = '';
});
after(async () => {
  for (const p of [amy, ben]) await p.wall('leave'); // 背景程式看到就會自己結束
  await server.close();
});

const worker = async (who: string) => (await webs[0].state()).workers.find((w) => w.who === who);

test('等同意的決定：先不併；同意後自動接著做，並把決定寫進 PLAN.md', async () => {
  await amy.prompt();
  amy.write('.env.example', 'API_URL=\n');
  await amy.say('merge');
  await amy.stop();
  const waiting = await until('等同意', async () => ((await worker('amy'))?.merge?.state === 'gated' ? worker('amy') : null));
  assert.match(waiting.merge!.note!, /等隊友同意：改環境設定 \.env\.example/);
  const card = (await webs[1].state()).cards.find((c) => c.kind === 'choice')!;
  await webs[1].call('POST', `cards/${card.id}/vote`, { choice: 0, version: card.version, note: '可以' });
  await until('併回主線', () => main(amy, '.env.example').includes('API_URL'));
  await until('寫進 PLAN.md', () => main(amy, 'PLAN.md').includes('協作牆 #'));
  assert.match(main(amy, 'PLAN.md'), /## 決定紀錄\n\n- \d{4}-\d\d-\d\d 同意：改環境設定 \.env\.example。原因：.*可以。（amy 提出，ben 投票，協作牆 #\d+）/);
  // 自己寫的紀錄不會又變成「改計劃」的投票
  await until('拿到 PLAN.md', () => amy.read('PLAN.md'));
  assert.equal((await webs[0].state()).cards.filter((c) => c.kind === 'plan').length, 0);
});

test('只有套件鎖定檔衝突時自動處理，不用麻煩人', async () => {
  ben.git('pull', '-q', '--no-rebase', 'origin', 'main');
  ben.write('src/style.css', `${ben.read('src/style.css')}i {}\n`);
  ben.write('Cargo.lock', 'ben 加的套件');
  await amy.prompt();
  amy.write('extra.txt', 'x');
  amy.write('src/auth.js', `// amy\n${amy.read('src/auth.js')}`);
  await amy.say('merge');
  await amy.stop();
  await until('amy 先併回鎖定檔', () => main(amy, 'extra.txt'));
  const res = await ben.wall('merge', '--now');
  assert.equal(res.code, 0, res.err);
  assert.match(main(ben, 'src/style.css'), /i \{\}/);
  assert.match(main(ben, 'src/auth.js'), /\/\/ amy/);
});

test('可能有密碼的檔案不會自動加進去', async () => {
  await ben.prompt();
  ben.write('.env', 'SECRET=1\n');
  assert.match((await ben.wall('merge', '--now')).err, /\.env 可能有密碼或金鑰/);
  assert.equal(ben.git('status', '--porcelain'), '?? .env');
});
