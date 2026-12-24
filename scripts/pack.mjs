// 把編好的小程式放進網站的下載區。用法：node scripts/pack.mjs <資料夾>
// 資料夾裡每個平台一對檔案：wall-<平台>（執行檔）和 wall-<平台>.json（wall version 的輸出）。
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const from = process.argv[2];
const to = path.resolve(import.meta.dirname, '../web/public/bin');
const files = {};
const versions = new Set();
const packed = [];
for (const name of readdirSync(from).filter((f) => f.endsWith('.json')).sort()) {
  const { version, target } = JSON.parse(readFileSync(path.join(from, name), 'utf8'));
  const exe = readFileSync(path.join(from, `wall-${target}`));
  versions.add(version);
  files[target] = createHash('sha256').update(exe).digest('hex');
  packed.push([`wall-${target}.gz`, gzipSync(exe, { level: 9 })]);
}
if (versions.size !== 1) throw new Error(`每個平台的版本要一樣，現在是：${[...versions].join('、') || '沒有檔案'}`);
rmSync(to, { recursive: true, force: true });
mkdirSync(to, { recursive: true });
for (const [name, data] of packed) writeFileSync(path.join(to, name), data);
writeFileSync(path.join(to, 'manifest.json'), `${JSON.stringify({ version: [...versions][0], files }, null, 2)}\n`);
console.log([...versions][0], packed.map(([name, data]) => `${name} ${(data.length / 1e6).toFixed(1)} MB`).join('、'));
