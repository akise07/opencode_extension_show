// 使用 OpenChamber 自带的 manifest 解析器（@openchamber/sdk/schemas）校验扩展包，
// 并做与 openchamber-guest-check 等价的文件检查。
// 用法：node scripts/check.mjs [扩展目录，默认 opencode-plugins]
import { access, readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseManifestJson } from '@openchamber/sdk/schemas';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkgDir = path.resolve(root, process.argv[2] ?? 'opencode-plugins');

const exists = (p) => access(p).then(() => true, () => false);
const problems = [];

const manifestPath = path.join(pkgDir, 'package.json');
if (!(await exists(manifestPath))) {
  console.error(`找不到 ${manifestPath}`);
  process.exit(1);
}

const parsed = parseManifestJson(await readFile(manifestPath, 'utf8'));
if (!parsed.ok) {
  console.error(`package.json 校验失败：${parsed.code}: ${parsed.message}`);
  process.exit(1);
}

const { contributes } = parsed.manifest;
const contributesText = JSON.stringify(contributes);

// 1) 清单里引用的所有 .html 必须存在，且其中 <script src> 指向已构建的 .js
const pages = [...new Set([...contributesText.matchAll(/"([^"]+\.html)"/g)].flatMap((m) => (m[1] ? [m[1]] : [])))];
for (const page of pages) {
  const pagePath = path.join(pkgDir, page);
  if (!(await exists(pagePath))) {
    problems.push(`${page} 不存在`);
    continue;
  }
  const html = await readFile(pagePath, 'utf8');
  for (const [, src] of html.matchAll(/<script[^>]*\ssrc=["']([^"']+)["']/g)) {
    if (!src || /^[a-z]+:/i.test(src)) continue;
    const scriptPath = path.join(path.dirname(pagePath), src);
    if (src.endsWith('.ts')) problems.push(`${page} 引用了未编译的 ${src}`);
    else if (!(await exists(scriptPath))) problems.push(`${page} 引用的 ${src} 不存在（先运行 npm run build）`);
    else if (!src.endsWith('.js')) problems.push(`${page} 的脚本应为 .js：${src}`);
    else {
      const code = await readFile(scriptPath, 'utf8');
      // IIFE 打包产物不应残留对 SDK 的裸 import（iframe 无法加载 ESM）
      if (/\bfrom\s+["']@openchamber\/sdk/.test(code) || /\bimport\s*\(/.test(code)) {
        problems.push(`${src} 仍包含 import，说明没有被打包成 IIFE`);
      }
    }
  }
}

// 2) 图标：短横线名称（Remixicon）或包内 .svg（必须存在且非空）
const icon = contributes.panel?.icon;
if (icon && icon.endsWith('.svg')) {
  const iconPath = path.join(pkgDir, icon);
  if (!(await exists(iconPath))) problems.push(`图标 ${icon} 不存在`);
  else if ((await stat(iconPath)).size === 0) problems.push(`图标 ${icon} 是空文件`);
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`✗ ${problem}`);
  process.exit(1);
}

console.log('✓ manifest 通过 OpenChamber SDK 解析器校验');
console.log(`  id: ${contributes.panel.id} · 版本 ${parsed.version}`);
console.log(`  请求能力: ${[...(contributes.capabilities ?? []), ...(contributes.filesystem ? ['filesystem'] : [])].join(', ') || '无'}`);
console.log(`  页面: ${pages.join(', ') || '无'}`);
console.log(`  文件系统范围: ${(contributes.filesystem ?? []).join('  ')}`);
console.log('扩展包已就绪，可在 Settings → Extensions → 添加扩展 中填入该文件夹路径。');
