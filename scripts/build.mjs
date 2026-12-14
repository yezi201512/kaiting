#!/usr/bin/env node
/* 把 src/ 里的三个文件合成一个可以直接部署的 dist/worker.js：
     src/index.html → 常量 HTML
     src/share.png  → 常量 SHARE_PNG（base64）
     src/worker.js  → 服务器逻辑
   生成的文件既能用 wrangler 部署，也能整段粘贴进 Cloudflare 后台的代码编辑器。

   用法：node scripts/build.mjs [--split]
     --split  另外生成 dist/worker-part1.js、dist/worker-part2.js 两段，
              给一次粘贴不下整个文件的情况用：先贴第 1 段，再把第 2 段接在后面。 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = p => readFileSync(join(root, p));

const html = read('src/index.html').toString('utf8');
const png = read('src/share.png').toString('base64');
const server = read('src/worker.js').toString('utf8');

const out = '/* 自动生成，请勿手改：改 src/ 里的文件，再运行 npm run build。 */\n'
  + 'const HTML = ' + JSON.stringify(html) + ';\n'
  + 'const SHARE_PNG = ' + JSON.stringify(png) + ';\n'
  + server;

mkdirSync(join(root, 'dist'), { recursive: true });
writeFileSync(join(root, 'dist/worker.js'), out);
console.log('dist/worker.js', (Buffer.byteLength(out) / 1024).toFixed(1) + ' KB');

if (process.argv.includes('--split')) {
  /* 纯文本对半切：两段首尾相接贴进编辑器，就和整个文件一模一样，所以切在哪里都可以 */
  const at = Math.floor(out.length / 2);
  writeFileSync(join(root, 'dist/worker-part1.js'), out.slice(0, at));
  writeFileSync(join(root, 'dist/worker-part2.js'), out.slice(at));
  console.log('dist/worker-part1.js + dist/worker-part2.js');
}
