import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clipPreview,
  discoverPlugins,
  extractPluginId,
  formatBytes,
  isRuleSpec,
  normalizePosix,
  parseJsonc,
  parseNpmSpec,
  redactOptions,
  resolveLocalSpec,
  ruleIdsForItem,
  type FsBridge,
  type FsEntry,
  type FsStat,
  type PluginItem,
} from '../src/core.ts';
import {
  ConfigEditError,
  addPluginSpec,
  findTopLevelArray,
  insertPluginEntry,
  parseAddInput,
  removePluginEntry,
  resolveAddTarget,
  setPluginEnabled,
  tokenizeJsonc,
  type WritableFs,
} from '../src/mutate.ts';

// ---------------------------------------------------------------------------
// 内存文件系统：按文件路径自动推导目录列表，支持 writeFile
// ---------------------------------------------------------------------------
interface MemFs extends FsBridge, WritableFs {
  files: Map<string, string>;
  written: Array<{ path: string; content: string }>;
}

function createMemFs(seed: { files?: Record<string, string>; errors?: Record<string, string> } = {}): MemFs {
  const files = new Map<string, string>(Object.entries(seed.files ?? {}));
  const errors = seed.errors ?? {};
  const written: Array<{ path: string; content: string }> = [];
  const dirMaps = new Map<string, Map<string, FsEntry>>();
  const ensure = (dir: string): Map<string, FsEntry> => {
    let map = dirMaps.get(dir);
    if (!map) {
      map = new Map();
      dirMaps.set(dir, map);
    }
    return map;
  };
  const register = (path: string, kind: 'file' | 'directory') => {
    const idx = path.lastIndexOf('/');
    if (idx <= 0) return;
    const parent = path.slice(0, idx);
    const name = path.slice(idx + 1);
    const map = ensure(parent);
    if (!map.has(name)) map.set(name, { name, kind });
    register(parent, 'directory');
  };
  for (const path of files.keys()) register(path, 'file');
  const fail = (path: string, action: string) => {
    const code = errors[path];
    if (code) throw Object.assign(new Error(`${action} failed`), { code });
  };
  return {
    files,
    written,
    async readFile(path) {
      fail(path, 'read');
      if (!files.has(path)) throw Object.assign(new Error('not found'), { code: 'NOT_FOUND' });
      return { content: files.get(path) as string };
    },
    async listDir(path) {
      fail(path, 'list');
      const map = dirMaps.get(path);
      if (!map) throw Object.assign(new Error('not found'), { code: 'NOT_FOUND' });
      return { entries: [...map.values()].map((entry) => ({ ...entry })) };
    },
    async stat(path): Promise<FsStat> {
      fail(path, 'stat');
      if (files.has(path)) return { kind: 'file', size: new TextEncoder().encode(files.get(path) as string).length, mtime: 1_700_000_000_000 };
      if (dirMaps.has(path)) return { kind: 'directory', size: 0, mtime: 1_700_000_000_000 };
      return { kind: 'missing', size: 0, mtime: 0 };
    },
    async writeFile(path, content) {
      fail(path, 'write');
      written.push({ path, content });
      files.set(path, content);
      register(path, 'file');
      return { written: true };
    },
  };
}

const GLOBAL = '~/.config/opencode';
const NPM_ROOT = '~/.cache/opencode/npm';

/** OpenCode V2 的 npm 插件缓存目录结构（真实布局：npm/<规格>/<时间戳>/node_modules/<包>/）。 */
function magicContextCache(): Record<string, string> {
  const stamp = `${NPM_ROOT}/@cortexkit/opencode-magic-context@latest/1797647439754`;
  const base = `${stamp}/node_modules/@cortexkit/opencode-magic-context`;
  return {
    [`${stamp}/package.json`]: JSON.stringify({ dependencies: { '@cortexkit/opencode-magic-context': '0.49.152' } }),
    [`${base}/package.json`]: JSON.stringify({
      name: '@cortexkit/opencode-magic-context',
      version: '0.49.152',
      description: 'Magic context for OpenCode',
      exports: { '.': { import: './dist/index.js' }, './tui': { import: './src/tui/entry.mjs' } },
    }),
    [`${base}/dist/index.js`]:
      'var plugin = { id: "opencode-magic-context", server, setup };\nvar src_default = plugin;\nexport { src_default as default };\n',
  };
}

/** Git 安装的插件缓存结构（npm/git-<仓库>-<哈希>/<时间戳>/…）。 */
function acmeGitCache(): Record<string, string> {
  const stamp = `${NPM_ROOT}/git-opencode-plugin-0e54/1797649721665`;
  const base = `${stamp}/node_modules/opencode-acme-plugin`;
  return {
    [`${stamp}/package.json`]: JSON.stringify({ dependencies: { 'opencode-acme-plugin': 'github:acme/opencode-plugin#main' } }),
    [`${base}/package.json`]: JSON.stringify({ name: 'opencode-acme-plugin', version: '2.0.0', description: 'Acme plugin', main: 'index.js' }),
    [`${base}/index.js`]: 'export default { id: "acme-plugin-id", setup: async () => ({}) }\n',
  };
}

function findItem(items: PluginItem[], predicate: (item: PluginItem) => boolean): PluginItem {
  const item = items.find(predicate);
  assert.ok(item, '未找到预期条目');
  return item;
}

// ---------------------------------------------------------------------------
// JSONC 解析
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
// 插件 ID 静态解析
// ---------------------------------------------------------------------------
test('extractPluginId：从导出对象中解析 id，忽略无关对象', () => {
  assert.equal(extractPluginId('export default {\n  id: "hello-local",\n  setup: async () => ({}),\n}\n'), 'hello-local');
  assert.equal(
    extractPluginId('var plugin = { id: "opencode-magic-context", server, setup }; var d = plugin; export { d as default };'),
    'opencode-magic-context',
  );
  assert.equal(extractPluginId('export default { id: "hooks-plugin", hooks: {} }'), 'hooks-plugin');
  assert.equal(extractPluginId('export default { setup: async () => ({}) }'), undefined);
  assert.equal(extractPluginId('const tool = { id: "tool-123", name: "t" }; export default tool;'), undefined);
  assert.equal(extractPluginId('const unrelated = { id: "some-id", name: "x" }; const p = { id: "real-plugin", setup };'), 'real-plugin');
});

// ---------------------------------------------------------------------------
// 插件发现
// ---------------------------------------------------------------------------
test('discoverPlugins：全局 + 项目配置、缓存元数据、源码 ID、目录插件与规则禁用', async () => {
  const fs = createMemFs({
    files: {
      [`${GLOBAL}/opencode.json`]: JSON.stringify(
        {
          plugins: [
            '@cortexkit/opencode-magic-context@latest',
            { package: 'opencode-wakatime', options: { apiKey: 'wk-xxx' } },
            './extra/greeter',
            'github:acme/opencode-plugin#main',
            '-acme.reviewer',
          ],
        },
        null,
        2,
      ),
      ...magicContextCache(),
      ...acmeGitCache(),
      [`${GLOBAL}/extra/greeter/package.json`]: JSON.stringify({ name: 'opencode-greeter', version: '0.2.0' }),
      [`${GLOBAL}/extra/greeter/index.ts`]: 'export default { id: "greeter-id", setup: async () => ({}) }\n',
      [`${GLOBAL}/plugins/concise.ts`]: 'export default { id: "concise", setup: async () => ({}) }\n',
      [`${GLOBAL}/plugins/reviewer/package.json`]: JSON.stringify({
        name: 'opencode-reviewer',
        version: '0.1.4',
        description: 'review helper',
      }),
      [`${GLOBAL}/plugins/reviewer/index.ts`]: 'export default { id: "reviewer-id", setup: async () => ({}) }\n',
      [`${GLOBAL}/plugins/readme.md`]: '# ignore\n',
      [`${GLOBAL}/plugins/random-dir/notes.txt`]: 'ignore\n',
      [`${GLOBAL}/plugins/node_modules/x/index.js`]: 'ignored\n',
      'opencode.jsonc': `{
        // 项目级
        "plugins": [
          "opencode-helicone-session@1.2.0",
          "./.opencode/plugins/team-helper",
          "-opencode-wakatime",
        ],
      }`,
      '.opencode/plugins/team-helper/package.json': JSON.stringify({ name: 'team-helper', version: '0.1.0' }),
      '.opencode/plugins/team-helper/index.ts': 'export default { setup: async () => ({}) }\n',
      '.opencode/plugins/quick-note.js': 'export default { id: "quick-note", setup: async () => ({}) }\n',
      '.opencode/plugins/notes.txt': 'ignore\n',
      '.opencode/plugin/legacy.ts': 'export default { id: "legacy-plugin", setup: async () => ({}) }\n',
      '.opencode/plugin/legacy-dir/index.ts': 'export default { id: "legacy-dir-plugin", setup: async () => ({}) }\n',
    },
  });

  const result = await discoverPlugins(fs, { hasProject: true });
  const named = (name: string) => result.items.filter((item) => item.name === name);
  const one = (name: string) => {
    const found = named(name);
    assert.equal(found.length, 1, `期望恰好一个 ${name}，实际 ${found.length}`);
    return found[0]!;
  };

  assert.deepEqual(result.problems, []);
  assert.equal(result.counts.total, 11);
  assert.equal(result.counts.global, 6);
  assert.equal(result.counts.project, 5);
  assert.equal(result.counts.disabled, 1);
  assert.equal(result.counts.controls, 2);

  // npm：缓存版本、描述、入口与从源码解析的插件 ID
  const magic = one('@cortexkit/opencode-magic-context');
  assert.equal(magic.kind, 'npm');
  assert.equal(magic.cached, true);
  assert.equal(magic.version, '0.49.152');
  assert.equal(magic.description, 'Magic context for OpenCode');
  assert.equal(magic.entryHint, 'dist/index.js');
  assert.equal(magic.id, 'opencode-magic-context');
  assert.equal(magic.idChecked, true);
  assert.equal(magic.idGuess, 'opencode-magic-context');
  assert.equal(magic.cacheKey, '@cortexkit/opencode-magic-context@latest');
  assert.ok(magic.entryPath?.endsWith('/1797647439754/node_modules/@cortexkit/opencode-magic-context/dist/index.js'));
  assert.equal(magic.enabled, true);

  // 未安装的 npm 包：没有缓存信息，只能按名称推断 ID
  const wakatime = one('opencode-wakatime');
  assert.equal(wakatime.cached, false);
  assert.equal(wakatime.version, undefined);
  assert.equal(wakatime.id, undefined);
  assert.equal(wakatime.idChecked, undefined);
  assert.equal(wakatime.idGuess, 'opencode-wakatime');
  assert.deepEqual(wakatime.options, { apiKey: 'wk-xxx' });
  assert.equal(wakatime.enabled, false, '被项目级 -opencode-wakatime 禁用');
  assert.equal(wakatime.rule, '-opencode-wakatime');

  // 本地路径配置
  const greeter = one('greeter');
  assert.equal(greeter.kind, 'local');
  assert.equal(greeter.path, `${GLOBAL}/extra/greeter`);
  assert.equal(greeter.version, '0.2.0');
  assert.equal(greeter.entryHint, 'index.ts');
  assert.equal(greeter.id, 'greeter-id', 'local 插件 ID 与包名 / 目录名不同');

  // Git 规格：通过根 package.json 的 dependencies 对上缓存
  const gitItem = one('github:acme/opencode-plugin#main');
  assert.equal(gitItem.kind, 'git');
  assert.equal(gitItem.cached, true);
  assert.equal(gitItem.packageName, 'opencode-acme-plugin');
  assert.equal(gitItem.version, '2.0.0');
  assert.equal(gitItem.description, 'Acme plugin');
  assert.equal(gitItem.entryHint, 'index.js');
  assert.equal(gitItem.id, 'acme-plugin-id');
  assert.equal(gitItem.idGuess, 'opencode-acme-plugin');

  // 开关规则本身作为控制项展示
  const disableRule = one('-acme.reviewer');
  assert.equal(disableRule.kind, 'control');
  assert.deepEqual(disableRule.control, { enable: false, target: 'acme.reviewer' });

  // 目录发现：V2 文件 / 包；忽略 node_modules、非脚本与无效目录
  const concise = one('concise.ts');
  assert.equal(concise.kind, 'dir-file');
  assert.equal(concise.id, 'concise');
  assert.equal(concise.origin, 'global');
  const reviewer = one('opencode-reviewer');
  assert.equal(reviewer.kind, 'dir-package');
  assert.equal(reviewer.version, '0.1.4');
  assert.equal(reviewer.id, 'reviewer-id');
  assert.equal(reviewer.entryHint, 'index.ts');
  assert.equal(named('readme.md').length, 0);
  assert.equal(named('random-dir').length, 0);
  assert.equal(named('node_modules').length, 0);
  assert.equal(named('notes.txt').length, 0);

  // 项目级 JSONC 配置与目录
  const helicone = one('opencode-helicone-session');
  assert.equal(helicone.version, '1.2.0');
  assert.equal(helicone.origin, 'project');
  assert.equal(helicone.configFile, 'opencode.jsonc');
  const teamHelpers = named('team-helper');
  assert.equal(teamHelpers.length, 2, '本地配置路径与目录发现各一条');
  const teamConfig = teamHelpers.find((item) => item.kind === 'local')!;
  assert.equal(teamConfig.path, '.opencode/plugins/team-helper');
  assert.equal(teamConfig.entryHint, 'index.ts');
  assert.equal(teamConfig.id, undefined, '入口没有声明 id');
  assert.equal(teamConfig.idChecked, true, '已读取源码并确认没有 id');
  assert.equal(teamConfig.idGuess, 'team-helper');
  const teamDir = teamHelpers.find((item) => item.kind === 'dir-package')!;
  assert.equal(teamDir.id, undefined);
  assert.equal(teamDir.idChecked, true);
  const quickNote = one('quick-note.js');
  assert.equal(quickNote.kind, 'dir-file');
  assert.equal(quickNote.id, 'quick-note');
  assert.equal(quickNote.legacy, false);

  // V1 旧目录只收直接文件，不收子目录
  const legacy = one('legacy.ts');
  assert.equal(legacy.kind, 'dir-file');
  assert.equal(legacy.legacy, true);
  assert.equal(legacy.origin, 'project');
  assert.equal(legacy.id, 'legacy-plugin');
  assert.equal(named('legacy-dir').length, 0);
});

test('discoverPlugins：规则按源码解析出的插件 ID 匹配，而不是包名', async () => {
  const cache = magicContextCache();
  const withRule = (rule: string) =>
    createMemFs({
      files: {
        ...cache,
        [`${GLOBAL}/opencode.json`]: JSON.stringify({
          plugins: ['@cortexkit/opencode-magic-context@latest', rule],
        }),
      },
    });

  const byId = await discoverPlugins(withRule('-opencode-magic-context'), { hasProject: false });
  const disabled = byId.items.find((item) => item.kind === 'npm')!;
  assert.equal(disabled.id, 'opencode-magic-context');
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.rule, '-opencode-magic-context');

  const byPackageName = await discoverPlugins(withRule('-@cortexkit/opencode-magic-context'), { hasProject: false });
  const stillEnabled = byPackageName.items.find((item) => item.kind === 'npm')!;
  assert.equal(stillEnabled.enabled, true, '包名不是插件 ID，规则不应生效');
  assert.equal(stillEnabled.rule, undefined);
});

test('discoverPlugins：hasProject=false 时只读全局', async () => {
  const fs = createMemFs({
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

test('discoverPlugins：兼容 V1 的 plugin 字段，不把其中的 - 前缀当规则', async () => {
  const fs = createMemFs({
    files: {
      [`${GLOBAL}/opencode.json`]: JSON.stringify({
        plugin: ['opencode-old-plugin', './local/path'],
      }),
    },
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
  const fs = createMemFs({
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
  const state = (name: string) => findItem(result.items, (item) => item.name === name);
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
  const fs = createMemFs({
    files: {
      [`${GLOBAL}/opencode.json`]: '{ "plugins": [ broken',
      [`${GLOBAL}/opencode.jsonc`]: JSON.stringify({ plugins: ['good-plugin'] }),
      [`${GLOBAL}/plugins/ok.ts`]: 'export {}\n',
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
  const fs = createMemFs({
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
  const fs = createMemFs({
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

test('ruleIdsForItem：解析到 ID 只用 ID；确认无 ID 时为空；未读取时退回名称候选', () => {
  const base: PluginItem = { key: 'k', name: 'x', origin: 'global', source: 'config', kind: 'npm', enabled: true };
  assert.deepEqual(ruleIdsForItem({ ...base, id: 'real-id', idGuess: 'guess', packageName: '@scope/x' }), ['real-id']);
  assert.deepEqual(ruleIdsForItem({ ...base, idChecked: true, idGuess: 'guess' }), []);
  const guessed = ruleIdsForItem({ ...base, idGuess: 'opencode-magic-context', packageName: '@cortexkit/opencode-magic-context' });
  assert.ok(guessed.includes('opencode-magic-context'));
  assert.ok(guessed.includes('@cortexkit/opencode-magic-context'));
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
  assert.equal(input.apiKey, 'wk-live-123');
});

// ---------------------------------------------------------------------------
// 新增插件：输入解析
// ---------------------------------------------------------------------------
test('parseAddInput：GitHub 地址、tree 子目录、github: 规格与 npm 包名', () => {
  const cases: Array<[string, string]> = [
    ['https://github.com/acme/opencode-plugin', 'github:acme/opencode-plugin'],
    ['https://github.com/acme/opencode-plugin/', 'github:acme/opencode-plugin'],
    ['https://github.com/acme/opencode-plugin.git', 'github:acme/opencode-plugin'],
    ['http://github.com/acme/opencode-plugin', 'github:acme/opencode-plugin'],
    ['github.com/acme/opencode-plugin', 'github:acme/opencode-plugin'],
    ['https://www.github.com/acme/opencode-plugin?tab=readme-ov-file#readme', 'github:acme/opencode-plugin'],
    ['https://github.com/acme/opencode-plugin/tree/main', 'github:acme/opencode-plugin#main'],
    ['https://github.com/acme/plugins/tree/main/packages/hello', 'github:acme/plugins#main::path:packages/hello'],
    ['https://github.com/acme/plugins/tree/v1.2.0/packages/a/b', 'github:acme/plugins#v1.2.0::path:packages/a/b'],
    ['github:acme/opencode-plugin', 'github:acme/opencode-plugin'],
    ['github:acme/opencode-plugin#dev', 'github:acme/opencode-plugin#dev'],
    ['github:acme/plugins#main::path:packages/hello', 'github:acme/plugins#main::path:packages/hello'],
    ['acme/opencode-plugin', 'github:acme/opencode-plugin'],
    ['acme/opencode-plugin.git', 'github:acme/opencode-plugin'],
    ['git@github.com:acme/opencode-plugin.git', 'github:acme/opencode-plugin'],
    ['ssh://git@github.com/acme/opencode-plugin.git', 'github:acme/opencode-plugin'],
    ['opencode-wakatime', 'opencode-wakatime'],
    ['opencode-wakatime@1.3.0', 'opencode-wakatime@1.3.0'],
    ['@scope/opencode-plugin@latest', '@scope/opencode-plugin@latest'],
  ];
  for (const [input, expected] of cases) {
    const parsed = parseAddInput(input);
    assert.ok(!('error' in parsed), `${input} 应解析成功：${'error' in parsed ? parsed.error : ''}`);
    if (!('error' in parsed)) {
      assert.equal(parsed.spec, expected, input);
      assert.equal(parsed.kind, expected.startsWith('github:') ? 'github' : 'npm', input);
    }
  }
});

test('parseAddInput：拒绝空输入、非 GitHub 链接与危险路径', () => {
  const bad = [
    '',
    '   ',
    'foo bar',
    '!invalid!',
    'https://gitlab.com/acme/opencode-plugin',
    'https://github.com/acme/opencode-plugin/blob/main/index.ts',
    'https://github.com/acme',
    'github:acme/plugins#main::path:packages/../secret',
    'owner/repo/extra',
    'https://github.com/-bad/opencode-plugin',
  ];
  for (const input of bad) {
    const parsed = parseAddInput(input);
    assert.ok('error' in parsed, `${input} 应被拒绝`);
  }
});

// ---------------------------------------------------------------------------
// JSONC 文本编辑
// ---------------------------------------------------------------------------
test('tokenizeJsonc / findTopLevelArray：定位顶层数组与元素范围', () => {
  const src = '{\n  // 注释\n  "name": "https://x//y",\n  "plugins": [\n    "a", // 元素注释\n    { "package": "b" }\n  ]\n}\n';
  const tokens = tokenizeJsonc(src);
  assert.ok(tokens.length > 10);
  const span = findTopLevelArray(src, 'plugins');
  assert.ok(span);
  assert.equal(span!.elements.length, 2);
  assert.equal(src.slice(span!.elements[0]!.start, span!.elements[0]!.end), '"a"');
  assert.equal(src.slice(span!.elements[1]!.start, span!.elements[1]!.end), '{ "package": "b" }');
});

test('insertPluginEntry：多行数组、尾逗号、单行、空数组、注释与缺失字段', () => {
  // 普通多行
  assert.equal(
    insertPluginEntry('{\n  "plugins": [\n    "a"\n  ]\n}\n', 'b'),
    '{\n  "plugins": [\n    "a",\n    "b"\n  ]\n}\n',
  );
  // 空数组（纯空白）
  assert.equal(
    insertPluginEntry('{\n  "plugins": []\n}\n', 'b'),
    '{\n  "plugins": [\n    "b"\n  ]\n}\n',
  );
  assert.equal(
    insertPluginEntry('{\n  "plugins": [\n  ]\n}\n', 'b'),
    '{\n  "plugins": [\n    "b"\n  ]\n}\n',
  );
  // 单行数组
  assert.deepEqual((parseJsonc(insertPluginEntry('{"plugins":["a"]}', 'b')) as { plugins: string[] }).plugins, ['a', 'b']);
  // 尾逗号 + 注释：注释保留，数组可解析
  const withComments = insertPluginEntry('{\n  // 顶部\n  "plugins": [\n    "a", // 保留我\n  ],\n}\n', 'b');
  assert.ok(withComments.includes('// 顶部'));
  assert.ok(withComments.includes('// 保留我'));
  assert.deepEqual((parseJsonc(withComments) as { plugins: string[] }).plugins, ['a', 'b']);
  // 空数组里有注释
  const withEmptyComment = insertPluginEntry('{\n  "plugins": [\n    /* 空 */\n  ]\n}\n', 'b');
  assert.ok(withEmptyComment.includes('/* 空 */'));
  assert.deepEqual((parseJsonc(withEmptyComment) as { plugins: string[] }).plugins, ['b']);
  // 缺少 plugins 字段：追加新字段并保留 $schema
  const added = insertPluginEntry('{\n  "$schema": "https://opencode.ai/config.json"\n}\n', 'spec@1.0.0');
  const addedDoc = parseJsonc(added) as { $schema: string; plugins: string[] };
  assert.equal(addedDoc.$schema, 'https://opencode.ai/config.json');
  assert.deepEqual(addedDoc.plugins, ['spec@1.0.0']);
  // 空对象 / 只有注释的对象
  assert.deepEqual((parseJsonc(insertPluginEntry('{}', 'x')) as { plugins: string[] }).plugins, ['x']);
  const commentOnly = insertPluginEntry('{\n  // 空配置\n}\n', 'x');
  assert.ok(commentOnly.includes('// 空配置'));
  assert.deepEqual((parseJsonc(commentOnly) as { plugins: string[] }).plugins, ['x']);
  // 字符串里的 ] 与 // 不干扰定位
  const tricky = '{\n  "note": "] // not comment",\n  "plugins": ["a"]\n}\n';
  assert.deepEqual((parseJsonc(insertPluginEntry(tricky, 'b')) as { plugins: string[] }).plugins, ['a', 'b']);
});

test('removePluginEntry：首 / 中 / 尾 / 唯一元素、尾逗号风格与单行数组', () => {
  const multi = '{\n  "plugins": [\n    "a",\n    "b",\n    "c"\n  ]\n}\n';
  assert.equal(removePluginEntry(multi, 0), '{\n  "plugins": [\n    "b",\n    "c"\n  ]\n}\n');
  assert.equal(removePluginEntry(multi, 1), '{\n  "plugins": [\n    "a",\n    "c"\n  ]\n}\n');
  assert.equal(removePluginEntry(multi, 2), '{\n  "plugins": [\n    "a",\n    "b"\n  ]\n}\n');

  // 尾逗号风格
  const trailing = '{\n  "plugins": [\n    "a",\n    "b",\n  ],\n}\n';
  assert.deepEqual((parseJsonc(removePluginEntry(trailing, 1)) as { plugins: string[] }).plugins, ['a']);
  assert.ok(removePluginEntry(trailing, 1).includes('"a",\n  ]'));

  // 唯一元素
  assert.deepEqual((parseJsonc(removePluginEntry('{\n  "plugins": [\n    "only"\n  ]\n}\n', 0)) as { plugins: string[] }).plugins, []);
  // 单行数组
  assert.equal(removePluginEntry('{"plugins":["a","b","c"]}', 0), '{"plugins":["b","c"]}');
  assert.equal(removePluginEntry('{"plugins":["a","b","c"]}', 1), '{"plugins":["a","c"]}');
  assert.equal(removePluginEntry('{"plugins":["a","b","c"]}', 2), '{"plugins":["a","b"]}');
  assert.equal(removePluginEntry('{"plugins":["a"]}', 0), '{"plugins":[]}');
  // 对象元素
  const objects = '{\n  "plugins": [\n    { "package": "a" },\n    { "package": "b" }\n  ]\n}\n';
  assert.deepEqual((parseJsonc(removePluginEntry(objects, 0)) as { plugins: unknown[] }).plugins, [{ package: 'b' }]);
});

test('removePluginEntry：越界或结构异常时抛出 ConfigEditError 且不改动文本', () => {
  const src = '{\n  "plugins": ["a"]\n}\n';
  assert.throws(() => removePluginEntry(src, 1), ConfigEditError);
  assert.throws(() => removePluginEntry(src, -1), ConfigEditError);
  assert.throws(() => removePluginEntry('{\n  "name": "x"\n}\n', 0), ConfigEditError);
  assert.throws(() => insertPluginEntry('not json', 'x'), ConfigEditError);
});

// ---------------------------------------------------------------------------
// 新增插件：写入配置
// ---------------------------------------------------------------------------
test('addPluginSpec：全局配置不存在时新建，可累加，重复声明被拒绝', async () => {
  const fs = createMemFs({ files: {} });
  const first = await addPluginSpec(fs, 'https://github.com/acme/opencode-plugin', 'global', false);
  assert.equal(first.file, '~/.config/opencode/opencode.json');
  assert.equal(first.spec, 'github:acme/opencode-plugin');
  assert.equal(first.created, true);
  let doc = parseJsonc(fs.files.get(first.file)!) as { $schema: string; plugins: string[] };
  assert.equal(doc.$schema, 'https://opencode.ai/config.json');
  assert.deepEqual(doc.plugins, ['github:acme/opencode-plugin']);

  const second = await addPluginSpec(fs, 'opencode-wakatime@1.3.0', 'global', false);
  assert.equal(second.created, false);
  doc = parseJsonc(fs.files.get(first.file)!) as { $schema: string; plugins: string[] };
  assert.deepEqual(doc.plugins, ['github:acme/opencode-plugin', 'opencode-wakatime@1.3.0']);

  await assert.rejects(() => addPluginSpec(fs, 'github:acme/opencode-plugin', 'global', false), /已在/);
  assert.equal(fs.written.length, 2, '重复声明不应触发写入');
});

test('addPluginSpec：优先写入已有 jsonc 并保留注释与格式；monorepo tree 链接转换', async () => {
  const original = '{\n  // 我的配置\n  "$schema": "https://opencode.ai/config.json",\n  "plugins": [\n    "opencode-wakatime", // 监控\n  ],\n}\n';
  const fs = createMemFs({ files: { [`${GLOBAL}/opencode.jsonc`]: original, [`${GLOBAL}/opencode.json`]: '{"plugins": []}' } });
  const result = await addPluginSpec(fs, 'https://github.com/acme/plugins/tree/main/packages/hello', 'global', false);
  assert.equal(result.file, `${GLOBAL}/opencode.jsonc`, 'jsonc 优先级高于 json');
  assert.equal(result.spec, 'github:acme/plugins#main::path:packages/hello');
  const text = fs.files.get(result.file)!;
  assert.ok(text.includes('// 我的配置'));
  assert.ok(text.includes('// 监控'));
  assert.deepEqual((parseJsonc(text) as { plugins: string[] }).plugins, [
    'opencode-wakatime',
    'github:acme/plugins#main::path:packages/hello',
  ]);
  assert.equal(fs.files.get(`${GLOBAL}/opencode.json`), '{"plugins": []}', '未写入较低优先级的文件');
});

test('addPluginSpec：项目范围、未打开项目拒绝、重复判断覆盖旧版 plugin 字段', async () => {
  const fs = createMemFs({ files: {} });
  await assert.rejects(() => addPluginSpec(fs, 'github:acme/opencode-plugin', 'project', false), /未打开项目/);

  const project = await addPluginSpec(fs, 'acme/opencode-plugin', 'project', true);
  assert.equal(project.file, '.opencode/opencode.json');
  assert.equal(project.created, true);
  assert.deepEqual((parseJsonc(fs.files.get(project.file)!) as { plugins: string[] }).plugins, ['github:acme/opencode-plugin']);

  // 已有项目根 opencode.jsonc 时写入它
  const withRoot = createMemFs({ files: { 'opencode.jsonc': '{\n  "plugins": []\n}\n' } });
  const target = await resolveAddTarget(withRoot, 'project');
  assert.equal(target.path, 'opencode.jsonc');
  const rootAdd = await addPluginSpec(withRoot, 'opencode-wakatime', 'project', true);
  assert.equal(rootAdd.file, 'opencode.jsonc');

  // 旧版 plugin 字段里已有同一条目
  const legacyFs = createMemFs({
    files: { [`${GLOBAL}/opencode.json`]: JSON.stringify({ plugin: ['github:acme/opencode-plugin'] }) },
  });
  await assert.rejects(() => addPluginSpec(legacyFs, 'github:acme/opencode-plugin', 'global', false), /plugin 字段/);
});

test('addPluginSpec：已有配置损坏或空文件时的处理', async () => {
  const broken = createMemFs({ files: { [`${GLOBAL}/opencode.json`]: '{ "plugins": [ broken' } });
  await assert.rejects(() => addPluginSpec(broken, 'opencode-wakatime', 'global', false), /解析失败/);
  assert.equal(broken.written.length, 0);
  assert.equal(broken.files.get(`${GLOBAL}/opencode.json`), '{ "plugins": [ broken');

  const empty = createMemFs({ files: { [`${GLOBAL}/opencode.json`]: '' } });
  const result = await addPluginSpec(empty, 'opencode-wakatime', 'global', false);
  assert.deepEqual((parseJsonc(empty.files.get(result.file)!) as { plugins: string[] }).plugins, ['opencode-wakatime']);
});

// ---------------------------------------------------------------------------
// 启用 / 禁用
// ---------------------------------------------------------------------------
function toggleFixture(): { files: Record<string, string> } {
  return {
    files: {
      [`${GLOBAL}/opencode.json`]: `${JSON.stringify(
        {
          $schema: 'https://opencode.ai/config.json',
          plugins: ['@cortexkit/opencode-magic-context@latest', './extra/greeter'],
        },
        null,
        2,
      )}\n`,
      ...magicContextCache(),
      [`${GLOBAL}/extra/greeter/package.json`]: JSON.stringify({ name: 'opencode-greeter', version: '0.2.0' }),
      [`${GLOBAL}/extra/greeter/index.ts`]: 'export default { id: "greeter-id", setup: async () => ({}) }\n',
      [`${GLOBAL}/plugins/concise.ts`]: 'export default { id: "concise", setup: async () => ({}) }\n',
      '.opencode/plugins/quick-note.js': 'export default { id: "quick-note", setup: async () => ({}) }\n',
      '.opencode/plugins/no-id.js': 'export default { setup: async () => ({}) }\n',
    },
  };
}

test('setPluginEnabled：禁用再启用配置文件里的 npm 插件（按真实插件 ID 写规则）', async () => {
  const fs = createMemFs(toggleFixture());
  const configPath = `${GLOBAL}/opencode.json`;
  const before = fs.files.get(configPath)!;

  let scan = await discoverPlugins(fs, { hasProject: true });
  let magic = findItem(scan.items, (item) => item.name === '@cortexkit/opencode-magic-context');
  assert.equal(magic.enabled, true);
  assert.equal(magic.id, 'opencode-magic-context');

  const disabled = await setPluginEnabled(fs, magic, false, { hasProject: true });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.target, 'opencode-magic-context');
  assert.deepEqual(disabled.changedFiles, [configPath]);
  assert.deepEqual((parseJsonc(fs.files.get(configPath)!) as { plugins: string[] }).plugins, [
    '@cortexkit/opencode-magic-context@latest',
    './extra/greeter',
    '-opencode-magic-context',
  ]);

  scan = await discoverPlugins(fs, { hasProject: true });
  magic = findItem(scan.items, (item) => item.name === '@cortexkit/opencode-magic-context');
  assert.equal(magic.enabled, false);
  assert.equal(magic.rule, '-opencode-magic-context');

  // 已禁用时再次禁用：不改文件
  const writesBefore = fs.written.length;
  const noop = await setPluginEnabled(fs, magic, false, { hasProject: true });
  assert.equal(noop.enabled, false);
  assert.deepEqual(noop.changedFiles, []);
  assert.equal(fs.written.length, writesBefore);

  // 启用：删除精确禁用规则，恢复为原配置
  const enabled = await setPluginEnabled(fs, magic, true, { hasProject: true });
  assert.equal(enabled.enabled, true);
  assert.deepEqual(enabled.changedFiles, [configPath]);
  assert.equal(fs.files.get(configPath), before, '启用后配置文本应与初始一致');

  scan = await discoverPlugins(fs, { hasProject: true });
  magic = findItem(scan.items, (item) => item.name === '@cortexkit/opencode-magic-context');
  assert.equal(magic.enabled, true);
  assert.equal(magic.rule, undefined);

  // 已启用时再次启用：不改文件
  const writesBefore2 = fs.written.length;
  const noop2 = await setPluginEnabled(fs, magic, true, { hasProject: true });
  assert.equal(noop2.enabled, true);
  assert.deepEqual(noop2.changedFiles, []);
  assert.equal(fs.written.length, writesBefore2);
});

test('setPluginEnabled：禁用配置里声明但没有 ID 的目录插件（新建项目默认配置），再启用', async () => {
  const fs = createMemFs(toggleFixture());
  let scan = await discoverPlugins(fs, { hasProject: true });
  const quickNote = findItem(scan.items, (item) => item.name === 'quick-note.js');
  assert.equal(quickNote.id, 'quick-note');
  assert.equal(quickNote.enabled, true);

  const disabled = await setPluginEnabled(fs, quickNote, false, { hasProject: true });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.target, 'quick-note');
  assert.deepEqual(disabled.changedFiles, ['.opencode/opencode.json'], '没有项目配置时创建默认项目配置');
  const created = parseJsonc(fs.files.get('.opencode/opencode.json')!) as { plugins: string[] };
  assert.deepEqual(created.plugins, ['-quick-note']);

  scan = await discoverPlugins(fs, { hasProject: true });
  const disabledItem = findItem(scan.items, (item) => item.name === 'quick-note.js');
  assert.equal(disabledItem.enabled, false);
  assert.equal(disabledItem.rule, '-quick-note');

  // 启用 → 删除规则；没有其它声明时回落到默认启用
  const enabled = await setPluginEnabled(fs, disabledItem, true, { hasProject: true });
  assert.equal(enabled.enabled, true);
  assert.deepEqual(enabled.changedFiles, ['.opencode/opencode.json']);
  assert.deepEqual((parseJsonc(fs.files.get('.opencode/opencode.json')!) as { plugins: string[] }).plugins, []);
  scan = await discoverPlugins(fs, { hasProject: true });
  assert.equal(findItem(scan.items, (item) => item.name === 'quick-note.js').enabled, true);
});

test('setPluginEnabled：无项目时禁用全局目录插件，写入全局默认配置', async () => {
  const fs = createMemFs(toggleFixture());
  let scan = await discoverPlugins(fs, { hasProject: false });
  const concise = findItem(scan.items, (item) => item.name === 'concise.ts');
  assert.equal(concise.origin, 'global');
  assert.equal(concise.id, 'concise');

  const disabled = await setPluginEnabled(fs, concise, false, { hasProject: false });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.target, 'concise');
  assert.deepEqual(disabled.changedFiles, [`${GLOBAL}/opencode.json`], '全局目录插件写入全局配置');
  assert.deepEqual((parseJsonc(fs.files.get(`${GLOBAL}/opencode.json`)!) as { plugins: string[] }).plugins, [
    '@cortexkit/opencode-magic-context@latest',
    './extra/greeter',
    '-concise',
  ]);

  const scanAfter = await discoverPlugins(fs, { hasProject: false });
  const conciseAfter = findItem(scanAfter.items, (item) => item.name === 'concise.ts');
  assert.equal(conciseAfter.enabled, false);
  assert.equal(conciseAfter.rule, '-concise');
});

test('setPluginEnabled：移除项目配置里针对全局插件的禁用规则', async () => {
  const files = {
    ...toggleFixture().files,
    'opencode.jsonc': `{\n  // 项目覆盖\n  "plugins": ["-opencode-magic-context"],\n}\n`,
  };
  const fs = createMemFs({ files });
  let scan = await discoverPlugins(fs, { hasProject: true });
  let magic = findItem(scan.items, (item) => item.name === '@cortexkit/opencode-magic-context');
  assert.equal(magic.enabled, false);
  assert.equal(magic.rule, '-opencode-magic-context');

  const enabled = await setPluginEnabled(fs, magic, true, { hasProject: true });
  assert.equal(enabled.enabled, true);
  assert.deepEqual(enabled.changedFiles, ['opencode.jsonc']);
  const updated = fs.files.get('opencode.jsonc')!;
  assert.ok(updated.includes('// 项目覆盖'), '注释保留');
  assert.deepEqual((parseJsonc(updated) as { plugins: string[] }).plugins, []);

  scan = await discoverPlugins(fs, { hasProject: true });
  magic = findItem(scan.items, (item) => item.name === '@cortexkit/opencode-magic-context');
  assert.equal(magic.enabled, true);
});

test('setPluginEnabled：禁用被项目级声明重新启用的全局插件时写入项目配置（最后生效规则所在文件）', async () => {
  const files = {
    ...toggleFixture().files,
    'opencode.jsonc': '{\n  "plugins": ["opencode-magic-context"]\n}\n',
  };
  const fs = createMemFs({ files });
  let scan = await discoverPlugins(fs, { hasProject: true });
  let magic = findItem(scan.items, (item) => item.name === '@cortexkit/opencode-magic-context');
  assert.equal(magic.enabled, true);

  const disabled = await setPluginEnabled(fs, magic, false, { hasProject: true });
  assert.equal(disabled.enabled, false);
  assert.deepEqual(disabled.changedFiles, ['opencode.jsonc']);
  assert.deepEqual((parseJsonc(fs.files.get('opencode.jsonc')!) as { plugins: string[] }).plugins, [
    'opencode-magic-context',
    '-opencode-magic-context',
  ]);
  scan = await discoverPlugins(fs, { hasProject: true });
  magic = findItem(scan.items, (item) => item.name === '@cortexkit/opencode-magic-context');
  assert.equal(magic.enabled, false);
  assert.equal(magic.rule, '-opencode-magic-context');
});

test('setPluginEnabled：通配禁用（-*）后启用——npm 复用声明规格，本地插件用插件 ID', async () => {
  const base = toggleFixture().files;
  delete base[`${GLOBAL}/opencode.json`];
  const files = {
    ...base,
    [`${GLOBAL}/opencode.json`]: JSON.stringify({
      plugins: ['@cortexkit/opencode-magic-context@latest', './extra/greeter', '-*'],
    }),
  };
  const fs = createMemFs({ files });
  let scan = await discoverPlugins(fs, { hasProject: true });
  let magic = findItem(scan.items, (item) => item.name === '@cortexkit/opencode-magic-context');
  let greeter = findItem(scan.items, (item) => item.name === 'greeter');
  assert.equal(magic.enabled, false);
  assert.equal(greeter.enabled, false);
  assert.equal(magic.rule, '-*');

  // 启用 npm 插件：追加原声明规格（同时让后续规则匹配到它的 ID）
  const magicEnabled = await setPluginEnabled(fs, magic, true, { hasProject: true });
  assert.equal(magicEnabled.enabled, true);
  assert.deepEqual((parseJsonc(fs.files.get(`${GLOBAL}/opencode.json`)!) as { plugins: string[] }).plugins, [
    '@cortexkit/opencode-magic-context@latest',
    './extra/greeter',
    '-*',
    '@cortexkit/opencode-magic-context@latest',
  ]);

  // 启用本地插件（ID 与目录名不同）：追加插件 ID
  const greeterEnabled = await setPluginEnabled(fs, greeter, true, { hasProject: true });
  assert.equal(greeterEnabled.enabled, true);
  assert.equal(greeterEnabled.target, 'greeter-id');
  assert.deepEqual((parseJsonc(fs.files.get(`${GLOBAL}/opencode.json`)!) as { plugins: string[] }).plugins, [
    '@cortexkit/opencode-magic-context@latest',
    './extra/greeter',
    '-*',
    '@cortexkit/opencode-magic-context@latest',
    'greeter-id',
  ]);

  scan = await discoverPlugins(fs, { hasProject: true });
  magic = findItem(scan.items, (item) => item.name === '@cortexkit/opencode-magic-context');
  greeter = findItem(scan.items, (item) => item.name === 'greeter');
  assert.equal(magic.enabled, true);
  assert.equal(greeter.enabled, true);
});

test('setPluginEnabled：无 id 的目录插件无法开关；配置损坏时拒绝写入', async () => {
  const fs = createMemFs(toggleFixture());
  let scan = await discoverPlugins(fs, { hasProject: true });
  const noId = findItem(scan.items, (item) => item.name === 'no-id.js');
  assert.equal(noId.id, undefined);
  assert.equal(noId.idChecked, true);
  assert.deepEqual(ruleIdsForItem(noId), []);
  await assert.rejects(() => setPluginEnabled(fs, noId, false, { hasProject: true }), /无法确定该插件的 ID/);
  assert.equal(fs.written.length, 0);

  const broken = createMemFs({
    files: { ...toggleFixture().files, 'opencode.json': '{ "plugins": [ broken' },
  });
  const brokenScan = await discoverPlugins(broken, { hasProject: true });
  const concise = findItem(brokenScan.items, (item) => item.name === 'concise.ts');
  await assert.rejects(() => setPluginEnabled(broken, concise, false, { hasProject: true }), /解析失败/);
  assert.equal(broken.written.length, 0);
});
