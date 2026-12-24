import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { findChecks } from '../src/checks.ts';
import { majorItems, planEdit } from '../src/major.ts';
import { commandLabel, looksFailed, sameCommand } from '../src/stuck.ts';

const texts = (file: string, before: string | null, after: string | null) => majorItems([{ file, before, after }]).map((i) => i.text);

test('增刪套件：Rust、JS、Python 的清單都看得懂，改版本不算', () => {
  const cargo = '[package]\nname = "a"\n\n[dependencies]\nserde = { version = "1", features = ["derive"] }\n\n[dev-dependencies]\ncriterion = "0.5"\n';
  assert.deepEqual(texts('Cargo.toml', cargo, cargo.replace('serde =', 'tokio = "1"\nserde =')), ['加入套件 tokio']);
  assert.deepEqual(texts('Cargo.toml', cargo, `${cargo}\n[dependencies.axum]\nversion = "0.8"\n`), ['加入套件 axum']);
  assert.deepEqual(texts('Cargo.toml', cargo, cargo.replace('criterion = "0.5"\n', '')), ['移除套件 criterion']);
  assert.deepEqual(texts('Cargo.toml', cargo, cargo.replace('version = "1"', 'version = "2"')), []);
  assert.deepEqual(texts('web/package.json', '{"dependencies":{"a":"1"}}', '{"dependencies":{"a":"2"},"devDependencies":{"b":"1"}}'), ['加入套件 b']);
  assert.deepEqual(texts('package.json', '{"dependencies":{"a":"1"}}', '{"dependencies":'), []); // 改到一半
  assert.deepEqual(texts('requirements.txt', 'flask==3\n# 註解\n', 'flask>=3\nrequests[socks]>=2\n'), ['加入套件 requests']);
  const py = '[project]\nname = "a"\ndependencies = [\n  "flask>=3",\n]\n';
  assert.deepEqual(texts('pyproject.toml', py, py.replace('  "flask>=3",', '  "flask>=3",\n  "uvicorn[standard]",')), ['加入套件 uvicorn']);
  assert.deepEqual(texts('pyproject.toml', '[tool.poetry.dependencies]\npython = "^3.12"\n', '[tool.poetry.dependencies]\npython = "^3.13"\nrich = "*"\n'), ['加入套件 rich']);
});

test('資料庫、環境設定、權限、一次刪很多檔案；一般的檔案不用問', () => {
  assert.deepEqual(texts('supabase/migrations/1.sql', null, 'select 1;'), ['改資料庫結構 supabase/migrations/1.sql']);
  assert.deepEqual(texts('q/report.sql', 'select 1;', 'select 2;'), []);
  assert.deepEqual(texts('q/setup.sql', 'select 1;', 'alter table a add b int;'), ['改資料庫結構 q/setup.sql']);
  assert.deepEqual(texts('.github/workflows/ci.yml', 'a', 'b'), ['改環境設定 .github/workflows/ci.yml']);
  assert.deepEqual(texts('src/permissions.ts', 'a', 'b'), ['改登入或權限 src/permissions.ts']);
  for (const file of ['src/auth.js', 'src/login.rs', 'docs/env.md', 'src/environment.ts']) assert.deepEqual(texts(file, 'a', 'b'), [], file);
  const gone = (n: number) => majorItems(Array.from({ length: n }, (_, i) => ({ file: `f${i}`, before: 'x', after: null })));
  assert.equal(gone(5).length, 0);
  assert.deepEqual([...new Set(gone(6).map((i) => i.text))], ['一次刪除 6 個檔案']);
});

test('內容的指紋只看改掉的行：主線的其他更新不會讓人重新投票', () => {
  const hash = (before: string, after: string) => majorItems([{ file: '.env.example', before, after }])[0].hash;
  assert.equal(hash('A=1\n', 'A=1\nB=2\n'), hash('A=1\nZ=9\n', 'A=1\nB=2\nZ=9\n'));
  assert.notEqual(hash('A=1\n', 'A=1\nB=2\n'), hash('A=1\n', 'A=1\nB=3\n'));
  const log = '\n## 決定紀錄\n\n- 2026-12-24 同意：加 zod。（amy 提出，ben 投票，協作牆 #3）\n';
  assert.equal(planEdit([{ file: 'PLAN.md', before: '# 計劃\n', after: `# 計劃\n${log}` }]), null);
  assert.deepEqual(planEdit([{ file: 'PLAN.md', before: '# 計劃\n', after: `# 新計劃\n${log}` }])!.lines, ['- # 計劃', '+ # 新計劃']);
});

test('併回前要跑什麼：測試優先，沒有才 build；都沒有就不跑', () => {
  const make = (files: Record<string, string>) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'wall-checks-'));
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      writeFileSync(path.join(root, name), text);
    }
    return findChecks(root).map((c) => `${c.cwd}>${c.command}`);
  };
  assert.deepEqual(make({ 'Cargo.toml': '' }), ['>cargo test']);
  assert.deepEqual(make({ 'package.json': '{"scripts":{"test":"vitest","build":"vite build"}}', 'pnpm-lock.yaml': '' }), ['>pnpm run test']);
  assert.deepEqual(make({ 'package.json': '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1","build":"vite build"}}' }), ['>npm run build']);
  assert.deepEqual(make({ 'server/Cargo.toml': '', 'web/package.json': '{"scripts":{"build":"x"}}' }), ['server>cargo test', 'web>npm run build']);
  assert.match(make({ 'requirements.txt': 'pytest\n', 'tests/test_a.py': '' })[0], /^>python3? -m pytest -q$/);
  assert.match(make({ 'requirements.txt': 'flask\n', 'tests/test_a.py': '' })[0], /-m unittest discover -s tests -t \.$/);
  assert.deepEqual(make({ 'README.md': '', 'requirements.txt': 'flask\n' }), []);
});

test('認得同一個指令，也看得出接了 tail 的測試其實失敗', () => {
  assert.equal(sameCommand('cd /a/b && cargo  test 2>&1 | tail -30'), 'cargo test');
  assert.equal(commandLabel('RUST_LOG=x cargo test auth::login -- --nocapture'), 'cargo test auth::login -- --nocapture');
  assert.equal(commandLabel('curl -H "Authorization: Bearer abc" https://x.test'), 'curl -H');
  assert.ok(looksFailed('cargo test | tail', 'test result: FAILED. 3 passed; 1 failed;'));
  assert.ok(looksFailed('npx tsc', { stdout: 'a.ts(1,1): error TS2322: …', stderr: '' }));
  assert.ok(!looksFailed('cargo test', 'test result: ok. 5 passed; 0 failed; 0 ignored'));
  assert.ok(!looksFailed('cat notes.txt', '3 failed'));
});
