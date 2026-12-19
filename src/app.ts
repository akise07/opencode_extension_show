/**
 * 面板 UI：用 @openchamber/sdk/ui 搭出「OpenCode 插件」视图。
 * 通过 AppHost 注入 host 能力，便于在 dev/preview.ts 中用 mock host 做界面预览。
 */
import type { HostReadyContext } from '@openchamber/sdk';
import {
  applyHostReady,
  mountBanner,
  mountButton,
  mountEmpty,
  mountList,
  mountSearchField,
  mountSeparator,
  mountSpinner,
  mountTabs,
  mountTextField,
  type BannerProps,
  type ButtonHandle,
  type ListItem,
  type SearchFieldHandle,
  type TabsHandle,
  type TabsProps,
  type TextFieldHandle,
  type Tone,
} from '@openchamber/sdk/ui';
import {
  clipPreview,
  describeError,
  discoverPlugins,
  formatBytes,
  isExactNpmVersion,
  redactOptions,
  ruleIdsForItem,
  type EntryKind,
  type FsBridge,
  type Origin,
  type PluginItem,
  type ScanResult,
} from './core.ts';
import {
  addPluginSpec,
  parseAddInput,
  resolveAddTarget,
  setPluginEnabled,
  type WritableFs,
} from './mutate.ts';

/** 面板实际用到的 host 能力（HostClient 结构兼容）。 */
export interface AppHost {
  onReady(listener: (context: HostReadyContext) => void): () => void;
  readFile(path: string): Promise<{ content: string }>;
  listDir(path: string): Promise<{ entries: { name: string; kind: 'file' | 'directory' | 'other' }[] }>;
  stat(path: string): Promise<{ kind: 'file' | 'directory' | 'other' | 'missing'; size: number; mtime: number }>;
  writeFile(path: string, content: string): Promise<unknown>;
  writeClipboard(text: string): Promise<void>;
  compose(request: { text: string; mode?: 'append' | 'replace' }): Promise<void>;
  toast(request: { kind: 'info' | 'success' | 'error'; message: string }): Promise<void>;
}

type TabId = 'all' | 'global' | 'project';

interface PreviewState {
  key: string;
  status: 'loading' | 'ready' | 'error';
  text?: string;
  truncated?: boolean;
  lineCount?: number;
  message?: string;
}

interface State {
  directory: string | null;
  tab: TabId;
  query: string;
  loading: boolean;
  result: ScanResult | null;
  scannedAt: number | null;
  error: string | null;
  selectedKey: string | null;
  preview: PreviewState | null;
  /** 是否正在显示「新增插件」表单。 */
  adding: boolean;
  addInput: string;
  addScope: Origin;
  addError: string | null;
  addBusy: boolean;
  toggleBusy: boolean;
}

const KIND_LABEL: Record<EntryKind, string> = {
  npm: 'npm 包',
  local: '本地路径',
  git: 'Git / URL',
  control: '开关规则',
  'dir-file': '插件文件',
  'dir-package': '插件包',
  unknown: '未识别条目',
};

const KIND_HINT: Record<EntryKind, string> = {
  npm: '在 opencode.json(c) 的 plugins 字段中声明的 npm 包。OpenCode 启动时会把它们安装到 ~/.cache/opencode/npm。',
  local: '配置里直接指向的本地插件目录或文件。',
  git: '以 GitHub 仓库 / Git 地址形式声明的插件，由 OpenCode 下载安装。',
  control: 'plugins 数组里的启用 / 禁用规则（-id、* 或前缀通配），用于开关其它插件，本身不是插件。',
  'dir-file': '放在插件目录中的单文件插件，OpenCode 启动时自动加载。',
  'dir-package': '放在 plugins/ 目录中的插件包（含 package.json 或 index / server 入口），自动加载。',
  unknown: '无法识别的插件声明，OpenCode 可能会忽略它。',
};

const LEADING: Record<EntryKind, string> = {
  npm: 'npm',
  local: '路径',
  git: 'git',
  control: '规则',
  'dir-file': 'TS',
  'dir-package': '包',
  unknown: '?',
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function fileName(path: string | undefined): string {
  if (!path) return '';
  const trimmed = path.replace(/[\\/]+$/, '');
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function displayPath(path: string): string {
  const prefix = '~/.config/opencode/';
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function projectName(directory: string | null): string {
  return fileName(directory ?? '') || '当前项目';
}

function originLabel(origin: Origin): string {
  return origin === 'global' ? '全局' : '当前项目';
}

function leadingOf(item: PluginItem): string {
  if (item.kind === 'dir-file') {
    const ext = fileName(item.name).split('.').pop();
    return ext ? ext.toUpperCase() : LEADING[item.kind];
  }
  return LEADING[item.kind];
}

function badgeOf(item: PluginItem): { label: string; tone: Tone } {
  if (item.kind === 'control') {
    return item.control?.enable
      ? { label: '启用规则', tone: 'info' }
      : { label: '禁用规则', tone: 'warning' };
  }
  if (!item.enabled) return { label: '已禁用', tone: 'neutral' };
  return { label: '已启用', tone: 'success' };
}

function versionOf(item: PluginItem): string | undefined {
  if (item.kind === 'control') return undefined;
  if (item.version) return `v${item.version}`;
  return undefined;
}

function metaOf(item: PluginItem): string | undefined {
  if (item.kind === 'control') return undefined;
  const version = versionOf(item);
  if (version) return version;
  if (item.kind === 'dir-file' || item.kind === 'dir-package') return formatBytes(item.size);
  return undefined;
}

function subtitleOf(item: PluginItem): string {
  if (item.kind === 'control') {
    const target = item.control?.target ?? '';
    const action = item.control?.enable ? '启用' : '禁用';
    const scope = target === '*' ? '全部插件' : `匹配 ${target} 的插件`;
    return `${fileName(item.configFile)} · ${action}${scope}`;
  }
  if (item.source === 'config') {
    const file = fileName(item.configFile);
    if (item.kind === 'npm') {
      const tail = item.packageName && item.packageName !== item.name ? ` · ${item.packageName}` : '';
      return `${file} · npm 包${tail}`;
    }
    if (item.kind === 'local' && item.path) {
      return `${file} · ${item.path}`;
    }
    return `${file} · ${KIND_LABEL[item.kind]}`;
  }
  const where = displayPath(item.path ?? item.name);
  const legacy = item.legacy ? ' · 旧版 V1 目录' : ' · 自动发现';
  return `${where}${legacy}`;
}

function toListItem(item: PluginItem): ListItem {
  return {
    id: item.key,
    leading: leadingOf(item),
    title: item.name,
    subtitle: subtitleOf(item),
    meta: metaOf(item),
    badge: badgeOf(item),
  };
}

function summaryText(item: PluginItem): string {
  const lines: string[] = [`OpenCode 插件：${item.name}`];
  if (item.kind === 'control') {
    const target = item.control?.target ?? '';
    lines.push(`类型：开关规则（${item.control?.enable ? '启用' : '禁用'} ${target === '*' ? '全部插件' : target}）`);
    lines.push(`声明：${item.spec ?? ''}`);
    if (item.configFile) lines.push(`来源：${item.configFile}`);
    return lines.join('\n');
  }
  if (item.spec && item.spec !== item.name) lines.push(`声明：${item.spec}`);
  lines.push(`类型：${KIND_LABEL[item.kind]}`);
  const from = item.source === 'config' ? item.configFile ?? '' : '目录自动发现';
  lines.push(`来源：${originLabel(item.origin)} · ${from}`);
  if (item.id) lines.push(`插件 ID：${item.id}`);
  if (item.packageName && item.packageName !== item.name) lines.push(`包名：${item.packageName}`);
  if (item.path) lines.push(`路径：${item.path}`);
  if (item.entryHint) lines.push(`入口：${item.entryHint}`);
  if (item.version) {
    const cached = item.kind === 'npm' || item.kind === 'git' ? (item.cached ? '（已缓存）' : '（未安装）') : '';
    lines.push(`版本：${item.version}${cached}`);
  }
  if (item.description) lines.push(`描述：${item.description}`);
  lines.push(`状态：${item.enabled ? '已启用' : '已禁用'}${item.rule ? `（规则 ${item.rule}）` : ''}`);
  return lines.join('\n');
}

function askPrompt(item: PluginItem): string {
  const parts: string[] = [`请帮我分析这个 OpenCode 插件：${item.name}`];
  if (item.spec && item.spec !== item.name) parts.push(`（声明：${item.spec}）`);
  parts.push(`，来源：${originLabel(item.origin)} · ${item.source === 'config' ? item.configFile ?? '' : '目录自动发现'}`);
  if (item.id) parts.push(`，插件 ID：${item.id}`);
  if (item.path) parts.push(`，路径：${item.path}`);
  parts.push('。它做了什么？注册了哪些工具或钩子？');
  return parts.join('');
}

function formatTime(mtime: number | undefined): string | undefined {
  if (!mtime || !Number.isFinite(mtime)) return undefined;
  const ms = mtime < 1e12 ? mtime * 1000 : mtime;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return undefined;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatClock(ts: number): string {
  const date = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function makePill(label: string, tone: Tone): HTMLElement {
  const node = el('span', 'ocp-pill', label);
  node.dataset.tone = tone;
  return node;
}

export function mountApp(host: AppHost, root: HTMLElement): void {
  const state: State = {
    directory: null,
    tab: 'all',
    query: '',
    loading: false,
    result: null,
    scannedAt: null,
    error: null,
    selectedKey: null,
    preview: null,
    adding: false,
    addInput: '',
    addScope: 'global',
    addError: null,
    addBusy: false,
    toggleBusy: false,
  };

  const fs: FsBridge = {
    readFile: (path) => host.readFile(path),
    listDir: (path) => host.listDir(path),
    stat: (path) => host.stat(path),
  };
  const fsWritable: WritableFs = {
    ...fs,
    writeFile: (path, content) => host.writeFile(path, content),
  };

  let mounted = false;
  let lastDirectory: string | null | undefined = undefined;
  let scanGeneration = 0;
  let addPreviewGeneration = 0;
  const settleTimers: Array<ReturnType<typeof setTimeout>> = [];

  let appEl!: HTMLElement;
  let scrollEl!: HTMLElement;
  let subtitleEl!: HTMLElement;
  let footerEl!: HTMLElement;
  let refreshButton!: ButtonHandle;
  let tabs!: TabsHandle;
  let search!: SearchFieldHandle;
  let bannerSlot!: HTMLElement;
  let dynamicSlot!: HTMLElement;
  let addSlot!: HTMLElement;
  let addInputField!: TextFieldHandle;
  let addScopeTabs!: TabsHandle;
  let addSpecEl!: HTMLElement;
  let addFileEl!: HTMLElement;
  let addInstallButton!: ButtonHandle;
  const addDisposers: Array<() => void> = [];
  const disposers: Array<() => void> = [];

  const addDisposer = (dispose: () => void) => {
    disposers.push(dispose);
  };

  const resetDynamic = () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose();
      } catch {
        // 忽略卸载时的异常
      }
    }
    bannerSlot.replaceChildren();
    dynamicSlot.replaceChildren();
  };

  const safeToast = async (kind: 'info' | 'success' | 'error', message: string) => {
    try {
      await host.toast({ kind, message });
    } catch {
      // 忽略 toast 失败
    }
  };

  const clearSettleTimers = () => {
    while (settleTimers.length > 0) {
      const timer = settleTimers.pop();
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  const scrollToTop = () => {
    scrollEl?.scrollTo({ top: 0 });
  };

  const tabItems = (): TabsProps['items'] => [
    { id: 'all', label: '全部', count: state.result?.counts.total },
    { id: 'global', label: '全局', count: state.result?.counts.global },
    { id: 'project', label: '项目', count: state.result?.counts.project },
  ];

  const updateChrome = () => {
    const result = state.result;
    if (state.loading && !result) {
      subtitleEl.textContent = '正在读取 OpenCode 配置…';
    } else if (result) {
      const { counts } = result;
      const parts = [`${counts.total} 个插件`];
      if (counts.disabled > 0) parts.push(`已禁用 ${counts.disabled}`);
      if (counts.controls > 0) parts.push(`${counts.controls} 条开关规则`);
      subtitleEl.textContent = parts.join(' · ');
    } else {
      subtitleEl.textContent = '读取 opencode.json(c) 与 plugins 目录';
    }
    if (mounted) tabs.update({ items: tabItems(), activeId: state.tab });
    footerEl.textContent = state.scannedAt
      ? `开关与新增会写入 OpenCode 配置 · 最近读取 ${formatClock(state.scannedAt)}`
      : '开关与新增会写入 OpenCode 配置文件';
  };

  const renderBanners = () => {
    const addBanner = (props: BannerProps) => {
      const slot = el('div', 'ocp-banner');
      bannerSlot.appendChild(slot);
      addDisposer(mountBanner(slot, props).dispose);
    };
    if (state.error) {
      addBanner({ tone: 'error', title: '读取失败', body: state.error });
    }
    const problems = state.result?.problems ?? [];
    const errors = problems.filter((p) => p.level === 'error');
    const warnings = problems.filter((p) => p.level !== 'error');
    const describe = (list: typeof problems) => {
      const lines = list.slice(0, 3).map((p) => `${displayPath(p.file)}：${p.message}`);
      if (list.length > 3) lines.push(`…等共 ${list.length} 处`);
      return lines.join('\n');
    };
    if (errors.length > 0) {
      addBanner({ tone: 'error', title: `${errors.length} 个路径无法访问`, body: describe(errors) });
    }
    if (warnings.length > 0) {
      addBanner({ tone: 'warning', title: `有 ${warnings.length} 处未能解析`, body: describe(warnings) });
    }
    if (!state.directory && !state.error) {
      addBanner({
        tone: 'info',
        title: '未打开项目',
        body: '当前只显示全局插件（~/.config/opencode）。打开一个项目后，可同时查看项目级配置与 .opencode/plugins。',
      });
    }
  };

  const addEmpty = (props: Parameters<typeof mountEmpty>[1]) => {
    const slot = el('div', 'ocp-empty');
    dynamicSlot.appendChild(slot);
    addDisposer(mountEmpty(slot, props).dispose);
  };

  const loadPreview = async (item: PluginItem) => {
    const entryPath = item.entryPath;
    if (!item.previewable || !entryPath) return;
    if (state.selectedKey !== item.key) return;
    state.preview = { key: item.key, status: 'loading' };
    renderDynamic();
    try {
      const { content } = await host.readFile(entryPath);
      if (state.selectedKey !== item.key) return;
      const clipped = clipPreview(content, 80, 8000);
      state.preview = {
        key: item.key,
        status: 'ready',
        text: clipped.text,
        truncated: clipped.truncated,
        lineCount: content.split(/\r?\n/).length,
      };
    } catch (error) {
      if (state.selectedKey !== item.key) return;
      state.preview = { key: item.key, status: 'error', message: describeError(error) };
    }
    if (state.selectedKey === item.key) renderDynamic();
  };

  const openDetail = (key: string) => {
    const item = state.result?.items.find((entry) => entry.key === key);
    if (!item) return;
    state.adding = false;
    state.selectedKey = key;
    state.preview = null;
    scrollToTop();
    renderDynamic();
    if (item.previewable && item.entryPath) void loadPreview(item);
  };

  const closeDetail = () => {
    state.selectedKey = null;
    state.preview = null;
    scrollToTop();
    renderDynamic();
  };

  const copyInfo = async (item: PluginItem) => {
    try {
      await host.writeClipboard(summaryText(item));
      await safeToast('success', '已复制插件信息');
    } catch (error) {
      await safeToast('error', `复制失败：${describeError(error)}`);
    }
  };

  const askInChat = async (item: PluginItem) => {
    try {
      await host.compose({ text: askPrompt(item) });
      await safeToast('success', '已填入对话框，可直接发送');
    } catch (error) {
      await safeToast('error', `无法写入对话框：${describeError(error)}`);
    }
  };

  const toggleItem = async (item: PluginItem) => {
    if (state.toggleBusy) return;
    const wantEnabled = !item.enabled;
    state.toggleBusy = true;
    renderDynamic();
    try {
      const result = await setPluginEnabled(fsWritable, item, wantEnabled, {
        hasProject: Boolean(state.directory),
      });
      state.toggleBusy = false;
      const verb = result.enabled ? '已启用' : '已禁用';
      await safeToast('success', `${verb} ${item.name}`);
      await rescan(true);
    } catch (error) {
      state.toggleBusy = false;
      renderDynamic();
      await safeToast('error', describeError(error));
    }
  };

  const detailRows = (item: PluginItem): Array<{ label: string; value: string; mono?: boolean; block?: boolean }> => {
    const rows: Array<{ label: string; value: string; mono?: boolean; block?: boolean }> = [];
    rows.push({
      label: '来源',
      value: item.source === 'config' ? `${originLabel(item.origin)} · ${item.configFile ?? ''}` : `${originLabel(item.origin)} · 目录自动发现`,
      mono: item.source === 'config',
    });
    rows.push({ label: '类型', value: KIND_LABEL[item.kind] });

    if (item.kind === 'control') {
      const target = item.control?.target ?? '';
      const action = item.control?.enable ? '启用' : '禁用';
      rows.push({ label: '作用', value: `把${target === '*' ? '全部插件' : ` ID 匹配 ${target} 的插件`}设为${action}` });
      if (item.spec) rows.push({ label: '声明', value: item.spec, mono: true });
      rows.push({ label: '说明', value: 'plugins 数组按顺序处理，后面的规则会覆盖前面的同名规则。', block: true });
      return rows;
    }

    if (item.spec && item.spec !== item.name) rows.push({ label: '声明', value: item.spec, mono: true });
    if (item.packageName && item.packageName !== item.name) rows.push({ label: '包名', value: item.packageName, mono: true });
    if (item.id) rows.push({ label: '插件 ID', value: item.id, mono: true });
    else if (item.idChecked) rows.push({ label: '插件 ID', value: '未声明（入口源码里没有 id 字段）' });
    else if (item.idGuess) rows.push({ label: '插件 ID', value: `${item.idGuess}（推断，未从源码确认）` });
    if (item.path) rows.push({ label: '路径', value: item.path, mono: true });
    if (item.entryHint) rows.push({ label: '入口', value: item.entryHint, mono: true });
    if (item.version) {
      let value = `v${item.version}`;
      if (item.kind === 'npm' || item.kind === 'git') {
        value += item.cached ? '（已下载到本机缓存）' : '（仅声明，尚未下载安装）';
      }
      rows.push({ label: '版本', value });
    }
    if (item.kind === 'npm' || item.kind === 'git') {
      if (item.cached) {
        rows.push({ label: '安装', value: `已缓存${item.cacheKey ? ` · ${item.cacheKey}` : ''}` });
      } else {
        rows.push({ label: '安装', value: '未在 ~/.cache/opencode/npm 中找到；OpenCode 启动或配置重载时会自动下载安装' });
      }
    }
    if (item.description) rows.push({ label: '描述', value: item.description, block: true });
    const status = item.enabled
      ? item.rule
        ? `已启用（由规则 ${item.rule} 重新启用）`
        : '已启用'
      : `已禁用${item.rule ? `（由规则 ${item.rule} 禁用）` : ''}`;
    rows.push({ label: '状态', value: status });
    if (item.size !== undefined) rows.push({ label: '大小', value: formatBytes(item.size) ?? '' });
    const mtime = formatTime(item.mtime);
    if (mtime) rows.push({ label: '修改时间', value: mtime });
    if (item.options !== undefined) {
      let text: string;
      try {
        text = JSON.stringify(redactOptions(item.options), null, 2) ?? String(item.options);
      } catch {
        text = String(item.options);
      }
      rows.push({ label: '选项', value: text, mono: true, block: true });
    }
    if (item.kind === 'npm' && !item.cached && item.version && !isExactNpmVersion(item.version)) {
      rows.push({ label: '提示', value: `声明的版本范围是 ${item.version}；本机缓存中还没有读到已安装版本。`, block: true });
    }
    return rows;
  };

  const renderDetail = (item: PluginItem) => {
    const wrap = el('div', 'ocp-detail');
    dynamicSlot.appendChild(wrap);

    const topRow = el('div', 'ocp-detail-top');
    const backSlot = el('div');
    topRow.appendChild(backSlot);
    addDisposer(mountButton(backSlot, { label: '返回列表', variant: 'ghost', size: 'sm', onClick: closeDetail }).dispose);
    const badges = el('div', 'ocp-badges');
    badges.appendChild(makePill(KIND_LABEL[item.kind], 'neutral'));
    badges.appendChild(makePill(originLabel(item.origin), 'neutral'));
    const badge = badgeOf(item);
    badges.appendChild(makePill(badge.label, badge.tone));
    if (item.legacy) badges.appendChild(makePill('旧版 V1', 'neutral'));
    topRow.appendChild(badges);
    wrap.appendChild(topRow);

    const card = el('section', 'ocp-card');
    card.appendChild(el('div', 'ocp-detail-title', item.name));
    card.appendChild(el('div', 'ocp-detail-hint', KIND_HINT[item.kind]));

    const kv = el('dl', 'ocp-kv');
    for (const row of detailRows(item)) {
      kv.appendChild(el('dt', undefined, row.label));
      const dd = el('dd', row.block ? 'ocp-kv-block' : undefined);
      if (row.block && row.mono) {
        dd.appendChild(el('pre', 'ocp-pre ocp-pre-inline', row.value));
      } else {
        dd.appendChild(el('span', row.mono ? 'ocp-mono' : undefined, row.value));
      }
      kv.appendChild(dd);
    }
    card.appendChild(kv);
    wrap.appendChild(card);

    const actions = el('div', 'ocp-actions');
    const targetId = item.kind === 'control' ? undefined : ruleIdsForItem(item)[0];
    if (item.kind !== 'control') {
      const toggleSlot = el('div');
      actions.appendChild(toggleSlot);
      addDisposer(
        mountButton(toggleSlot, {
          label: item.enabled ? '禁用插件' : '启用插件',
          variant: item.enabled ? 'outline' : 'default',
          size: 'sm',
          disabled: !targetId || state.toggleBusy,
          loading: state.toggleBusy,
          onClick: () => void toggleItem(item),
        }).dispose,
      );
    }
    const copySlot = el('div');
    actions.appendChild(copySlot);
    addDisposer(
      mountButton(copySlot, {
        label: '复制信息',
        variant: 'outline',
        size: 'sm',
        onClick: () => void copyInfo(item),
      }).dispose,
    );
    if (item.kind !== 'control') {
      const askSlot = el('div');
      actions.appendChild(askSlot);
      addDisposer(
        mountButton(askSlot, {
          label: '在对话中询问',
          variant: 'secondary',
          size: 'sm',
          onClick: () => void askInChat(item),
        }).dispose,
      );
    }
    wrap.appendChild(actions);
    if (item.kind !== 'control' && !targetId) {
      wrap.appendChild(
        el(
          'div',
          'ocp-note',
          item.idChecked
            ? '插件入口没有声明 id，OpenCode 无法对它应用启用 / 禁用规则；可把插件文件移出 plugins/ 目录来停用。'
            : '未能确定该插件的 ID，OpenCode 无法通过配置开关它；可把插件文件移出 plugins/ 目录来停用。',
        ),
      );
    }

    if (item.kind !== 'control' && item.previewable && item.entryPath) {
      const sepSlot = el('div', 'ocp-sep');
      wrap.appendChild(sepSlot);
      addDisposer(
        mountSeparator(sepSlot, { label: `源码预览 · ${item.entryHint ?? fileName(item.entryPath)}` }).dispose,
      );
      const preview = state.preview && state.preview.key === item.key ? state.preview : null;
      if (!preview || preview.status === 'loading') {
        const loadingSlot = el('div', 'ocp-preview-loading');
        wrap.appendChild(loadingSlot);
        addDisposer(mountSpinner(loadingSlot, { size: 'sm', label: '读取源码…' }).dispose);
      } else if (preview.status === 'error') {
        wrap.appendChild(el('div', 'ocp-note', `无法读取源码：${preview.message ?? ''}`));
      } else {
        const pre = el('pre', 'ocp-pre');
        pre.tabIndex = 0;
        pre.textContent = preview.text ?? '';
        wrap.appendChild(pre);
        if (preview.truncated) {
          const total = preview.lineCount ? `（共 ${preview.lineCount} 行）` : '';
          wrap.appendChild(el('div', 'ocp-note', `内容较长，仅预览前 80 行${total}。`));
        }
      }
    }
  };

  const matchesTab = (item: PluginItem): boolean => {
    if (state.tab === 'all') return true;
    return item.origin === state.tab;
  };

  const matchesQuery = (item: PluginItem): boolean => {
    const query = state.query.trim().toLowerCase();
    if (!query) return true;
    const haystack = [
      item.name,
      item.id,
      item.idGuess,
      item.spec,
      item.path,
      item.configFile,
      item.description,
      item.version,
      item.packageName,
      subtitleOf(item),
      KIND_LABEL[item.kind],
    ]
      .filter(Boolean)
      .join('\n')
      .toLowerCase();
    return query.split(/\s+/).every((part) => haystack.includes(part));
  };

  const renderList = (result: ScanResult) => {
    const filtered = result.items.filter(matchesTab).filter(matchesQuery);

    if (filtered.length === 0) {
      if (state.query.trim()) {
        addEmpty({
          title: '没有匹配的条目',
          body: `没有找到包含「${state.query.trim()}」的插件或规则。`,
          action: { label: '清除搜索', onClick: () => clearSearch() },
        });
        return;
      }
      if (state.tab === 'project' && !state.directory) {
        addEmpty({
          title: '未打开项目',
          body: '打开一个项目后，这里会显示项目级 opencode.json(c) 与 .opencode/plugins 中的插件。',
        });
        return;
      }
      if (state.tab === 'global') {
        addEmpty({
          title: '没有全局插件',
          body: '点右上角「新增」从 GitHub 或 npm 安装；也可以在 ~/.config/opencode/opencode.json 的 plugins 字段或 ~/.config/opencode/plugins/ 目录中添加插件。',
          action: { label: '＋ 新增插件', onClick: openAddView },
        });
        return;
      }
      if (state.tab === 'project') {
        addEmpty({
          title: '当前项目没有插件',
          body: '点右上角「新增」并选择「当前项目」安装；也可以在项目根目录的 opencode.json(c) 或 .opencode/plugins/ 中添加。',
          action: { label: '＋ 新增插件', onClick: openAddView },
        });
        return;
      }
      addEmpty({
        title: '还没有发现 OpenCode 插件',
        body: '点「新增插件」输入 GitHub 仓库地址或 npm 包名即可安装；也可以手动编辑 opencode.json 的 plugins 字段。',
        action: { label: '＋ 新增插件', onClick: openAddView },
      });
      return;
    }

    const origins: Origin[] = state.tab === 'all' ? ['global', 'project'] : [state.tab];
    for (const origin of origins) {
      const group = filtered.filter((item) => item.origin === origin);
      if (group.length === 0) continue;
      const label = origin === 'global' ? '全局 · ~/.config/opencode' : `当前项目 · ${projectName(state.directory)}`;
      const section = el('section', 'ocp-section');
      dynamicSlot.appendChild(section);
      const sepSlot = el('div', 'ocp-sep');
      section.appendChild(sepSlot);
      addDisposer(mountSeparator(sepSlot, { label }).dispose);
      const listSlot = el('div', 'ocp-list');
      section.appendChild(listSlot);
      const handle = mountList(listSlot, {
        items: group.map(toListItem),
        selectedId: state.selectedKey,
        ariaLabel: label,
        onSelect: openDetail,
      });
      addDisposer(handle.dispose);
    }
  };

  // -------------------------------------------------------------------------
  // 新增插件表单
  // -------------------------------------------------------------------------

  const syncAddForm = () => {
    if (!mounted) return;
    if (!state.directory && state.addScope === 'project') state.addScope = 'global';
    const scopeItems: TabsProps['items'] = state.directory
      ? [
          { id: 'global', label: '全局' },
          { id: 'project', label: '当前项目' },
        ]
      : [{ id: 'global', label: '全局' }];
    addScopeTabs.update({ items: scopeItems, activeId: state.addScope });

    const parsed = parseAddInput(state.addInput);
    const valid = !('error' in parsed);
    const inlineError = valid || !state.addInput.trim() ? undefined : parsed.error;
    addInputField.update({
      value: state.addInput,
      error: state.addError ?? inlineError,
      helper:
        state.addError || inlineError
          ? undefined
          : '支持 https://github.com/owner/repo、含 /tree/<分支>/<子目录> 的链接、owner/repo、github: 规格或 npm 包名',
      disabled: state.addBusy,
    });
    addSpecEl.textContent = valid ? parsed.spec : '—';

    const generation = ++addPreviewGeneration;
    addFileEl.textContent = '…';
    void resolveAddTarget(fs, state.addScope)
      .then((target) => {
        if (generation !== addPreviewGeneration || !state.adding) return;
        addFileEl.textContent = `${target.path}${target.exists ? '' : '（将新建）'}`;
      })
      .catch(() => {
        if (generation !== addPreviewGeneration) return;
        addFileEl.textContent = state.addScope === 'global' ? '~/.config/opencode/opencode.json' : '.opencode/opencode.json';
      });

    const scopeInvalid = state.addScope === 'project' && !state.directory;
    addInstallButton.update({
      label: state.addBusy ? '写入中…' : '安装',
      loading: state.addBusy,
      disabled: !valid || state.addBusy || scopeInvalid,
    });
  };

  const openAddView = () => {
    if (state.addBusy) return;
    state.adding = true;
    state.selectedKey = null;
    state.preview = null;
    state.addInput = '';
    state.addScope = 'global';
    state.addError = null;
    addInputField.update({ value: '' });
    scrollToTop();
    renderDynamic();
  };

  const closeAddView = () => {
    if (state.addBusy) return;
    state.adding = false;
    state.addError = null;
    renderDynamic();
    scrollToTop();
  };

  const submitAdd = async () => {
    if (state.addBusy) return;
    const parsed = parseAddInput(state.addInput);
    if ('error' in parsed) {
      state.addError = parsed.error;
      syncAddForm();
      return;
    }
    state.addBusy = true;
    state.addError = null;
    syncAddForm();
    try {
      const result = await addPluginSpec(fsWritable, state.addInput, state.addScope, Boolean(state.directory));
      state.addBusy = false;
      state.adding = false;
      state.addInput = '';
      state.addScope = 'global';
      state.addError = null;
      addInputField.update({ value: '' });
      await safeToast('success', `已写入 ${result.file}，OpenCode 会自动从 GitHub / npm 下载并安装`);
      await rescan();
      scheduleSettleRescans();
    } catch (error) {
      state.addBusy = false;
      state.addError = describeError(error);
      syncAddForm();
      await safeToast('error', state.addError);
    }
  };

  const scheduleSettleRescans = () => {
    clearSettleTimers();
    // 写入配置后 OpenCode 会重载并在后台下载安装；隔几秒自动复查，等缓存出现
    for (const delay of [2500, 5000, 10000]) {
      settleTimers.push(
        setTimeout(() => {
          if (!state.addBusy) void rescan(true);
        }, delay),
      );
    }
  };

  const renderDynamic = () => {
    resetDynamic();
    renderBanners();
    appEl.classList.toggle('is-adding', state.adding);

    if (state.adding) {
      dynamicSlot.hidden = true;
      addSlot.hidden = false;
      syncAddForm();
      return;
    }
    dynamicSlot.hidden = false;
    addSlot.hidden = true;

    if (state.loading && !state.result) {
      const slot = el('div', 'ocp-loading');
      dynamicSlot.appendChild(slot);
      addDisposer(mountSpinner(slot, { label: '正在读取 OpenCode 插件…' }).dispose);
      return;
    }
    if (!state.result) {
      if (state.error) {
        addEmpty({
          title: '无法读取插件列表',
          body: '请确认安装扩展时已批准 files / filesystem 权限，然后点“刷新”。',
          action: { label: '重试', onClick: () => void rescan() },
        });
      }
      return;
    }

    const selected = state.selectedKey
      ? state.result.items.find((item) => item.key === state.selectedKey)
      : undefined;
    if (selected) {
      renderDetail(selected);
      return;
    }
    renderList(state.result);
  };

  const rescan = async (silent = false) => {
    const generation = ++scanGeneration;
    if (!silent) clearSettleTimers();
    state.loading = true;
    state.error = null;
    if (!silent) refreshButton.update({ loading: true });
    updateChrome();
    if (!silent || !state.result) renderDynamic();

    try {
      const result = await discoverPlugins(fs, { hasProject: Boolean(state.directory) });
      if (generation !== scanGeneration) return;
      state.result = result;
      state.loading = false;
      state.scannedAt = Date.now();
      if (state.selectedKey && !result.items.some((item) => item.key === state.selectedKey)) {
        state.selectedKey = null;
        state.preview = null;
      }
    } catch (error) {
      if (generation !== scanGeneration) return;
      state.loading = false;
      state.error = describeError(error);
      state.scannedAt = Date.now();
    }
    if (!silent) refreshButton.update({ loading: false });
    updateChrome();
    renderDynamic();
  };

  const clearSearch = () => {
    state.query = '';
    if (mounted) search.update({ value: '' });
    renderDynamic();
  };

  const mountAddForm = () => {
    addSlot = el('section', 'ocp-add');
    addSlot.hidden = true;
    scrollEl.appendChild(addSlot);

    const head = el('div', 'ocp-add-head');
    head.appendChild(el('h2', 'ocp-add-title', '新增 OpenCode 插件'));
    head.appendChild(
      el('p', 'ocp-add-sub', '输入 GitHub 仓库地址或 npm 包名，写入配置后由 OpenCode 自动下载并加载。'),
    );
    addSlot.appendChild(head);

    const fieldSlot = el('div', 'ocp-add-field');
    addSlot.appendChild(fieldSlot);
    addInputField = mountTextField(fieldSlot, {
      label: 'GitHub 地址或 npm 包名',
      value: '',
      placeholder: 'https://github.com/owner/repo',
      helper: '支持 https://github.com/owner/repo、含 /tree/<分支>/<子目录> 的链接、owner/repo、github: 规格或 npm 包名',
      onChange: (value) => {
        state.addInput = value;
        state.addError = null;
        syncAddForm();
      },
    });
    addDisposers.push(addInputField.dispose);

    const scopeBlock = el('div', 'ocp-add-scope');
    scopeBlock.appendChild(el('div', 'ocp-add-label', '安装范围'));
    const scopeSlot = el('div');
    scopeBlock.appendChild(scopeSlot);
    addSlot.appendChild(scopeBlock);
    addScopeTabs = mountTabs(scopeSlot, {
      items: [{ id: 'global', label: '全局' }],
      activeId: 'global',
      onChange: (id) => {
        if (id !== 'global' && id !== 'project') return;
        state.addScope = id;
        state.addError = null;
        syncAddForm();
      },
    });
    addDisposers.push(addScopeTabs.dispose);

    const preview = el('section', 'ocp-card ocp-add-preview');
    preview.appendChild(el('div', 'ocp-add-preview-title', '将写入'));
    const kv = el('dl', 'ocp-kv');
    kv.appendChild(el('dt', undefined, '规格'));
    const specDd = el('dd');
    addSpecEl = el('span', 'ocp-mono', '—');
    specDd.appendChild(addSpecEl);
    kv.appendChild(specDd);
    kv.appendChild(el('dt', undefined, '文件'));
    const fileDd = el('dd');
    addFileEl = el('span', 'ocp-mono', '…');
    fileDd.appendChild(addFileEl);
    kv.appendChild(fileDd);
    preview.appendChild(kv);
    addSlot.appendChild(preview);

    const actions = el('div', 'ocp-actions');
    const cancelSlot = el('div');
    actions.appendChild(cancelSlot);
    addDisposers.push(
      mountButton(cancelSlot, { label: '取消', variant: 'ghost', size: 'sm', onClick: closeAddView }).dispose,
    );
    const installSlot = el('div');
    actions.appendChild(installSlot);
    addInstallButton = mountButton(installSlot, {
      label: '安装',
      variant: 'default',
      size: 'sm',
      disabled: true,
      onClick: () => void submitAdd(),
    });
    addDisposers.push(addInstallButton.dispose);
    addSlot.appendChild(actions);

    addSlot.appendChild(
      el(
        'div',
        'ocp-note',
        '说明：本扩展只把插件规格写入配置文件（不会执行下载命令）。OpenCode 会在几秒内重载配置并自动从 GitHub / npm 下载安装到 ~/.cache/opencode/npm；安装完成后点“刷新”即可看到版本与描述。',
      ),
    );
  };

  const mountShell = () => {
    appEl = el('div', 'ocp-app');
    root.appendChild(appEl);

    const top = el('header', 'ocp-top');
    appEl.appendChild(top);

    const titleRow = el('div', 'ocp-titlebar');
    const heading = el('div', 'ocp-heading');
    heading.appendChild(el('h1', 'ocp-title', 'OpenCode 插件'));
    subtitleEl = el('div', 'ocp-sub', '读取 opencode.json(c) 与 plugins 目录');
    heading.appendChild(subtitleEl);
    const headButtons = el('div', 'ocp-headbtns');
    const addBtnSlot = el('div');
    const refreshSlot = el('div');
    headButtons.append(addBtnSlot, refreshSlot);
    titleRow.append(heading, headButtons);
    top.appendChild(titleRow);

    mountButton(addBtnSlot, {
      label: '＋ 新增',
      variant: 'default',
      size: 'sm',
      onClick: openAddView,
    });
    refreshButton = mountButton(refreshSlot, {
      label: '刷新',
      variant: 'secondary',
      size: 'sm',
      onClick: () => void rescan(),
    });

    const tabsSlot = el('div', 'ocp-tabs');
    top.appendChild(tabsSlot);
    tabs = mountTabs(tabsSlot, {
      items: tabItems(),
      activeId: state.tab,
      onChange: (id) => {
        if (id !== 'all' && id !== 'global' && id !== 'project') return;
        state.tab = id;
        tabs.update({ activeId: state.tab });
        renderDynamic();
      },
    });

    const searchSlot = el('div', 'ocp-search');
    top.appendChild(searchSlot);
    search = mountSearchField(searchSlot, {
      value: state.query,
      placeholder: '搜索插件名、ID、路径或来源',
      label: '搜索插件',
      onChange: (value) => {
        state.query = value;
        search.update({ value });
        renderDynamic();
      },
    });

    bannerSlot = el('div', 'ocp-banners');
    appEl.appendChild(bannerSlot);

    scrollEl = el('main', 'ocp-scroll');
    scrollEl.tabIndex = -1;
    appEl.appendChild(scrollEl);
    dynamicSlot = el('div', 'ocp-dynamic');
    scrollEl.appendChild(dynamicSlot);
    mountAddForm();

    const footer = el('footer', 'ocp-footer');
    footerEl = el('span', 'ocp-footer-text', '开关与新增会写入 OpenCode 配置文件');
    footer.appendChild(footerEl);
    appEl.appendChild(footer);
  };

  host.onReady((ctx) => {
    applyHostReady(ctx, document.documentElement);

    if (!mounted) {
      mounted = true;
      root.dataset.ocpReady = 'true';
      mountShell();
    }

    const directory = ctx.directory ?? null;
    if (directory !== lastDirectory) {
      lastDirectory = directory;
      state.directory = directory;
      state.selectedKey = null;
      state.preview = null;
      if (!directory && state.adding && state.addScope === 'project') state.addScope = 'global';
      void rescan();
    } else if (!state.result && !state.loading) {
      void rescan();
    }
  });
}
