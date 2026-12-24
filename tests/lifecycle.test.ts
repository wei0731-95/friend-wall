import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { joinTeam, makeTeam, startServer, type Person, type Web } from './harness.ts';

let server: Awaited<ReturnType<typeof startServer>>;
let amy: Person, ben: Person, web: Web, team: Awaited<ReturnType<typeof makeTeam>>;
before(async () => {
  server = await startServer();
  team = await makeTeam(server.url);
  [amy, ben] = team.team;
  web = team.webs[1];
});
after(() => server.close());

const worker = async (who: string) => (await web.state()).workers.find((w) => w.who === who);
const LOGIN = "  return user === 'a';";

test('關電腦 30 分鐘：沒動手的登記釋出，改過的繼續擋', async () => {
  await amy.prompt();
  await amy.start('整理登入', '--files', 'src/style.css');
  await amy.edit('src/auth.js', "user === 'a'", "user === 'amy'");
  process.env.WALL_IDLE_MINUTES = '0.0001';
  try {
    await new Promise((r) => setTimeout(r, 50));
    const w = await worker('amy');
    assert.equal(w!.state, 'offline');
    assert.deepEqual(w!.files.map((f) => f.file), ['src/auth.js']);
    assert.match((await ben.edit('src/auth.js', LOGIN, "  return user === 'ben';")).deny!, /login\(\)/);
  } finally {
    delete process.env.WALL_IDLE_MINUTES;
  }
  assert.match((await amy.prompt()).context!, /src\/style\.css 的 整個檔案 太久沒有動作，已自動釋出/);
});

test('手動釋出後對方可以改，掃描也不會又自己登記回去', async () => {
  const claim = (await worker('amy'))!.files[0].units[0];
  assert.equal((await web.call('POST', `claims/${claim.id}/release`)).status, 200);
  await amy.stop();
  const told = await amy.shell('touch notes.txt', () => amy.write('notes.txt', 'x'));
  assert.deepEqual((await worker('amy'))!.files.map((f) => f.file), ['notes.txt']);
  assert.match(told.context!, /ben 在協作牆手動釋出了 src\/auth\.js 的 login\(\)/);
  assert.equal((await ben.edit('src/auth.js', LOGIN, "  return user === 'ben';")).deny, null);
});

test('用終端機指令繞過時，事後兩邊都收到警告，儀表顯示相撞', async () => {
  const res = await amy.shell('sed -i …', () => amy.write('src/auth.js', amy.read('src/auth.js').replace("'amy'", "'amy9'")));
  assert.match(res.context!, /剛才的修改動到 src\/auth\.js 的 login\(\)，但 ben 的 Codex 正在改同一處/);
  const { collisions } = await web.state();
  assert.deepEqual(collisions.map((c) => [c.label, [...c.who].sort()]), [['login()', ['amy', 'ben']]]);
  assert.match((await ben.prompt()).context!, /有隊友也改到/);
});

test('修改還原後自動釋出', async () => {
  await amy.shell('git checkout', () => { amy.git('checkout', '-q', '.'); rmSync(amy.file('notes.txt')); });
  assert.deepEqual((await web.state()).collisions, []);
  assert.deepEqual((await worker('amy'))?.files ?? [], []);
});

test('沒 commit 的修改換到新分支，登記跟著走；分支刪掉就釋出', async () => {
  await ben.shell('git switch -c feature', () => ben.git('switch', '-q', '-c', 'feature'));
  assert.equal((await worker('ben'))!.files[0].units.length, 1);
  await ben.shell('git commit', () => ben.git('commit', '-qam', 'wip'));
  await ben.shell('git switch main', () => ben.git('switch', '-q', 'main'));
  assert.equal((await worker('ben'))!.files.length, 1, 'commit 在別的分支上，仍然要擋');
  await ben.shell('git branch -D feature', () => ben.git('branch', '-q', '-D', 'feature'));
  await ben.stop();
  assert.deepEqual((await worker('ben'))?.files ?? [], []);
});

test('兩邊互等時，兩邊都會知道', async () => {
  assert.equal((await amy.edit('src/auth.js', LOGIN, "  return user === 'amy';")).deny, null);
  assert.equal((await ben.edit('src/auth.js', '  return true;', '  return false;')).deny, null);
  assert.match((await amy.edit('src/auth.js', '  return true;', '  return 0;')).deny!, /logout\(\)/);
  assert.match((await ben.edit('src/auth.js', LOGIN, "  return user === 'ben';")).deny!, /對方也正在等你/);
  assert.match((await amy.prompt()).context!, /互相等待/);
  assert.equal((await worker('amy'))!.mutual, true);
});

test('斷線時不擋修改，恢復後自動補登記', async () => {
  await server.pause();
  const offline = await amy.edit('src/style.css', '  color: blue;', '  color: navy;');
  assert.deepEqual([offline.deny, offline.context, offline.after], [null, null, null]);
  assert.match((await amy.hook('SessionStart')).message!, /目前連不上協作牆/);
  await server.resume();
  await amy.prompt();
  assert.ok((await worker('amy'))!.files.some((f) => f.file === 'src/style.css'));
});

test('不受管的檔案不登記：被 git 忽略、lock 檔', async () => {
  amy.write('.gitignore', 'secret/\n');
  amy.write('secret/a.js', 'let a = 1;\n');
  amy.write('package-lock.json', '{}\n');
  await amy.edit('secret/a.js', 'a = 1', 'a = 2');
  await amy.edit('package-lock.json', '{}', '{ }');
  await amy.stop();
  const files = (await worker('amy'))!.files.map((f) => f.file);
  assert.ok(files.includes('.gitignore'));
  assert.ok(!files.some((f) => /secret|package-lock/.test(f)));
});

test('SessionEnd 後還有未併回的修改，顯示離線但繼續擋', async () => {
  await amy.hook('SessionEnd', { reason: 'other' });
  assert.equal((await worker('amy'))!.state, 'offline');
  ben.session = 's2';
  assert.match((await ben.edit('src/auth.js', LOGIN, "  return user === 'z';")).deny!, /login\(\)/);
});

test('使用者可以自己決定不合併主線', async () => {
  const cat = await joinTeam(server.url, team, 'cat', 'claude');
  ben.git('stash', '-q');
  ben.write('src/style.css', ben.read('src/style.css').replace('red', 'pink'));
  ben.git('commit', '-qam', 'pink');
  ben.git('push', '-q');
  cat.git('fetch', '-q');
  assert.match((await cat.edit('src/style.css', 'color: red', 'color: gold')).deny!, /第 2 行[^]*wall allow-stale/);
  assert.equal((await cat.wall('allow-stale')).code, 0);
  assert.equal((await cat.edit('src/style.css', 'color: red', 'color: gold')).deny, null);
});

test('還沒有程式碼的新專案：先建議用 Rust，只說一次；有程式碼就不說', async () => {
  const { team: [dan] } = await makeTeam(server.url, [['dan', 'claude']]).catch(() => ({ team: [] as Person[] }));
  assert.ok(dan);
  assert.doesNotMatch((await dan.prompt()).context ?? '', /Rust/);
  dan.git('rm', '-rq', 'src');
  dan.session = 's2';
  assert.match((await dan.prompt()).context!, /還沒有程式碼的新專案，這個團隊想多用 Rust。.*由使用者決定/);
  assert.doesNotMatch((await dan.prompt()).context ?? '', /想多用 Rust/);
});
