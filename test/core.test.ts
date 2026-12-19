import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clipPreview,
  discoverPlugins,
  formatBytes,
  isRuleSpec,
  normalizePosix,
  parseJsonc,
  parseNpmSpec,
  redactOptions,
  resolveLocalSpec,
  type FsBridge,
  type FsEntry,
  type FsStat,
} from '../src/core.ts';

// ---------------------------------------------------------------------------
// 内存文件系统：用路径 -> 内容 / 目录列表 模拟 host 的文件能力
// ---------------------------------------------------------------------------
function createFs(seed: {
  files?: Record<string, string>;
  dirs?: Record<string, FsEntry[]>;
  errors?: Record<string, string>;
}): FsBridge {
  const files = new Map(Object.entries(seed.files ?? {}));
  const dirs = new Map(Object.entries(seed.dirs ?? {}));
  const errors = seed.errors ?? {};
  const fail = (path: string, action: string) => {
    const code = errors[path];
    if (!code) return;
    throw Object.assign(new Error(`${action} failed`), { code });
  };
  return {
    async readFile(path) {
      fail(path, 'read');
      if (!files.has(path)) throw Object.assign(new Error('not found'), { code: 'NOT_FOUND' });
      return { content: files.get(path) as string };
    },
    async listDir(path) {
      fail(path, 'list');
      if (!dirs.has(path)) throw Object.assign(new Error('not found'), { code: 'NOT_FOUND' });
      return { entries: dirs.get(path) as FsEntry[] };
    },
    async stat(path): Promise<FsStat> {
      fail(path, 'stat');
      if (files.has(path)) return { kind: 'file', size: (files.get(path) ?? '').length, mtime: 1000 };
      if (dirs.has(path)) return { kind: 'directory', size: 0, mtime: 900 };
      return { kind: 'missing', size: 0, mtime: 0 };
    },
  };
}

const GLOBAL = '~/.config/opencode';
const CACHE = '~/.cache/opencode/node_modules';

// ---------------------------------------------------------------------------
// JSONC
// ---------------------------------------------------------------------------
test('parseJsonc：字符串里的 // 与 /* 不被当作注释', () => {
  const parsed = parseJsonc(
    `{
      // 行注释
      "url": "https://example.com/a//b",
      "glob": "src/**/*.ts",
      /* 块注释
         跨行 */
      "list": [1, 2, 3,],
    }`,
  ) as Record<string, unknown>;
  assert.equal(parsed.url, 'https://example.com/a//b');
  assert.equal(parsed.glob, 'src/**/*.ts');
  assert.deepEqual(parsed.list, [1, 2, 3]);
});

test('parseJsonc：处理 BOM 与转义引号', () => {
  const parsed = parseJsonc('\uFEFF{"a": "say \\"hi\\"", "b": "]"}') as Record<string, unknown>;
  assert.equal(parsed.a, 'say "hi"');
  assert.equal(parsed.b, ']');
});

test('parseJsonc：非法 JSON 会抛错', () => {
  assert.throws(() => parseJsonc('{ "a": }'));
});

// ---------------------------------------------------------------------------
// 规格解析
// ---------------------------------------------------------------------------
test('parseNpmSpec：普通包、带版本、scoped 包', () => {
  assert.deepEqual(parseNpmSpec('opencode-wakatime'), { name: 'opencode-wakatime', version: undefined });
  assert.deepEqual(parseNpmSpec('opencode-helicone-session@1.2.0'), {
    name: 'opencode-helicone-session',
    version: '1.2.0',
  });
  assert.deepEqual(parseNpmSpec('@cortexkit/opencode-magic-context@latest'), {
    name: '@cortexkit/opencode-magic-context',
    version: 'latest',
  });
  assert.deepEqual(parseNpmSpec('@acme/plugin@^2.0.0'), { name: '@acme/plugin', version: '^2.0.0' });
  assert.equal(parseNpmSpec('./plugins/local'), null);
  assert.equal(parseNpmSpec('-acme.reviewer'), null);
  assert.equal(parseNpmSpec(''), null);
});

test('isRuleSpec：禁用、通配与正向前缀', () => {
  assert.equal(isRuleSpec('-acme.reviewer'), true);
  assert.equal(isRuleSpec('-opencode.provider.*'), true);
  assert.equal(isRuleSpec('*'), true);
  assert.equal(isRuleSpec('-*'), true);
  assert.equal(isRuleSpec('opencode.provider.*'), true);
  assert.equal(isRuleSpec('opencode-wakatime'), false);
  assert.equal(isRuleSpec('@scope/pkg'), false);
});

test('resolveLocalSpec / normalizePosix：相对全局、相对项目与 file URL', () => {
  assert.equal(resolveLocalSpec('./plugins/local', GLOBAL), `${GLOBAL}/plugins/local`);
  assert.equal(resolveLocalSpec('./.opencode/plugins/team-helper', ''), '.opencode/plugins/team-helper');
  assert.equal(resolveLocalSpec('../shared/plugin', '.opencode'), 'shared/plugin');
  assert.equal(resolveLocalSpec('~/my-plugins/x', ''), '~/my-plugins/x');
  assert.equal(resolveLocalSpec('file:///home/me/plugin', ''), '/home/me/plugin');
  assert.equal(normalizePosix(`${GLOBAL}/./a/../b/`), `${GLOBAL}/b`);
  assert.equal(normalizePosix('~/../../../etc'), '~/../etc');
});

// ---------------------------------------------------------------------------
// 发现流程
// ---------------------------------------------------------------------------
test('discoverPlugins：全局 + 项目配置、目录插件、规则禁用与缓存版本', async () => {
  const fs = createFs({
    files: {
      [`${GLOBAL}/opencode.json`]: JSON.stringify({
        plugins: [
          '@cortexkit/opencode-magic-context@latest',
          { package: 'opencode-wakatime', options: { apiKey: 'wk-xxx' } },
          './extra/greeter',
          'github:acme/opencode-plugin#main',
          '-acme.reviewer',
        ],
      }),
      [`${CACHE}/@cortexkit/opencode-magic-context/package.json`]: JSON.stringify({
        name: '@cortexkit/opencode-magic-context',
        version: '0.4.2',
        description: 'Magic context',
      }),
      [`${CACHE}/opencode-wakatime/package.json`]: JSON.stringify({ version: '1.3.0', description: 'WakaTime' }),
      [`${GLOBAL}/extra/greeter/package.json`]: JSON.stringify({ name: 'opencode-greeter', version: '0.2.0' }),
      [`${GLOBAL}/extra/greeter/index.ts`]: 'export default {}',
      [`${GLOBAL}/plugins/concise.ts`]: 'export const Concise = async () => ({})',
      [`${GLOBAL}/plugins/reviewer/package.json`]: JSON.stringify({
        name: 'opencode-reviewer',
        version: '0.1.4',
        description: 'review helper',
      }),
      [`${GLOBAL}/plugins/reviewer/index.ts`]: 'export default {}',
      'opencode.jsonc': `{
        // 项目级
        "plugins": [
          "opencode-helicone-session@1.2.0",
          "./.opencode/plugins/team-helper",
          "-opencode-wakatime",
        ],
      }`,
      '.opencode/plugins/team-helper/package.json': JSON.stringify({ name: 'team-helper', version: '0.1.0' }),
      '.opencode/plugins/team-helper/index.ts': 'export default {}',
      '.opencode/plugins/quick-note.js': 'export const QuickNote = async () => ({})',
      '.opencode/plugins/notes.txt': '忽略非脚本文件',
      '.opencode/plugin/legacy.ts': 'export const Legacy = async () => ({})',
      '.opencode/plugin/legacy-dir/index.ts': 'export default {}',
    },
    dirs: {
      [`${GLOBAL}/extra/greeter`]: [
        { name: 'package.json', kind: 'file' },
        { name: 'index.ts', kind: 'file' },
      ],
      [`${GLOBAL}/plugins`]: [
        { name: 'concise.ts', kind: 'file' },
        { name: 'reviewer', kind: 'directory' },
        { name: 'node_modules', kind: 'directory' },
        { name: 'readme.md', kind: 'file' },
        { name: 'random-dir', kind: 'directory' },
      ],
      [`${GLOBAL}/plugins/reviewer`]: [
        { name: 'package.json', kind: 'file' },
        { name: 'index.ts', kind: 'file' },
      ],
      '.opencode/plugins': [
        { name: 'team-helper', kind: 'directory' },
        { name: 'quick-note.js', kind: 'file' },
        { name: 'notes.txt', kind: 'file' },
      ],
      '.opencode/plugins/team-helper': [
        { name: 'package.json', kind: 'file' },
        { name: 'index.ts', kind: 'file' },
      ],
      '.opencode/plugin': [{ name: 'legacy.ts', kind: 'file' }, { name: 'legacy-dir', kind: 'directory' }],
    },
  });

  const result = await discoverPlugins(fs, { hasProject: true });
  const byName = (name: string) => result.items.filter((item) => item.name === name);
  const one = (name: string) => {
    const found = byName(name);
    assert.equal(found.length, 1, `期望恰好一个 ${name}，实际 ${found.length}`);
    return found[0]!;
  };

  assert.deepEqual(result.problems, []);
  assert.equal(result.counts.total, 11);
  assert.equal(result.counts.global, 6);
  assert.equal(result.counts.project, 5);
  assert.equal(result.counts.disabled, 1);
  assert.equal(result.counts.controls, 2);

  // npm：缓存版本优先，并标记 cached
  const magic = one('@cortexkit/opencode-magic-context');
  assert.equal(magic.version, '0.4.2');
  assert.equal(magic.cached, true);
  assert.equal(magic.description, 'Magic context');
  assert.equal(magic.enabled, true);

  // 对象条目保留 options
  const wakatime = one('opencode-wakatime');
  assert.deepEqual(wakatime.options, { apiKey: 'wk-xxx' });
  assert.equal(wakatime.enabled, false, '被项目级 -opencode-wakatime 禁用');
  assert.equal(wakatime.rule, '-opencode-wakatime');

  // 本地路径被探测出版本与入口
  const greeter = one('greeter');
  assert.equal(greeter.kind, 'local');
  assert.equal(greeter.path, `${GLOBAL}/extra/greeter`);
  assert.equal(greeter.version, '0.2.0');
  assert.equal(greeter.entryHint, 'index.ts');
  assert.equal(greeter.previewable, true);

  // git 规格
  const gitItem = one('github:acme/opencode-plugin#main');
  assert.equal(gitItem.kind, 'git');

  // 开关规则本身作为控制项展示
  const disableRule = one('-acme.reviewer');
  assert.equal(disableRule.kind, 'control');
  assert.deepEqual(disableRule.control, { enable: false, target: 'acme.reviewer' });

  // 目录发现：V2 文件 / 包；忽略 node_modules、非脚本与无效目录
  const concise = one('concise.ts');
  assert.equal(concise.kind, 'dir-file');
  assert.equal(concise.origin, 'global');
  assert.equal(concise.enabled, true);
  const reviewer = one('opencode-reviewer');
  assert.equal(reviewer.kind, 'dir-package');
  assert.equal(reviewer.version, '0.1.4');
  assert.equal(reviewer.description, 'review helper');
  assert.equal(reviewer.entryHint, 'index.ts');
  assert.equal(byName('readme.md').length, 0);
  assert.equal(byName('random-dir').length, 0);
  assert.equal(byName('node_modules').length, 0);

  // 项目级 JSONC 配置与目录
  const helicone = one('opencode-helicone-session');
  assert.equal(helicone.version, '1.2.0');
  assert.equal(helicone.origin, 'project');
  assert.equal(helicone.configFile, 'opencode.jsonc');
  // 本地配置路径与目录发现各有一条记录（OpenCode 也是分别加载）
  const teamHelpers = byName('team-helper');
  assert.equal(teamHelpers.length, 2);
  const teamConfig = teamHelpers.find((item) => item.kind === 'local')!;
  assert.equal(teamConfig.source, 'config');
  assert.equal(teamConfig.path, '.opencode/plugins/team-helper');
  assert.equal(teamConfig.version, '0.1.0');
  assert.equal(teamConfig.entryHint, 'index.ts');
  const teamDir = teamHelpers.find((item) => item.kind === 'dir-package')!;
  assert.equal(teamDir.source, 'directory');
  assert.equal(teamDir.origin, 'project');
  assert.equal(teamDir.version, '0.1.0');
  const quickNote = one('quick-note.js');
  assert.equal(quickNote.kind, 'dir-file');
  assert.equal(quickNote.legacy, false);

  // V1 旧目录只收直接文件，不收子目录
  const legacy = one('legacy.ts');
  assert.equal(legacy.kind, 'dir-file');
  assert.equal(legacy.legacy, true);
  assert.equal(legacy.origin, 'project');
  assert.equal(byName('legacy-dir').length, 0);
});

test('discoverPlugins：hasProject=false 时只读全局', async () => {
  const fs = createFs({
    files: {
      [`${GLOBAL}/opencode.json`]: JSON.stringify({ plugins: ['opencode-wakatime'] }),
      'opencode.json': JSON.stringify({ plugins: ['project-only-plugin'] }),
    },
  });
  const result = await discoverPlugins(fs, { hasProject: false });
  assert.deepEqual(result.items.map((item) => item.name), ['opencode-wakatime']);
  const npmItem = result.items[0]!;
  assert.equal(npmItem.version, undefined);
  assert.equal(npmItem.cached, false);
});

test('discoverPlugins：兼容 V1 的 plugin 字段，且不把其中的 - 前缀当规则', async () => {
  const fs = createFs({
    files: {
      [`${GLOBAL}/opencode.json`]: JSON.stringify({
        plugin: ['opencode-old-plugin', './local/path'],
      }),
    },
    dirs: {},
  });
  const result = await discoverPlugins(fs, { hasProject: false });
  const names = result.items.map((item) => item.name);
  assert.ok(names.includes('opencode-old-plugin'));
  const old = result.items.find((item) => item.name === 'opencode-old-plugin')!;
  assert.equal(old.legacy, true);
  assert.equal(old.enabled, true);
  assert.equal(result.counts.controls, 0);
});

test('discoverPlugins：规则按顺序覆盖，支持 * 通配与前缀通配', async () => {
  const fs = createFs({
    files: {
      [`${GLOBAL}/opencode.json`]: JSON.stringify({
        plugins: [
          'alpha',
          'beta',
          '@scope/gamma',
          { package: 'delta', options: {} },
          'opencode.provider.openai',
          'opencode.provider.anthropic',
          '*',
          '-alpha',
          '-@scope/gamma',
          '-opencode.provider.*',
        ],
      }),
      [`${GLOBAL}/opencode.jsonc`]: `{ "plugins": ["alpha", "-beta", "opencode.provider.openai"] }`,
    },
  });
  const result = await discoverPlugins(fs, { hasProject: false });
  const state = (name: string) => {
    const item = result.items.find((entry) => entry.name === name);
    assert.ok(item, `缺少 ${name}`);
    return item;
  };
  // json 中 * 启用全部，随后 -alpha / -@scope/gamma 禁用，-opencode.provider.* 前缀禁用两个 provider 包；
  // jsonc 优先级更高：alpha 重新启用、beta 禁用、openai 重新启用
  assert.equal(state('alpha').enabled, true);
  assert.equal(state('alpha').rule, undefined, '普通声明重新启用后不再展示旧规则');
  assert.equal(state('beta').enabled, false);
  assert.equal(state('beta').rule, '-beta');
  assert.equal(state('@scope/gamma').enabled, false);
  assert.equal(state('@scope/gamma').rule, '-@scope/gamma');
  assert.equal(state('delta').enabled, true, '被 * 覆盖后保持启用');
  assert.equal(state('opencode.provider.openai').enabled, true);
  assert.equal(state('opencode.provider.openai').rule, undefined);
  assert.equal(state('opencode.provider.anthropic').enabled, false);
  assert.equal(state('opencode.provider.anthropic').rule, '-opencode.provider.*');
});

test('discoverPlugins：配置文件损坏只记 warning，不影响其它来源', async () => {
  const fs = createFs({
    files: {
      [`${GLOBAL}/opencode.json`]: '{ "plugins": [ broken',
      [`${GLOBAL}/opencode.jsonc`]: JSON.stringify({ plugins: ['good-plugin'] }),
      [`${GLOBAL}/plugins/ok.ts`]: 'export {}',
    },
    dirs: {
      [`${GLOBAL}/plugins`]: [{ name: 'ok.ts', kind: 'file' }],
    },
  });
  const result = await discoverPlugins(fs, { hasProject: false });
  assert.equal(result.problems.length, 1);
  assert.equal(result.problems[0]!.level, 'warning');
  assert.equal(result.problems[0]!.file, `${GLOBAL}/opencode.json`);
  assert.match(result.problems[0]!.message, /JSON 解析失败/);
  assert.deepEqual(
    result.items.map((item) => item.name).sort(),
    ['good-plugin', 'ok.ts'],
  );
});

test('discoverPlugins：未授权路径记为 error 且不抛出', async () => {
  const fs = createFs({
    files: {},
    errors: { [`${GLOBAL}/opencode.json`]: 'NOT_GRANTED', [`${GLOBAL}/plugins`]: 'NOT_GRANTED' },
  });
  const result = await discoverPlugins(fs, { hasProject: false });
  assert.equal(result.items.length, 0);
  const errors = result.problems.filter((problem) => problem.level === 'error');
  assert.equal(errors.length, 2);
  assert.match(errors[0]!.message, /NOT_GRANTED/);
});

test('discoverPlugins：数组字段类型错误与非法条目', async () => {
  const fs = createFs({
    files: {
      [`${GLOBAL}/opencode.json`]: JSON.stringify({ plugins: 'not-an-array' }),
      'opencode.json': JSON.stringify({ plugins: [123, { nope: true }, '', 'valid-plugin'] }),
    },
  });
  const result = await discoverPlugins(fs, { hasProject: true });
  assert.deepEqual(result.items.map((item) => item.name), ['valid-plugin']);
  const messages = result.problems.map((problem) => problem.message);
  assert.ok(messages.some((message) => message.includes('字段 plugins 不是数组')));
  assert.ok(messages.some((message) => message.includes('plugins[0]')));
  assert.ok(messages.some((message) => message.includes('plugins[1]')));
});

// ---------------------------------------------------------------------------
// 格式化辅助
// ---------------------------------------------------------------------------
test('clipPreview：按行数截断并标记 truncated', () => {
  const source = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n');
  const clipped = clipPreview(source, 80, 100000);
  assert.equal(clipped.truncated, true);
  assert.equal(clipped.text.split('\n').length, 80);
  assert.ok(clipped.text.startsWith('line 1\n'));
  assert.ok(clipped.text.endsWith('line 80'));

  const short = clipPreview('a\nb', 80, 100000);
  assert.equal(short.truncated, false);
  assert.equal(short.text, 'a\nb');
});

test('formatBytes', () => {
  assert.equal(formatBytes(undefined), undefined);
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(20 * 1024), '20 KB');
  assert.equal(formatBytes(2 * 1024 * 1024), '2.0 MB');
});

test('redactOptions：遮蔽疑似密钥字段，保留结构与普通字段', () => {
  const input = {
    apiKey: 'wk-live-123',
    token: 'secret-token',
    hideCategories: ['ai', 'debug'],
    nested: { password: 'p@ss', headers: { Authorization: 'Bearer abc' }, retries: 3 },
    list: [{ secret: true }],
  };
  assert.deepEqual(redactOptions(input), {
    apiKey: '••••••',
    token: '••••••',
    hideCategories: ['ai', 'debug'],
    nested: { password: '••••••', headers: { Authorization: '••••••' }, retries: 3 },
    list: [{ secret: '••••••' }],
  });
  // 原对象不被修改
  assert.equal(input.apiKey, 'wk-live-123');
});
