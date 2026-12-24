import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { build } from 'esbuild';

process.chdir(import.meta.dirname);
rmSync('dist', { recursive: true, force: true });
await build({ entryPoints: ['src/main.ts'], outfile: 'dist/wall.mjs', bundle: true, platform: 'node', format: 'esm', target: 'node20' });
writeFileSync('dist/bin.mjs', `#!/usr/bin/env node\nimport { main } from './wall.mjs';\nawait main(process.argv.slice(2));\n`);

const wasm = path.dirname(createRequire(import.meta.url).resolve('@vscode/tree-sitter-wasm'));
copyFileSync(path.join(wasm, 'tree-sitter.js'), 'dist/tree-sitter.cjs');
for (const name of ['tree-sitter', 'tree-sitter-javascript', 'tree-sitter-typescript', 'tree-sitter-tsx', 'tree-sitter-python', 'tree-sitter-rust']) {
  copyFileSync(path.join(wasm, `${name}.wasm`), `dist/${name}.wasm`);
}

// 安裝檔放在網頁裡，朋友直接從協作牆的網址安裝。
const npm = process.env.npm_execpath;
const out = execFileSync(npm ? process.execPath : 'npm', [...(npm ? [npm] : []), 'pack', '--json', '--ignore-scripts'], { encoding: 'utf8' });
const parsed = JSON.parse(out);
const { filename } = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
mkdirSync('../web/public', { recursive: true });
rmSync('../web/public/wall-cli.tgz', { force: true });
renameSync(filename, '../web/public/wall-cli.tgz');
console.log('小程式已打包：web/public/wall-cli.tgz');
