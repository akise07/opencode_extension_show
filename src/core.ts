/**
 * 纯逻辑层：解析 OpenCode 配置（JSONC）并发现插件。
 * 不依赖 DOM 与 host 桥，方便单元测试与预览复用。
 */

export type EntryKind =
  | 'npm'
  | 'local'
  | 'git'
  | 'control'
  | 'dir-file'
  | 'dir-package'
  | 'unknown';

export type Origin = 'global' | 'project';
export type ProblemLevel = 'warning' | 'error';

export interface FsEntry {
  name: string;
  kind: 'file' | 'directory' | 'other';
}

export interface FsStat {
  kind: 'file' | 'directory' | 'other' | 'missing';
  size: number;
  mtime: number;
}

/** 扩展页面可用的最小文件接口（由 host.readFile / listDir / stat 适配）。 */
export interface FsBridge {
  readFile(path: string): Promise<{ content: string }>;
  listDir(path: string): Promise<{ entries: FsEntry[] }>;
  stat(path: string): Promise<FsStat>;
}

export interface ScanProblem {
  level: ProblemLevel;
  file: string;
  message: string;
}

export interface ControlInfo {
  /** 该条规则是启用（true）还是禁用（false）匹配项。 */
  enable: boolean;
  /** 规则匹配的目标：精确 ID、前缀（末尾 .*）或 *。 */
  target: string;
}

export interface PluginItem {
  key: string;
  name: string;
  origin: Origin;
  source: 'config' | 'directory';
  kind: EntryKind;
  /** 配置文件里的原始条目（含 - 前缀），仅配置来源有。 */
  spec?: string;
  /** 声明它的配置文件（可读路径），仅配置来源有。 */
  configFile?: string;
  /** 本地路径（可直接传给 host 的路径，如 ~/.config/opencode/plugins/a.ts 或 .opencode/plugins/a.ts）。 */
  path?: string;
  packageName?: string;
  /** 安装/声明的版本。 */
  version?: string;
  /** 缓存里是否读到了该 npm 包（用于区分“已安装”与“仅声明”）。 */
  cached?: boolean;
  description?: string;
  options?: unknown;
  enabled: boolean;
  /** 最终决定启用状态的那条规则（-id / * / -foo.*）。 */
  rule?: string;
  legacy?: boolean;
  size?: number;
  mtime?: number;
  /** 是否可读取源码预览。 */
  previewable?: boolean;
  /** 源码入口文件的可读路径。 */
  entryPath?: string;
  entryHint?: string;
  control?: ControlInfo;
  /** 从入口源码静态解析出的插件 ID（OpenCode 用它做启用 / 禁用规则匹配）。 */
  id?: string;
  /** 解析不到 ID 时按包名 / 文件名推断的候选 ID。 */
  idGuess?: string;
  /** 是否真正读到了入口源码（读到了却没有 id，说明插件未声明 ID，不能通过配置开关）。 */
  idChecked?: boolean;
  /** 配置来源：条目所在的字段与数组下标（用于精确改写配置）。 */
  configField?: 'plugins' | 'plugin';
  configIndex?: number;
  /** 已安装缓存：包目录（可读路径）与 npm/ 下的规格目录名。 */
  cachePath?: string;
  cacheKey?: string;
}

export interface ScanCounts {
  total: number;
  enabled: number;
  disabled: number;
  global: number;
  project: number;
  controls: number;
}

export interface ScanResult {
  items: PluginItem[];
  problems: ScanProblem[];
  /** 实际读到内容的配置文件/目录（用于摘要展示）。 */
  sources: string[];
  counts: ScanCounts;
}

export interface ScanOptions {
  /** 是否打开了项目（没有项目时跳过项目级路径）。 */
  hasProject: boolean;
}

export const GLOBAL_BASE = '~/.config/opencode';
/** OpenCode V2 把插件包装在 ~/.cache/opencode/npm/<规格目录>/<时间戳>/node_modules/<包>/。 */
export const NPM_CACHE_ROOT = '~/.cache/opencode/npm';

const SCRIPT_EXTS = ['.ts', '.js', '.mjs', '.cjs', '.mts'];
const DIR_PACKAGE_ENTRIES = ['index.ts', 'index.js', 'server.ts', 'server.js'];

interface ConfigLocation {
  /** 传给 host.readFile 的路径，同时用于展示。 */
  path: string;
  /** 相对路径条目的解析基准（'' 表示项目根，'.opencode' 表示项目 .opencode 目录，'~/.config/opencode' 表示全局目录）。 */
  base: string;
  origin: Origin;
}

interface DirLocation {
  path: string;
  origin: Origin;
  legacy: boolean;
}

/** 配置文件，按加载优先级从低到高排列。 */
export function configLocations(hasProject: boolean): ConfigLocation[] {
  const list: ConfigLocation[] = [
    { path: `${GLOBAL_BASE}/opencode.json`, base: GLOBAL_BASE, origin: 'global' },
    { path: `${GLOBAL_BASE}/opencode.jsonc`, base: GLOBAL_BASE, origin: 'global' },
  ];
  if (hasProject) {
    list.push(
      { path: 'opencode.json', base: '', origin: 'project' },
      { path: 'opencode.jsonc', base: '', origin: 'project' },
      { path: '.opencode/opencode.json', base: '.opencode', origin: 'project' },
      { path: '.opencode/opencode.jsonc', base: '.opencode', origin: 'project' },
    );
  }
  return list;
}

/** 插件目录：V2 的 plugins/ 在前（自动发现），V1 旧目录 plugin/ 在后。 */
export function dirLocations(hasProject: boolean): DirLocation[] {
  const list: DirLocation[] = [
    { path: `${GLOBAL_BASE}/plugins`, origin: 'global', legacy: false },
    { path: `${GLOBAL_BASE}/plugin`, origin: 'global', legacy: true },
  ];
  if (hasProject) {
    list.push(
      { path: '.opencode/plugins', origin: 'project', legacy: false },
      { path: '.opencode/plugin', origin: 'project', legacy: true },
    );
  }
  return list;
}

// ---------------------------------------------------------------------------
// JSONC
// ---------------------------------------------------------------------------

/** 去掉 JSONC 的注释与尾逗号后交给 JSON.parse；保留字符串内的 // 与 /*。 */
export function stripJsonc(text: string): string {
  let src = text;
  if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);

  // 第一步：去掉注释（块注释替换为等量换行/空格，便于报错定位）。
  let noComments = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"') {
      const end = scanString(src, i);
      noComments += src.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      let j = i + 2;
      while (j < src.length && src[j] !== '\n' && src[j] !== '\r') j += 1;
      i = j;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      let j = i + 2;
      while (j < src.length && !(src[j] === '*' && src[j + 1] === '/')) j += 1;
      const end = Math.min(src.length, j + 2);
      noComments += src.slice(i, end).replace(/[^\r\n]/g, ' ');
      i = end;
      continue;
    }
    noComments += ch;
    i += 1;
  }

  // 第二步：去掉 , 后仅剩空白再跟 } 或 ] 的尾逗号。
  let out = '';
  i = 0;
  while (i < noComments.length) {
    const ch = noComments[i];
    if (ch === '"') {
      const end = scanString(noComments, i);
      out += noComments.slice(i, end);
      i = end;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j])) j += 1;
      if (noComments[j] === '}' || noComments[j] === ']') {
        i += 1;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 从 src[start]（必须是 "）开始，返回字符串字面量结束后的下标。 */
function scanString(src: string, start: number): number {
  let j = start + 1;
  while (j < src.length) {
    const c = src[j];
    if (c === '\\') {
      j += 2;
      continue;
    }
    if (c === '"') return j + 1;
    j += 1;
  }
  return src.length;
}

export function parseJsonc(text: string): unknown {
  return JSON.parse(stripJsonc(text));
}

// ---------------------------------------------------------------------------
// 条目分类
// ---------------------------------------------------------------------------

// 包名首字符不允许是 - 或 .，避免和规则条目（-id）以及相对路径混淆
const NPM_NAME = /^(@[a-z0-9~][a-z0-9-._~]*\/)?[a-z0-9~][a-z0-9-._~]*$/i;

/** 拆分 npm 规格为包名与版本范围/标签；不是合法 npm 名称时返回 null。 */
export function parseNpmSpec(raw: string): { name: string; version?: string } | null {
  const spec = raw.trim();
  if (!spec) return null;
  let name = spec;
  let version: string | undefined;
  if (spec.startsWith('@')) {
    const slash = spec.indexOf('/');
    if (slash < 0) return null;
    const at = spec.indexOf('@', slash);
    if (at > 0) {
      name = spec.slice(0, at);
      version = spec.slice(at + 1);
    }
  } else {
    const at = spec.indexOf('@');
    if (at > 0) {
      name = spec.slice(0, at);
      version = spec.slice(at + 1);
    }
  }
  if (!NPM_NAME.test(name)) return null;
  if (version !== undefined && (version.length === 0 || /\s/.test(version))) return null;
  return { name, version: version || undefined };
}

export function isRuleSpec(raw: string): boolean {
  const spec = raw.trim();
  if (spec === '*' || spec === '-*') return true;
  if (spec.startsWith('-') && spec.length > 1) return true;
  // 正向通配（例如 opencode.provider.*）；npm 包里不会出现 .*
  return spec.endsWith('.*') && !spec.startsWith('@') && !spec.startsWith('.');
}

export function isLocalSpec(raw: string): boolean {
  return (
    raw.startsWith('./') ||
    raw.startsWith('../') ||
    raw.startsWith('/') ||
    raw.startsWith('~/') ||
    raw.startsWith('file://') ||
    /^[a-zA-Z]:[\\/]/.test(raw)
  );
}

export function isGitSpec(raw: string): boolean {
  return (
    /^(github|gitlab|bitbucket|git\+)/i.test(raw) ||
    raw.startsWith('git@') ||
    /\.git(#.*)?$/i.test(raw) ||
    /^https?:\/\//i.test(raw)
  );
}

/** 仅当路径落在扩展被允许访问的范围内时，才返回可传给 host 的路径。 */
function callablePath(resolved: string): string | undefined {
  if (resolved.split('/').includes('..')) return undefined;
  if (resolved.startsWith(`${GLOBAL_BASE}/`) || resolved === GLOBAL_BASE) return resolved;
  if (resolved.startsWith('~/') || resolved.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(resolved)) {
    return undefined;
  }
  return resolved || undefined;
}

/** 把配置中的本地路径规格解析为“基准目录 + 规格”规范化后的路径。 */
export function resolveLocalSpec(spec: string, base: string): string {
  let raw = spec.trim();
  if (raw.startsWith('file://')) {
    try {
      raw = decodeURIComponent(raw.slice('file://'.length));
    } catch {
      raw = raw.slice('file://'.length);
    }
    return raw;
  }
  if (raw.startsWith('~/')) return normalizePosix(raw);
  if (raw.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(raw)) return raw;
  if (!base) return normalizePosix(raw);
  return normalizePosix(`${base}/${raw}`);
}

/** 规范化 POSIX 风格路径（处理 . 与 ..），保留开头的 ~。 */
export function normalizePosix(path: string): string {
  const parts = path.split('/');
  const out: string[] = [];
  const absolute = path.startsWith('/');
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..' && out[out.length - 1] !== '~') {
        out.pop();
      } else if (!absolute && out.length === 0) {
        out.push('..');
      } else if (out[out.length - 1] === '~') {
        // ~ 之上无法再上溯：保留 ~ 并记下 ..，调用方据此判定不可探测
        out.push('..');
      }
      continue;
    }
    out.push(part);
  }
  const joined = out.join('/');
  return absolute ? `/${joined}` : joined || '.';
}

export function baseNameOf(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '');
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function isScriptFile(name: string): boolean {
  const lower = name.toLowerCase();
  return SCRIPT_EXTS.some((ext) => lower.endsWith(ext));
}

function errorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

export function describeError(error: unknown): string {
  const code = errorCode(error);
  const message = error instanceof Error ? error.message : String(error);
  if (!code) return message;
  return message && message !== code ? `${code}：${message}` : code;
}

const ACCESS_CODES = new Set(['NOT_GRANTED', 'BAD_PATH', 'DENIED']);

// ---------------------------------------------------------------------------
// 发现流程
// ---------------------------------------------------------------------------

interface Rule {
  /** 原始条目文本（-id、* 或普通声明）。 */
  raw: string;
  target: string;
  enable: boolean;
  /** 是否是显式开关规则（-id / * / 前缀通配）；普通声明只负责重新启用。 */
  explicit: boolean;
}

interface NormalizedEntry {
  spec: string;
  options?: unknown;
}

function normalizeConfigEntry(entry: unknown): NormalizedEntry | null {
  if (typeof entry === 'string') {
    const spec = entry.trim();
    return spec ? { spec } : null;
  }
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const record = entry as Record<string, unknown>;
    const pkg = record.package;
    if (typeof pkg === 'string' && pkg.trim()) {
      return { spec: pkg.trim(), options: record.options };
    }
  }
  return null;
}

/** 读取配置数组中一个条目的规格字符串（字符串条目或 { package } 对象）。 */
export function configEntrySpec(entry: unknown): string | null {
  const normalized = normalizeConfigEntry(entry);
  return normalized ? normalized.spec : null;
}

async function safeStat(
  fs: FsBridge,
  path: string,
  problems: ScanProblem[],
): Promise<FsStat | null> {
  try {
    return await fs.stat(path);
  } catch (error) {
    const code = errorCode(error);
    if (code !== 'NOT_FOUND') {
      problems.push({
        level: code && ACCESS_CODES.has(code) ? 'error' : 'warning',
        file: path,
        message: describeError(error),
      });
    }
    return null;
  }
}

interface PackageJsonInfo {
  name?: string;
  version?: string;
  description?: string;
  /** exports / main 指向的入口（相对包目录）。 */
  entryRel?: string;
}

/** 从 package.json 的 exports / main 选取入口（相对包目录的路径）。 */
export function pickPackageEntry(data: Record<string, unknown>): string | undefined {
  const pick = (value: unknown, depth = 0): string | undefined => {
    if (depth > 5) return undefined;
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      return (
        pick(record.import, depth + 1) ??
        pick(record.node, depth + 1) ??
        pick(record.default, depth + 1) ??
        pick(record.browser, depth + 1) ??
        pick(record.require, depth + 1)
      );
    }
    return undefined;
  };
  let rel: string | undefined;
  const exp = data.exports;
  if (exp !== undefined) {
    if (exp && typeof exp === 'object' && !Array.isArray(exp) && '.' in (exp as object)) {
      rel = pick((exp as Record<string, unknown>)['.']);
    } else {
      rel = pick(exp);
    }
  }
  if (!rel && typeof data.main === 'string') rel = data.main;
  if (!rel) rel = 'index.js';
  rel = rel.replace(/^\.\//, '').replace(/\\/g, '/');
  if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) return undefined;
  return rel;
}

async function readPackageJson(fs: FsBridge, path: string): Promise<PackageJsonInfo | null> {
  try {
    const { content } = await fs.readFile(path);
    const data = JSON.parse(content) as Record<string, unknown>;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    return {
      name: typeof data.name === 'string' ? data.name : undefined,
      version: typeof data.version === 'string' ? data.version : undefined,
      description: typeof data.description === 'string' ? data.description : undefined,
      entryRel: pickPackageEntry(data),
    };
  } catch {
    return null;
  }
}

/** 探测本地目录/文件：读取 package.json、寻找入口，补全展示信息。 */
async function probeLocalTarget(
  fs: FsBridge,
  displayPath: string,
  problems: ScanProblem[],
): Promise<Partial<PluginItem>> {
  const probePath = callablePath(displayPath);
  if (!probePath) return {};
  const stat = await safeStat(fs, probePath, problems);
  if (!stat || stat.kind === 'missing') return { path: displayPath };

  if (stat.kind === 'file') {
    return {
      path: displayPath,
      size: stat.size,
      mtime: stat.mtime,
      previewable: isScriptFile(displayPath),
      entryPath: isScriptFile(displayPath) ? probePath : undefined,
    };
  }

  if (stat.kind !== 'directory') return { path: displayPath };

  const pkgPath = `${probePath}/package.json`;
  const pkgStat = await safeStat(fs, pkgPath, problems);
  let pkg: PackageJsonInfo | null = null;
  if (pkgStat && pkgStat.kind === 'file') pkg = await readPackageJson(fs, pkgPath);

  let entryHint: string | undefined;
  let entryPath: string | undefined;
  const candidates = pkg?.entryRel ? [pkg.entryRel, ...DIR_PACKAGE_ENTRIES] : DIR_PACKAGE_ENTRIES;
  for (const candidate of candidates) {
    const candidatePath = `${probePath}/${candidate}`;
    const candidateStat = await safeStat(fs, candidatePath, problems);
    if (candidateStat && candidateStat.kind === 'file') {
      entryHint = candidate;
      entryPath = candidatePath;
      break;
    }
  }

  return {
    path: displayPath,
    packageName: pkg?.name,
    version: pkg?.version,
    description: pkg?.description,
    mtime: stat.mtime,
    entryHint,
    entryPath,
    previewable: Boolean(entryPath),
  };
}

async function scanDirectory(
  fs: FsBridge,
  loc: DirLocation,
  problems: ScanProblem[],
  sources: string[],
): Promise<PluginItem[]> {
  const items: PluginItem[] = [];
  const stat = await safeStat(fs, loc.path, problems);
  if (!stat || stat.kind !== 'directory') return items;

  let entries: FsEntry[];
  try {
    const listing = await fs.listDir(loc.path);
    entries = [...listing.entries].sort((a, b) => a.name.localeCompare(b.name));
    sources.push(loc.path);
  } catch (error) {
    const code = errorCode(error);
    if (code !== 'NOT_FOUND') {
      problems.push({
        level: code && ACCESS_CODES.has(code) ? 'error' : 'warning',
        file: loc.path,
        message: describeError(error),
      });
    }
    return items;
  }

  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = `${loc.path}/${entry.name}`;

    if (entry.kind === 'file') {
      if (!isScriptFile(entry.name)) continue;
      const st = await safeStat(fs, full, problems);
      items.push({
        key: `dir:${full}`,
        name: entry.name,
        origin: loc.origin,
        source: 'directory',
        kind: 'dir-file',
        path: full,
        enabled: true,
        legacy: loc.legacy,
        size: st?.kind === 'file' ? st.size : undefined,
        mtime: st?.kind === 'file' ? st.mtime : undefined,
        previewable: true,
        entryPath: full,
        entryHint: entry.name,
      });
      continue;
    }

    if (entry.kind !== 'directory' || loc.legacy) continue;

    // V2：plugins/ 下一层目录如果是插件包（有 package.json 或入口文件）就展示。
    const pkgPath = `${full}/package.json`;
    const pkgStat = await safeStat(fs, pkgPath, problems);
    let pkg: PackageJsonInfo | null = null;
    if (pkgStat && pkgStat.kind === 'file') pkg = await readPackageJson(fs, pkgPath);

    let entryHint: string | undefined;
    const candidates = pkg?.entryRel ? [pkg.entryRel, ...DIR_PACKAGE_ENTRIES] : DIR_PACKAGE_ENTRIES;
    for (const candidate of candidates) {
      const candidateStat = await safeStat(fs, `${full}/${candidate}`, problems);
      if (candidateStat && candidateStat.kind === 'file') {
        entryHint = candidate;
        break;
      }
    }
    if (!pkg && !entryHint) continue;

    const entryPath = entryHint ? `${full}/${entryHint}` : undefined;
    items.push({
      key: `dir:${full}`,
      name: pkg?.name?.trim() || entry.name,
      origin: loc.origin,
      source: 'directory',
      kind: 'dir-package',
      path: full,
      packageName: pkg?.name,
      version: pkg?.version,
      description: pkg?.description,
      enabled: true,
      legacy: loc.legacy,
      mtime: pkgStat?.kind === 'file' ? pkgStat.mtime : undefined,
      previewable: Boolean(entryPath),
      entryPath,
      entryHint,
    });
  }

  return items;
}

/** 拆分 npm 缓存目录名：`@scope/name@latest` → { name: '@scope/name', range: 'latest' }。 */
export function splitCacheKey(key: string): { name: string; range?: string } | null {
  if (key.startsWith('git-')) return null;
  let at: number;
  if (key.startsWith('@')) {
    const slash = key.indexOf('/');
    if (slash < 0) return null;
    at = key.indexOf('@', slash);
  } else {
    at = key.indexOf('@');
  }
  const name = at > 0 ? key.slice(0, at) : key;
  const range = at > 0 ? key.slice(at + 1) : undefined;
  if (!name || name.endsWith('/')) return null;
  return { name, range: range || undefined };
}

export function stripScope(name: string): string {
  const slash = name.lastIndexOf('/');
  return slash >= 0 ? name.slice(slash + 1) : name;
}

/** 解析不到源码 ID 时，按包名 / 文件名给出最可能的插件 ID。 */
export function guessPluginId(item: PluginItem): string | undefined {
  switch (item.kind) {
    case 'npm':
    case 'git':
      return item.packageName ? stripScope(item.packageName) : undefined;
    case 'local':
      if (item.packageName) return stripScope(item.packageName);
      return baseNameOf((item.path ?? '').replace(/[\\/]+$/, '')) || undefined;
    case 'dir-package':
      if (item.packageName) return stripScope(item.packageName);
      return item.name || baseNameOf(item.path ?? '') || undefined;
    case 'dir-file':
      return item.name.replace(/\.[^.]+$/, '') || undefined;
    default:
      return undefined;
  }
}

/**
 * 用于和开关规则比对的一组 ID。
 * 解析到真实插件 ID 时只用它（与 OpenCode 行为一致）；否则退回名称候选。
 */
export function ruleIdsForItem(item: PluginItem): string[] {
  if (item.id) return [item.id];
  // 入口源码已确认没有声明 id：OpenCode 的规则不会匹配到它
  if (item.idChecked) return [];
  const ids = new Set<string>();
  const add = (value: string | undefined) => {
    if (value) ids.add(value);
  };
  add(item.idGuess);
  if (item.packageName) {
    add(item.packageName);
    add(stripScope(item.packageName));
  }
  add(item.name);
  if (item.kind === 'dir-file') add(item.name.replace(/\.[^.]+$/, ''));
  if (item.kind === 'npm' && item.name) add(stripScope(item.name));
  if (item.kind === 'local' && item.path) add(baseNameOf(item.path.replace(/[\\/]+$/, '')));
  return [...ids].filter(Boolean);
}

/**
 * 从插件入口源码静态提取插件 ID（OpenCode V2 插件导出的对象形如
 * `{ id: "opencode-magic-context", server, setup }`，打包后 id 后面紧跟
 * setup / server / hooks 等字段）。找不到时返回 undefined。
 */
export function extractPluginId(source: string): string | undefined {
  const objectRe = /\{\s*id\s*:\s*["']([A-Za-z0-9][A-Za-z0-9._-]{0,63})["']\s*,([^{}]{0,300})/g;
  let best: { id: string; score: number } | undefined;
  for (const match of source.matchAll(objectRe)) {
    const id = match[1];
    if (!id) continue;
    const rest = match[2] ?? '';
    let score = 0;
    if (/^\s*(setup|server|hooks|config)\b/.test(rest)) score += 3;
    else if (/\b(setup|server|hooks)\b/.test(rest)) score += 1;
    // 同分时取更靠后的：打包产物通常在文件末尾导出默认插件
    if (!best || score >= best.score) best = { id, score };
  }
  return best && best.score > 0 ? best.id : undefined;
}

// ---------------------------------------------------------------------------
// OpenCode 插件缓存（~/.cache/opencode/npm/<规格目录>/<时间戳>/…）
// ---------------------------------------------------------------------------

export interface CachePackage {
  name: string;
  version?: string;
  description?: string;
  /** 包目录（可读路径 ~/.cache/opencode/npm/…/node_modules/<包名>）。 */
  dirPath: string;
  entryRel?: string;
  /** 入口文件（可读路径）。 */
  entryPath?: string;
}

export interface CacheEntry {
  /** npm/ 下的规格目录名：npm 包为 `name@范围`，Git 安装为 `git-<仓库>-<哈希>`。 */
  key: string;
  dirPath: string;
  stamp: string;
  /** 根 package.json 的 dependencies：包名 → 安装规格。 */
  deps: Record<string, string>;
  packages: CachePackage[];
}

async function readJsonObject(fs: FsBridge, path: string): Promise<Record<string, unknown> | null> {
  try {
    const { content } = await fs.readFile(path);
    const data = JSON.parse(content) as unknown;
    return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function readCacheSpecDir(fs: FsBridge, key: string): Promise<CacheEntry | null> {
  const dirPath = `${NPM_CACHE_ROOT}/${key}`;
  let stamps: string[] = [];
  try {
    const listing = await fs.listDir(dirPath);
    stamps = listing.entries
      .filter((entry) => entry.kind === 'directory' && /^\d+$/.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => Number(b) - Number(a));
  } catch {
    return null;
  }
  for (const stamp of stamps.slice(0, 3)) {
    const stampDir = `${dirPath}/${stamp}`;
    const rootPkg = await readJsonObject(fs, `${stampDir}/package.json`);
    if (!rootPkg) continue;
    const deps: Record<string, string> = {};
    const rawDeps = rootPkg.dependencies;
    if (rawDeps && typeof rawDeps === 'object' && !Array.isArray(rawDeps)) {
      for (const [name, spec] of Object.entries(rawDeps as Record<string, unknown>)) {
        if (typeof spec === 'string') deps[name] = spec;
      }
    }
    let names = Object.keys(deps);
    if (names.length === 0) {
      const parsed = splitCacheKey(key);
      if (parsed) names = [parsed.name];
    }
    const packages: CachePackage[] = [];
    for (const name of names) {
      const pkgDir = `${stampDir}/node_modules/${name}`;
      const pkg = await readPackageJson(fs, `${pkgDir}/package.json`);
      if (!pkg) continue;
      const entryRel = pkg.entryRel ?? pickPackageEntry({});
      packages.push({
        name: pkg.name ?? name,
        version: pkg.version,
        description: pkg.description,
        dirPath: pkgDir,
        entryRel,
        entryPath: entryRel ? `${pkgDir}/${entryRel}` : undefined,
      });
    }
    if (packages.length > 0) return { key, dirPath, stamp, deps, packages };
  }
  return null;
}

/** 读取本机 OpenCode 已安装的插件缓存；目录不存在或未授权时返回空数组。 */
export async function readNpmCache(fs: FsBridge, problems: ScanProblem[] = []): Promise<CacheEntry[]> {
  const rootStat = await safeStat(fs, NPM_CACHE_ROOT, problems);
  if (!rootStat || rootStat.kind !== 'directory') return [];
  const keys: string[] = [];
  try {
    const listing = await fs.listDir(NPM_CACHE_ROOT);
    for (const entry of listing.entries) {
      if (entry.kind !== 'directory' || entry.name.startsWith('.')) continue;
      if (entry.name.startsWith('@')) {
        try {
          const scoped = await fs.listDir(`${NPM_CACHE_ROOT}/${entry.name}`);
          for (const sub of scoped.entries) {
            if (sub.kind === 'directory' && !sub.name.startsWith('.')) keys.push(`${entry.name}/${sub.name}`);
          }
        } catch {
          // 忽略无法读取的 scope 目录
        }
      } else {
        keys.push(entry.name);
      }
    }
  } catch (error) {
    problems.push({ level: 'warning', file: NPM_CACHE_ROOT, message: describeError(error) });
    return [];
  }
  keys.sort();
  const entries: CacheEntry[] = [];
  for (const key of keys) {
    const entry = await readCacheSpecDir(fs, key);
    if (entry) entries.push(entry);
  }
  return entries;
}

function matchNpmCacheEntry(
  cache: CacheEntry[],
  npm: { name: string; version?: string },
  rawSpec: string,
): CacheEntry | undefined {
  return (
    cache.find((entry) => entry.key === rawSpec) ??
    cache.find((entry) => entry.key === `${npm.name}@${npm.version ?? 'latest'}`) ??
    cache.find((entry) => entry.key === npm.name) ??
    cache.find((entry) => entry.key.startsWith(`${npm.name}@`))
  );
}

function matchGitCacheEntry(
  cache: CacheEntry[],
  rawSpec: string,
): { entry: CacheEntry; pkg: CachePackage } | undefined {
  const base = rawSpec.split('#')[0]?.split('::')[0] ?? rawSpec;
  const predicates: Array<(dep: string) => boolean> = [
    (dep) => dep === rawSpec,
    (dep) => (dep.split('#')[0]?.split('::')[0] ?? dep) === base,
  ];
  for (const predicate of predicates) {
    for (const entry of cache) {
      if (!entry.key.startsWith('git-')) continue;
      for (const [name, depSpec] of Object.entries(entry.deps)) {
        if (!predicate(depSpec)) continue;
        const pkg = entry.packages.find((item) => item.name === name) ?? entry.packages[0];
        if (pkg) return { entry, pkg };
      }
    }
  }
  return undefined;
}

const ID_SOURCE_MAX_BYTES = 1_500_000;

interface IdLookupResult {
  id?: string;
  /** 是否成功读取入口源码并做过 ID 解析（文件过大 / 读取失败时为 false）。 */
  checked: boolean;
}

async function resolvePluginIdFromEntry(
  fs: FsBridge,
  path: string,
  memo: Map<string, IdLookupResult>,
): Promise<IdLookupResult> {
  const cached = memo.get(path);
  if (cached) return cached;
  let result: IdLookupResult = { checked: false };
  try {
    const stat = await fs.stat(path);
    if (stat.kind === 'file' && stat.size > 0 && stat.size <= ID_SOURCE_MAX_BYTES) {
      const { content } = await fs.readFile(path);
      result = { id: extractPluginId(content), checked: true };
    }
  } catch {
    // 忽略：静态 ID 解析失败不影响列表
  }
  memo.set(path, result);
  return result;
}

export function ruleMatches(target: string, ids: readonly string[]): boolean {
  if (target === '*') return true;
  if (target.endsWith('.*')) {
    const prefix = target.slice(0, -1);
    return ids.some((id) => id.startsWith(prefix));
  }
  return ids.includes(target);
}

/**
 * 发现 OpenCode 插件：读取全局与项目配置、扫描插件目录，并按 plugins 中的
 * -id / * / -prefix.* 规则计算每个插件的启用状态。
 * 所有路径错误都会被收集到 problems 中，不会向外抛出。
 */
export async function discoverPlugins(fs: FsBridge, options: ScanOptions): Promise<ScanResult> {
  const problems: ScanProblem[] = [];
  const sources: string[] = [];
  const configItems: PluginItem[] = [];
  const dirItems: PluginItem[] = [];
  const rules: Rule[] = [];

  // 1) 目录发现的插件先收集，不依赖配置解析顺序。
  for (const loc of dirLocations(options.hasProject)) {
    const found = await scanDirectory(fs, loc, problems, sources);
    dirItems.push(...found);
  }

  // 2) 配置条目，按优先级从低到高读取；rules 按出现顺序累积。
  for (const loc of configLocations(options.hasProject)) {
    const st = await safeStat(fs, loc.path, problems);
    if (!st || st.kind !== 'file') continue;

    let raw: string;
    try {
      raw = (await fs.readFile(loc.path)).content;
    } catch (error) {
      problems.push({ level: 'warning', file: loc.path, message: describeError(error) });
      continue;
    }

    let parsed: unknown;
    try {
      parsed = parseJsonc(raw);
    } catch (error) {
      problems.push({
        level: 'warning',
        file: loc.path,
        message: `JSON 解析失败：${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      problems.push({ level: 'warning', file: loc.path, message: '配置文件顶层不是对象' });
      continue;
    }
    sources.push(loc.path);

    const record = parsed as Record<string, unknown>;
    for (const field of Object.keys(record)) {
      if (field !== 'plugin' && field !== 'plugins') continue;
      const value = record[field];
      if (!Array.isArray(value)) {
        problems.push({ level: 'warning', file: loc.path, message: `字段 ${field} 不是数组` });
        continue;
      }
      const legacy = field === 'plugin';
      for (let index = 0; index < value.length; index += 1) {
        const entry = normalizeConfigEntry(value[index]);
        if (!entry) {
          if (value[index] !== null && value[index] !== undefined && value[index] !== '') {
            problems.push({
              level: 'warning',
              file: loc.path,
              message: `${field}[${index}] 不是可识别的插件条目`,
            });
          }
          continue;
        }

        const key = `cfg:${loc.path}:${field}:${index}`;
        const base: PluginItem = {
          key,
          name: entry.spec,
          origin: loc.origin,
          source: 'config',
          kind: 'unknown',
          spec: entry.spec,
          configFile: loc.path,
          enabled: true,
          legacy,
          options: entry.options,
          configField: field === 'plugin' ? 'plugin' : 'plugins',
          configIndex: index,
        };

        if (!legacy && isRuleSpec(entry.spec)) {
          const enable = !entry.spec.startsWith('-');
          const target = enable ? entry.spec : entry.spec.slice(1);
          rules.push({ raw: entry.spec, target, enable, explicit: true });
          configItems.push({ ...base, kind: 'control', control: { enable, target } });
          continue;
        }

        if (isLocalSpec(entry.spec)) {
          const resolved = resolveLocalSpec(entry.spec, loc.base);
          const probed = await probeLocalTarget(fs, resolved, problems);
          if (!legacy) {
            const base = baseNameOf(resolved.replace(/[\\/]+$/, ''));
            rules.push({ raw: entry.spec, target: base, enable: true, explicit: false });
            if (base.includes('.')) rules.push({ raw: entry.spec, target: base.replace(/\.[^.]+$/, ''), enable: true, explicit: false });
          }
          configItems.push({
            ...base,
            ...probed,
            kind: 'local',
            name: baseNameOf(resolved.replace(/[\\/]+$/, '')) || entry.spec,
            path: resolved,
          });
          continue;
        }

        if (isGitSpec(entry.spec)) {
          if (!legacy) rules.push({ raw: entry.spec, target: entry.spec, enable: true, explicit: false });
          configItems.push({ ...base, kind: 'git' });
          continue;
        }

        const npm = parseNpmSpec(entry.spec);
        if (npm) {
          if (!legacy) {
            rules.push({ raw: entry.spec, target: npm.name, enable: true, explicit: false });
            const scopedTail = stripScope(npm.name);
            if (scopedTail !== npm.name) rules.push({ raw: entry.spec, target: scopedTail, enable: true, explicit: false });
          }
          configItems.push({
            ...base,
            kind: 'npm',
            name: npm.name,
            packageName: npm.name,
            version: npm.version,
            cached: false,
          });
        } else {
          if (!legacy) rules.push({ raw: entry.spec, target: entry.spec, enable: true, explicit: false });
          configItems.push({ ...base, kind: 'unknown', name: entry.spec });
        }
      }
    }
  }

  const items: PluginItem[] = [...configItems, ...dirItems];

  // 3) 读取本机 OpenCode 插件缓存，补全已安装版本、描述与入口文件。
  const cache = await readNpmCache(fs, problems);
  for (const item of items) {
    if (item.kind === 'npm' && item.packageName) {
      const npm = parseNpmSpec(item.spec ?? item.name);
      const rawSpec = item.spec ?? item.name;
      const entry = matchNpmCacheEntry(cache, { name: item.packageName, version: npm?.version }, rawSpec);
      if (!entry) continue;
      const pkg = entry.packages.find((candidate) => candidate.name === item.packageName) ?? entry.packages[0];
      if (!pkg) continue;
      item.cached = true;
      item.cacheKey = entry.key;
      item.cachePath = pkg.dirPath;
      if (pkg.version) item.version = pkg.version;
      if (pkg.description) item.description = pkg.description;
      if (pkg.entryPath) {
        item.entryPath = pkg.entryPath;
        item.entryHint = pkg.entryRel ?? baseNameOf(pkg.entryPath);
        item.previewable = true;
      }
    } else if (item.kind === 'git' && item.spec) {
      const matched = matchGitCacheEntry(cache, item.spec);
      if (!matched) continue;
      item.cached = true;
      item.cacheKey = matched.entry.key;
      item.cachePath = matched.pkg.dirPath;
      item.packageName = matched.pkg.name;
      item.version = matched.pkg.version;
      item.description = matched.pkg.description;
      if (matched.pkg.entryPath) {
        item.entryPath = matched.pkg.entryPath;
        item.entryHint = matched.pkg.entryRel ?? baseNameOf(matched.pkg.entryPath);
        item.previewable = true;
      }
    }
  }

  // 4) 解析插件 ID（静态读取入口源码）并给出名称推断，用于规则匹配与开关。
  const idMemo = new Map<string, IdLookupResult>();
  for (const item of items) {
    if (item.kind === 'control') continue;
    item.idGuess = guessPluginId(item);
    const entryFile = item.entryPath ?? (item.kind === 'dir-file' ? item.path : undefined);
    if (!entryFile) continue;
    const lookup = await resolvePluginIdFromEntry(fs, entryFile, idMemo);
    item.idChecked = lookup.checked;
    if (lookup.id) item.id = lookup.id;
  }

  // 5) 用规则回填启用状态：后面的规则覆盖前面的。
  for (const item of items) {
    if (item.kind === 'control') continue;
    let enabled = true;
    let rule: string | undefined;
    const ids = ruleIdsForItem(item);
    for (const r of rules) {
      if (!ruleMatches(r.target, ids)) continue;
      enabled = r.enable;
      // 显式规则记下来用于展示；普通声明只把状态改回启用并清掉旧规则
      rule = r.explicit ? r.raw : undefined;
    }
    item.enabled = enabled;
    item.rule = rule;
  }

  // 6) 汇总。
  const counts: ScanCounts = {
    total: 0,
    enabled: 0,
    disabled: 0,
    global: 0,
    project: 0,
    controls: 0,
  };
  for (const item of items) {
    if (item.kind === 'control') {
      counts.controls += 1;
      continue;
    }
    counts.total += 1;
    if (item.enabled) counts.enabled += 1;
    else counts.disabled += 1;
    if (item.origin === 'global') counts.global += 1;
    else counts.project += 1;
  }

  return { items, problems, sources, counts };
}

// ---------------------------------------------------------------------------
// 展示辅助（与语言无关的格式化）
// ---------------------------------------------------------------------------

export function formatBytes(size: number | undefined): string | undefined {
  if (size === undefined || !Number.isFinite(size)) return undefined;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10240 ? 1 : 0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function isExactNpmVersion(version: string | undefined): boolean {
  return Boolean(version && /^\d+\.\d+\.\d+(?:[-+].*)?$/.test(version));
}

/** 只截取源码前若干行，避免把大文件塞进 DOM。 */
export function clipPreview(source: string, maxLines = 80, maxChars = 8000): { text: string; truncated: boolean } {
  let text = source;
  let truncated = false;
  if (text.length > maxChars) {
    text = text.slice(0, maxChars);
    truncated = true;
  }
  const lines = text.split(/\r?\n/);
  if (lines.length > maxLines) {
    text = lines.slice(0, maxLines).join('\n');
    truncated = true;
  }
  return { text, truncated };
}

const SENSITIVE_OPTION_KEY = /(key|token|secret|password|passwd|auth|cookie|credential)/i;

/** 展示插件 options 前遮蔽疑似密钥的字段（只改展示副本，不影响原数据）。 */
export function redactOptions(value: unknown, depth = 0): unknown {
  if (depth > 8) return '…';
  if (Array.isArray(value)) return value.map((entry) => redactOptions(entry, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_OPTION_KEY.test(key) && (entry === null || typeof entry !== 'object')) {
        out[key] = '••••••';
      } else {
        out[key] = redactOptions(entry, depth + 1);
      }
    }
    return out;
  }
  return value;
}
