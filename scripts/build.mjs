// 构建脚本：把 src/main.ts 打成单个经典 IIFE（浏览器沙箱 iframe 不能加载 ES module）。
// 用法：node scripts/build.mjs [--preview]
import { build } from 'esbuild';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const preview = process.argv.includes('--preview');

const outputs = [
  {
    entry: path.join(root, 'src/main.ts'),
    outfile: path.join(root, 'opencode-plugins/panel/main.js'),
    minify: true,
    sourcemap: false,
  },
];

if (preview) {
  outputs.push({
    entry: path.join(root, 'dev/preview.ts'),
    outfile: path.join(root, 'dev/preview.bundle.js'),
    minify: false,
    sourcemap: 'inline',
  });
}

for (const item of outputs) {
  await build({
    entryPoints: [item.entry],
    outfile: item.outfile,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2020'],
    charset: 'utf8',
    minify: item.minify,
    sourcemap: item.sourcemap,
    legalComments: 'none',
    logLevel: 'info',
  });
  const info = await stat(item.outfile);
  console.log(`built ${path.relative(root, item.outfile)} (${(info.size / 1024).toFixed(1)} KB)`);
}
