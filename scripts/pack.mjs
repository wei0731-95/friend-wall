// 把編好的小程式放進網站的下載區。用法：node scripts/pack.mjs <資料夾>
// 資料夾（含子資料夾）裡每個平台一對檔案：執行檔，和同名加上 .json 的 wall version 輸出。
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const from = process.argv[2];
const to = path.resolve(import.meta.dirname, '../web/public/bin');
const files = {};
const versions = new Set();
const packed = [];
for (const name of readdirSync(from, { recursive: true }).filter((f) => f.endsWith('.json')).sort()) {
  const { version, target } = JSON.parse(readFileSync(path.join(from, name), 'utf8'));
  const exe = readFileSync(path.join(from, name.slice(0, -'.json'.length)));
  versions.add(version);
  files[target] = createHash('sha256').update(exe).digest('hex');
  packed.push([`wall-${target}.gz`, gzipSync(exe, { level: 9 })]);
}
const missing = ['windows-x64', 'mac-arm64', 'mac-x64', 'linux-x64', 'linux-arm64'].filter((t) => !files[t]);
if (missing.length) throw new Error(`少了這些平台：${missing.join('、')}`);
if (versions.size !== 1) throw new Error(`每個平台的版本要一樣，現在是：${[...versions].join('、') || '沒有檔案'}`);
rmSync(to, { recursive: true, force: true });
mkdirSync(to, { recursive: true });
for (const [name, data] of packed) writeFileSync(path.join(to, name), data);
writeFileSync(path.join(to, 'manifest.json'), `${JSON.stringify({ version: [...versions][0], files }, null, 2)}\n`);
console.log([...versions][0], packed.map(([name, data]) => `${name} ${(data.length / 1e6).toFixed(1)} MB`).join('、'));
