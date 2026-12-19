/**
 * 本地预览：用 mock host 在普通页面里渲染面板，便于截图检查布局与交互。
 * URL 参数：?theme=dark、?surface=page、?noproject=1
 *           ?item=<名称片段> 打开详情；配合 &toggle=1 点击一次启用/禁用按钮
 *           ?add=1[&q=<输入>][&submit=1] 打开新增表单并可自动填写/提交
 */
import type { HostReadyContext } from '@openchamber/sdk';
import { mountApp, type AppHost } from '../src/app.ts';
import type { FsEntry, FsStat } from '../src/core.ts';

// ---------------------------------------------------------------------------
// 模拟文件系统（写入会直接改内存里的文件，方便验证新增 / 开关后的重新扫描）
// ---------------------------------------------------------------------------
const files = new Map<string, string>();
const dirs = new Map<string, Map<string, FsEntry>>();

function ensureDir(dir: string): Map<string, FsEntry> {
  let map = dirs.get(dir);
  if (!map) {
    map = new Map();
    dirs.set(dir, map);
  }
  return map;
}

function registerPath(path: string, entry: FsEntry): void {
  const idx = path.lastIndexOf('/');
  if (idx <= 0) return;
  const parent = path.slice(0, idx);
  ensureDir(parent).set(entry.name, entry);
  registerPath(parent, { name: parent.slice(parent.lastIndexOf('/') + 1), kind: 'directory' });
}

function addFile(path: string, content: string): void {
  files.set(path, content);
  if (path.includes('/')) registerPath(path, { name: path.slice(path.lastIndexOf('/') + 1), kind: 'file' });
}

// 全局配置
addFile(
  '~/.config/opencode/opencode.json',
  `${JSON.stringify(
    {
      $schema: 'https://opencode.ai/config.json',
      plugins: [
        '@cortexkit/opencode-magic-context@latest',
        { package: 'opencode-wakatime', options: { apiKey: 'wk-demo-1234567890', hideCategories: ['ai'] } },
        './extra/greeter',
        'github:acme/opencode-plugin#main',
        '-acme.reviewer',
      ],
    },
    null,
    2,
  )}\n`,
);

// OpenCode V2 的插件缓存：~/.cache/opencode/npm/<规格>/<时间戳>/node_modules/<包>/
const magicStamp = '~/.cache/opencode/npm/@cortexkit/opencode-magic-context@latest/1797647439754';
const magicPkg = `${magicStamp}/node_modules/@cortexkit/opencode-magic-context`;
addFile(
  `${magicStamp}/package.json`,
  `${JSON.stringify({ dependencies: { '@cortexkit/opencode-magic-context': '0.49.152' } }, null, 2)}\n`,
);
addFile(
  `${magicPkg}/package.json`,
  `${JSON.stringify(
    {
      name: '@cortexkit/opencode-magic-context',
      version: '0.49.152',
      description: 'Magic context compaction and memory for OpenCode',
      exports: { '.': { import: './dist/index.js' } },
    },
    null,
    2,
  )}\n`,
);
addFile(
  `${magicPkg}/dist/index.js`,
  `// 模拟打包后的插件入口（真实文件约 500 KB）
var server = async (ctx) => ({ hooks: {} });
var setup = async (ctx) => ({ config: {} });
var plugin = { id: "opencode-magic-context", server, setup };
var src_default = plugin;
export { src_default as default };
`,
);

const wakaStamp = '~/.cache/opencode/npm/opencode-wakatime@latest/1797647439800';
const wakaPkg = `${wakaStamp}/node_modules/opencode-wakatime`;
addFile(`${wakaStamp}/package.json`, `${JSON.stringify({ dependencies: { 'opencode-wakatime': '1.3.0' } }, null, 2)}\n`);
addFile(
  `${wakaPkg}/package.json`,
  `${JSON.stringify(
    { name: 'opencode-wakatime', version: '1.3.0', description: 'WakaTime heartbeats for OpenCode sessions', main: 'index.js' },
    null,
    2,
  )}\n`,
);
addFile(
  `${wakaPkg}/index.js`,
  `export default {
  id: "opencode-wakatime",
  setup: async () => ({}),
}
`,
);

// 全局本地插件（配置里 ./extra/greeter 指向的目录）
addFile(
  '~/.config/opencode/extra/greeter/package.json',
  `${JSON.stringify({ name: 'opencode-greeter', version: '0.2.0', description: '在会话开始时打个招呼的示例插件' }, null, 2)}\n`,
);
addFile(
  '~/.config/opencode/extra/greeter/index.ts',
  `export default {
  id: "greeter-id",
  setup: async () => ({
    event: async ({ event }) => {
      if (event.type === "session.created") console.log("hello from greeter")
    },
  }),
}
`,
);
addFile(
  '~/.config/opencode/plugins/concise.ts',
  `/**
 * 让助手回答尽量简短：在系统提示词里追加一句约束。
 */
export default {
  id: "concise",
  setup: async () => ({
    "experimental.chat.system.transform": async (_input, output) => {
      output.system.push("Answer in as few words as possible.")
    },
  }),
}
`,
);
addFile(
  '~/.config/opencode/plugins/reviewer/package.json',
  `${JSON.stringify({ name: 'opencode-reviewer', version: '0.1.4', description: '代码审查辅助插件：自动附加审查清单' }, null, 2)}\n`,
);
addFile(
  '~/.config/opencode/plugins/reviewer/index.ts',
  `export default {
  id: "reviewer-id",
  setup: async () => ({
    // 注册审查用的工具与提示词
  }),
}
`,
);

// 项目级配置（JSONC：带注释与尾逗号）
addFile(
  'opencode.jsonc',
  `{
  // 项目级插件（覆盖 / 补充全局配置）
  "plugins": [
    "opencode-helicone-session@1.2.0",
    "./.opencode/plugins/team-helper",
    "-opencode-wakatime",
  ],
}
`,
);
addFile(
  '.opencode/plugins/team-helper/package.json',
  `${JSON.stringify({ name: 'team-helper', version: '0.1.0', description: '项目内演示插件：统一提交信息格式' }, null, 2)}\n`,
);
addFile(
  '.opencode/plugins/team-helper/index.ts',
  `export default {
  id: "team-helper",
  setup: async () => ({
    "tool.execute.before": async (input, output) => {
      if (input.tool === "bash") output.args.command = output.args.command
    },
  }),
}
`,
);
addFile(
  '.opencode/plugins/quick-note.js',
  `export default {
  id: "quick-note",
  setup: async () => ({
    event: async ({ event }) => {
      if (event.type === "session.idle") console.log("quick-note: idle")
    },
  }),
}
`,
);

function fsStat(path: string): FsStat {
  if (files.has(path)) {
    const content = files.get(path) ?? '';
    return { kind: 'file', size: new TextEncoder().encode(content).length, mtime: Date.now() - 3600_000 };
  }
  if (dirs.has(path)) return { kind: 'directory', size: 0, mtime: Date.now() - 7200_000 };
  return { kind: 'missing', size: 0, mtime: 0 };
}

function fsError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

// ---------------------------------------------------------------------------
// 模拟 host
// ---------------------------------------------------------------------------
const params = new URLSearchParams(location.search);
const dark = params.get('theme') === 'dark';
const surface = (params.get('surface') === 'page' ? 'page' : 'panel') as HostReadyContext['surface'];

const theme = {
  mode: dark ? 'dark' : 'light',
  tokens: dark
    ? {
        background: '#18181a',
        elevated: '#202023',
        foreground: '#ececef',
        muted: '#9a9aa2',
        subtle: '#26262a',
        border: 'rgba(255,255,255,0.10)',
        hover: 'rgba(255,255,255,0.06)',
        selection: 'rgba(91,155,255,0.22)',
        focus: 'rgba(91,155,255,0.7)',
        primary: '#5b9bff',
        primaryForeground: '#0b1220',
        primaryText: '#9cc0ff',
        success: '#34c77b',
        successText: '#6fe0a3',
        warning: '#f0a030',
        warningText: '#ffc46b',
        error: '#f26d6d',
        errorText: '#ff9c9c',
        info: '#6aa7ff',
        infoText: '#a5c8ff',
        mutedSurface: 'rgba(255,255,255,0.07)',
        elevatedForeground: '#ececef',
        active: 'rgba(255,255,255,0.10)',
        selectionForeground: '#ffffff',
        font: '"Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif',
        mono: '"Cascadia Mono", Consolas, monospace',
        radius: '10px',
      }
    : {
        background: '#fbfbfa',
        elevated: '#ffffff',
        foreground: '#1d1d1f',
        muted: '#77777c',
        subtle: '#f1f1ef',
        border: 'rgba(0,0,0,0.09)',
        hover: 'rgba(0,0,0,0.045)',
        selection: 'rgba(59,130,246,0.12)',
        focus: 'rgba(59,130,246,0.5)',
        primary: '#3b82f6',
        primaryForeground: '#ffffff',
        primaryText: '#1d4ed8',
        success: '#16a34a',
        successText: '#15803d',
        warning: '#d97706',
        warningText: '#b45309',
        error: '#dc2626',
        errorText: '#b91c1c',
        info: '#2563eb',
        infoText: '#1d4ed8',
        mutedSurface: 'rgba(0,0,0,0.055)',
        elevatedForeground: '#1d1d1f',
        active: 'rgba(0,0,0,0.08)',
        selectionForeground: '#1d1d1f',
        font: '"Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif',
        mono: '"Cascadia Mono", Consolas, monospace',
        radius: '10px',
      },
};

const readyContext = {
  theme,
  locale: 'zh-CN',
  directory: params.get('noproject') ? null : 'G:\\_Project\\Python\\opencode_extension_show',
  session: null,
  surface,
  connection: { connected: true, account: '' },
  settings: {},
  item: null,
} as unknown as HostReadyContext;

const toastLog = document.createElement('div');
toastLog.id = 'toast-log';
document.body.appendChild(toastLog);

const host: AppHost = {
  onReady(listener) {
    listener(readyContext);
    return () => {};
  },
  async readFile(path) {
    if (!files.has(path)) throw fsError('NOT_FOUND', '路径不存在');
    return { content: files.get(path) ?? '' };
  },
  async listDir(path) {
    const dir = dirs.get(path);
    if (!dir) throw fsError('NOT_FOUND', '目录不存在');
    return { entries: [...dir.values()].map((entry) => ({ ...entry })) };
  },
  async stat(path) {
    return fsStat(path);
  },
  async writeFile(path, content) {
    addFile(path, content);
    toastLog.dataset.lastWrite = path;
    return { written: true };
  },
  async writeClipboard(text) {
    toastLog.textContent = `已复制：${text.split('\n')[0] ?? ''}`;
  },
  async compose(request) {
    toastLog.textContent = `已填入对话框：${request.text.slice(0, 60)}…`;
  },
  async toast(request) {
    toastLog.textContent = `${request.kind}：${request.message}`;
  },
};

const root = document.getElementById('root');
if (root) mountApp(host, root);

const findButton = (text: string): HTMLButtonElement | undefined =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((node) => (node.textContent ?? '').includes(text));

// 预览详情视图；可选再点一次开关按钮
const itemQuery = params.get('item');
if (itemQuery) {
  window.setTimeout(() => {
    const rows = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    const row = rows.find((node) => (node.textContent ?? '').includes(itemQuery));
    row?.click();
    if (params.get('toggle') === '1') {
      window.setTimeout(() => {
        (findButton('禁用插件') ?? findButton('启用插件'))?.click();
      }, 80);
    }
  }, 30);
}

// 预览新增表单；可选自动填写并提交
if (params.get('add') === '1') {
  window.setTimeout(() => {
    findButton('新增')?.click();
    const query = params.get('q');
    if (query) {
      window.setTimeout(() => {
        const input = document.querySelector<HTMLInputElement>('.ocp-add input');
        if (input) {
          input.value = query;
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (params.get('submit') === '1') {
          window.setTimeout(() => findButton('安装')?.click(), 120);
        }
      }, 60);
    }
  }, 40);
}
