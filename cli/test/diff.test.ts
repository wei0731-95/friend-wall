import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changedUnits, isOnMain, pendingUnits, plannedUnits } from '../src/diff.ts';
import { applyPatch } from '../src/edits.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const names = (units: { unit: string; start?: any; end?: any }[]) => units.map((u) => (u.unit === 'L' ? `L${u.start}-${u.end}` : u.unit)).sort();
const js = `import a from 'a';

const LIMIT = 3;

export function login(user) {
  return user === 'a';
}

export const logout = async () => {
  return true;
};

export class Auth extends Base {
  retries = 1;
  check(token) {
    return token;
  }
  onFail = () => {
    this.retries++;
  };
}

app.listen(3000);
`;

test('JS：只列出真的改到的函式、方法、變數', async () => {
  const change = (from: string, to: string) => changedUnits('a.js', js, js.replace(from, to));
  assert.deepEqual(names(await change("'a';\n}", "'b';\n}")), ['S:login']);
  assert.deepEqual(names(await change('return true', 'return false')), ['S:logout']);
  assert.deepEqual(names(await change('return token', 'return !token')), ['S:Auth.check']);
  assert.deepEqual(names(await change('this.retries++', 'this.retries--')), ['S:Auth.onFail']);
  assert.deepEqual(names(await change('retries = 1', 'retries = 2')), ['C:Auth']);
  assert.deepEqual(names(await change('LIMIT = 3', 'LIMIT = 4')), ['V:LIMIT']);
  assert.deepEqual(names(await change('3000', '4000')), ['L23-23']);
});

test('加 import、空白和換行格式不算衝突', async () => {
  assert.deepEqual(await changedUnits('a.js', js, `import b from 'b';\n${js}`), []);
  assert.deepEqual(await changedUnits('a.js', js, js.replaceAll('\n', '\r\n')), []);
  assert.deepEqual(await changedUnits('a.js', js, js.replace('const LIMIT', '\n\nconst LIMIT')), []);
});

test('在函式旁邊加新函式，不會誤判成改到鄰居', async () => {
  const next = js.replace('export const logout', 'export function extra() {\n  return 1;\n}\n\nexport const logout');
  assert.deepEqual(names(await changedUnits('a.js', js, next)), ['S:extra']);
});

test('TypeScript、TSX 和包一層的元件', async () => {
  const tsx = `interface Props { a: string }\nexport const Card = memo((p: Props) => {\n  return <b>{p.a}</b>;\n});\nexport default function Page() {\n  return <Card a="1" />;\n}\n`;
  assert.deepEqual(names(await changedUnits('a.tsx', tsx, tsx.replace('<b>', '<i>').replace('</b>', '</i>'))), ['S:Card']);
  assert.deepEqual(names(await changedUnits('a.tsx', tsx, tsx.replace('a="1"', 'a="2"'))), ['S:Page']);
  assert.deepEqual(names(await changedUnits('a.tsx', tsx, tsx.replace('a: string', 'a: number'))), ['V:Props']);
});

test('Python：函式、裝飾器、方法', async () => {
  const py = `import os\n\nLIMIT = 3\n\n@cache\ndef login(user):\n    return user\n\nclass Auth:\n    retries = 1\n\n    @property\n    def ok(self):\n        return True\n\n    async def check(self):\n        return 1\n\nif __name__ == "__main__":\n    login(1)\n`;
  const change = (from: string, to: string) => changedUnits('a.py', py, py.replace(from, to));
  assert.deepEqual(names(await change('return user', 'return None')), ['S:login']);
  assert.deepEqual(names(await change('@cache', '@lru_cache')), ['S:login']);
  assert.deepEqual(names(await change('return True', 'return False')), ['S:Auth.ok']);
  assert.deepEqual(names(await change('return 1', 'return 2')), ['S:Auth.check']);
  assert.deepEqual(names(await change('retries = 1', 'retries = 2')), ['C:Auth']);
  assert.deepEqual(names(await change('login(1)', 'login(2)')), ['L20-20']);
});

test('其他語言比行號；新增、刪除是整個檔案', async () => {
  const css = 'a {\n  color: red;\n}\n\nb {\n  color: blue;\n}\n';
  assert.deepEqual(names(await changedUnits('a.css', css, css.replace('blue', 'green'))), ['L6-6']);
  assert.deepEqual(names(await changedUnits('a.css', null, css)), ['*']);
  assert.deepEqual(names(await changedUnits('a.css', css, null)), ['*']);
});

test('行號換算成主線版本：主線前面多了三行', async () => {
  const base = 'a\nb\nc\nd\ne\nf\ng\nh\n';
  const main = `x\ny\nz\n${base}`;
  const units = await pendingUnits('a.txt', base, base.replace('g', 'G'), main);
  assert.deepEqual(names(units), ['L10-10']);
});

test('別人在主線上的修改不會算成我的；squash 併回後也看得出來', async () => {
  const work = js.replace("user === 'a'", "user === 'b'");
  const main = js.replace('return true', 'return false');
  assert.deepEqual(names(await pendingUnits('a.js', js, work, main)), ['S:login']);
  const squashed = main.replace("user === 'a'", "user === 'b'");
  assert.deepEqual(await pendingUnits('a.js', js, work, squashed), []);
  const [claim] = await pendingUnits('a.js', js, work, js);
  assert.equal(await isOnMain('a.js', squashed, { unit: claim.unit, hash: claim.hash!, lines: null }), true);
  assert.equal(await isOnMain('a.js', main, { unit: claim.unit, hash: claim.hash!, lines: null }), false);
});

test('主線已有新版時，只有改到同一處才提醒', async () => {
  const main = js.replace("user === 'a'", "user === 'c'");
  const mine = await plannedUnits('a.js', js, js.replace("user === 'a'", "user === 'b'"), js, main);
  assert.deepEqual(names(mine.stale), ['S:login']);
  const other = await plannedUnits('a.js', js, js.replace('return true', 'return 0'), js, main);
  assert.deepEqual(other.stale, []);
});

test('Codex 的 patch：修改、新增、刪除、改名', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wall-patch-'));
  writeFileSync(path.join(dir, 'a.js'), js.replaceAll('\n', '\r\n'));
  writeFileSync(path.join(dir, 'b.txt'), 'one\ntwo\n');
  const edits = applyPatch(dir, `*** Begin Patch
*** Update File: a.js
@@ export function login(user) {
-  return user === 'a';
+  return user === 'b';
 }
@@
   check(token) {
-    return token;
+    return !token;
   }
*** Add File: new/c.txt
+hello
*** Update File: b.txt
*** Move to: d.txt
@@
 one
-two
+three
*** End Patch`);
  const by = Object.fromEntries(edits.map((e) => [path.relative(dir, e.path).replaceAll('\\', '/'), e.after]));
  assert.equal(by['a.js'], js.replace("user === 'a'", "user === 'b'").replace('return token', 'return !token'));
  assert.equal(by['new/c.txt'], 'hello\n');
  assert.equal(by['b.txt'], null);
  assert.equal(by['d.txt'], 'one\nthree\n');
});
