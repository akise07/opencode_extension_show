/**
 * 配置写操作：JSONC 安全改写、从 GitHub / npm 新增插件、启用 / 禁用插件。
 * 所有改写都会在写盘前重新解析校验，校验不通过则不写入。
 */
import {
  baseNameOf,
  configEntrySpec,
  configLocations,
  describeError,
  isGitSpec,
  isLocalSpec,
  isRuleSpec,
  parseJsonc,
  parseNpmSpec,
  resolveLocalSpec,
  ruleIdsForItem,
  ruleMatches,
  stripScope,
  type FsBridge,
  type Origin,
  type PluginItem,
} from './core.ts';

export interface WritableFs extends FsBridge {
  writeFile(path: string, content: string): Promise<unknown>;
}

/** 配置改写失败（消息可直接展示给用户）。 */
export class ConfigEditError extends Error {}

function fail(message: string): never {
  throw new ConfigEditError(message);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// JSONC 词法扫描与顶层数组定位
// ---------------------------------------------------------------------------

export interface JsoncToken {
  type: 'punct' | 'string' | 'literal';
  value: string;
  start: number;
  end: number;
}

function stringEnd(text: string, start: number): number {
  let j = start + 1;
  while (j < text.length) {
    const c = text[j];
    if (c === '\\') {
      j += 2;
      continue;
    }
    if (c === '"') return j + 1;
    j += 1;
  }
  return text.length;
}

/** 极简 JSONC 词法：跳过注释与空白，保留每个 token 在原文中的位置。 */
export function tokenizeJsonc(text: string): JsoncToken[] {
  const tokens: JsoncToken[] = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\ufeff') {
      i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n' && text[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i = Math.min(n, i + 2);
      continue;
    }
    if (ch === '{' || ch === '}' || ch === '[' || ch === ']' || ch === ',' || ch === ':') {
      tokens.push({ type: 'punct', value: ch, start: i, end: i + 1 });
      i += 1;
      continue;
    }
    if (ch === '"') {
      const end = stringEnd(text, i);
      let value: string;
      try {
        value = JSON.parse(text.slice(i, end)) as string;
      } catch {
        value = text.slice(i + 1, Math.max(i + 1, end - 1));
      }
      tokens.push({ type: 'string', value, start: i, end });
      i = end;
      continue;
    }
    let j = i;
    while (j < n && !/[\s{}[\],:]/.test(text[j]!)) j += 1;
    if (j === i) j += 1;
    tokens.push({ type: 'literal', value: text.slice(i, j), start: i, end: j });
    i = j;
  }
  return tokens;
}

export interface ArrayElementSpan {
  startToken: number;
  endToken: number;
  start: number;
  end: number;
}

export interface ArraySpan {
  key: string;
  openToken: number;
  closeToken: number;
  elements: ArrayElementSpan[];
}

function toSpan(tokens: JsoncToken[], startToken: number, endToken: number): ArrayElementSpan {
  return {
    startToken,
    endToken,
    start: tokens[startToken]!.start,
    end: tokens[endToken]!.end,
  };
}

/** 找到顶层对象中某个键对应的数组（含各元素的原文范围）。 */
export function findTopLevelArray(text: string, key: string): ArraySpan | null {
  const tokens = tokenizeJsonc(text);
  let depth = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.type === 'punct' && (token.value === '{' || token.value === '[')) {
      depth += 1;
      continue;
    }
    if (token.type === 'punct' && (token.value === '}' || token.value === ']')) {
      depth -= 1;
      continue;
    }
    if (depth !== 1 || token.type !== 'string' || token.value !== key) continue;
    const colon = tokens[i + 1];
    const open = tokens[i + 2];
    if (!colon || colon.type !== 'punct' || colon.value !== ':') continue;
    if (!open || open.type !== 'punct' || open.value !== '[') continue;
    return collectArraySpan(tokens, key, i + 2);
  }
  return null;
}

function collectArraySpan(tokens: JsoncToken[], key: string, openToken: number): ArraySpan {
  const elements: ArrayElementSpan[] = [];
  let rel = 0;
  let elStart: number | null = null;
  let elEnd: number | null = null;
  for (let j = openToken + 1; j < tokens.length; j += 1) {
    const token = tokens[j]!;
    if (token.type === 'punct') {
      const value = token.value;
      if (value === '{' || value === '[') {
        if (rel === 0 && elStart === null) elStart = j;
        rel += 1;
        continue;
      }
      if (value === '}' || value === ']') {
        if (rel === 0) {
          if (value !== ']') fail('配置中的 plugins 字段结构异常');
          if (elStart !== null && elEnd !== null) elements.push(toSpan(tokens, elStart, elEnd));
          return { key, openToken, closeToken: j, elements };
        }
        rel -= 1;
        elEnd = j;
        continue;
      }
      if (value === ',') {
        if (rel === 0) {
          if (elStart !== null && elEnd !== null) elements.push(toSpan(tokens, elStart, elEnd));
          elStart = null;
          elEnd = null;
        }
        continue;
      }
      continue;
    }
    if (rel === 0) {
      if (elStart === null) elStart = j;
      elEnd = j;
    }
  }
  fail('配置中的 plugins 数组没有闭合');
}

// ---------------------------------------------------------------------------
// 文本编辑原语（附带前后数组一致性校验）
// ---------------------------------------------------------------------------

function readPluginsArray(text: string, key: string): unknown[] | null {
  const parsed = parseJsonc(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('配置文件顶层不是对象');
  const value = (parsed as Record<string, unknown>)[key];
  if (value === undefined) return null;
  if (!Array.isArray(value)) fail(`配置字段 ${key} 不是数组`);
  return value;
}

function readArrayChecked(text: string, key: string, context: string): unknown[] | null {
  try {
    return readPluginsArray(text, key);
  } catch (error) {
    if (error instanceof ConfigEditError) throw error;
    fail(`${context}：编辑后的配置不是合法 JSON，已取消写入`);
  }
}

function assertSameArray(actual: unknown[] | null, expected: unknown[], context: string): void {
  if (!Array.isArray(actual) || actual.length !== expected.length || JSON.stringify(actual) !== JSON.stringify(expected)) {
    fail(`${context}：编辑后的配置未通过校验，已取消写入`);
  }
}

function detectIndent(source: string): string {
  const match = /\n([ \t]+)"/.exec(source);
  return match?.[1] ?? '  ';
}

function insertNewProperty(source: string, key: string, literal: string): string {
  const tokens = tokenizeJsonc(source);
  const open = tokens[0];
  const close = tokens[tokens.length - 1];
  if (!open || open.type !== 'punct' || open.value !== '{' || !close || close.type !== 'punct' || close.value !== '}') {
    fail('配置文件顶层必须是 JSON 对象');
  }
  const indent = detectIndent(source);
  const property = `"${key}": [\n${indent}${indent}${literal}\n${indent}]`;
  const previous = tokens.length >= 2 ? tokens[tokens.length - 2]! : null;
  if (!previous || (previous.type === 'punct' && previous.value === '{')) {
    // 空对象（可能带空白或注释）：在 } 前插入并保留原有内容
    const head = source.slice(0, close.start).replace(/\s+$/, '');
    return `${head}\n${indent}${property}\n${source.slice(close.start)}`;
  }
  if (previous.type === 'punct' && previous.value === ',') {
    return `${source.slice(0, previous.end)}\n${indent}${property}${source.slice(previous.end)}`;
  }
  return `${source.slice(0, previous.end)},\n${indent}${property}${source.slice(previous.end)}`;
}

/**
 * 在配置文本的 plugins 数组末尾追加一个字符串条目（保留注释与其它内容）。
 * 值已存在也会直接追加；调用方负责去重判断。
 */
export function insertPluginEntry(source: string, value: string, key = 'plugins'): string {
  const literal = JSON.stringify(value);
  const previous = readArrayChecked(source, key, `读取 ${key}`);
  const span = findTopLevelArray(source, key);
  const tokens = tokenizeJsonc(source);
  let next: string;

  if (!span) {
    next = insertNewProperty(source, key, literal);
  } else {
    const openTok = tokens[span.openToken]!;
    const closeTok = tokens[span.closeToken]!;
    const keyLineStart = source.lastIndexOf('\n', openTok.start - 1) + 1;
    const keyIndent = /^[ \t]*/.exec(source.slice(keyLineStart, openTok.start))?.[0] ?? '';
    const elementIndent = keyIndent + '  ';
    const count = span.elements.length;

    if (count === 0) {
      const inner = source.slice(openTok.end, closeTok.start);
      if (!inner.includes('/')) {
        // 纯空白数组：重排成多行
        next = `${source.slice(0, openTok.end)}\n${elementIndent}${literal}\n${keyIndent}${source.slice(closeTok.start)}`;
      } else {
        // 数组里有注释：保留，在 ] 前追加
        const closeLineStart = source.lastIndexOf('\n', closeTok.start - 1) + 1;
        const closeOwnLine = closeLineStart > openTok.end && /^[ \t]*$/.test(source.slice(closeLineStart, closeTok.start));
        const insertAt = closeOwnLine ? closeLineStart : closeTok.start;
        const prefix = closeOwnLine ? '' : `\n${keyIndent}`;
        next = `${source.slice(0, insertAt)}${elementIndent}${literal}\n${prefix}${source.slice(closeOwnLine ? closeLineStart : closeTok.start)}`;
      }
    } else {
      const last = span.elements[count - 1]!;
      const tail = source.slice(last.end, closeTok.start);
      const comma = /^\s*,/.exec(tail);
      if (comma) {
        const insertAt = last.end + comma[0].length;
        next = `${source.slice(0, insertAt)}\n${elementIndent}${literal}${source.slice(insertAt)}`;
      } else {
        next = `${source.slice(0, last.end)},\n${elementIndent}${literal}${source.slice(last.end)}`;
      }
    }
  }

  const expected = [...(previous ?? []), value];
  assertSameArray(readArrayChecked(next, key, `写入 ${key}`), expected, `写入 ${key}`);
  return next;
}

/** 从配置文本的 plugins 数组中删除指定下标的条目（保留其它内容与注释）。 */
export function removePluginEntry(source: string, index: number, key = 'plugins'): string {
  const previous = readArrayChecked(source, key, `读取 ${key}`);
  if (!previous) fail(`配置中没有 ${key} 字段`);
  if (index < 0 || index >= previous.length) fail(`${key}[${index}] 不存在`);
  const span = findTopLevelArray(source, key);
  const element = span?.elements[index];
  if (!span || !element) fail(`无法在配置文本中定位 ${key}[${index}]，未做修改`);
  const tokens = tokenizeJsonc(source);
  const nextTok = tokens[element.endToken + 1];
  const prevTok = tokens[element.startToken - 1];
  const lineStart = source.lastIndexOf('\n', element.start - 1) + 1;
  const startsLine = /^[ \t]*$/.test(source.slice(lineStart, element.start));

  let next: string;
  if (nextTok && nextTok.type === 'punct' && nextTok.value === ',') {
    // 元素后面有逗号：删掉元素 + 逗号（独立成行时整行删除）
    const deleteStart = startsLine ? lineStart : element.start;
    let deleteEnd = nextTok.end;
    let cursor = deleteEnd;
    while (cursor < source.length && (source[cursor] === ' ' || source[cursor] === '\t')) cursor += 1;
    if (source[cursor] === '\r') cursor += 1;
    if (source[cursor] === '\n') {
      deleteEnd = cursor + 1;
      next = `${source.slice(0, deleteStart)}${source.slice(deleteEnd)}`;
    } else {
      next = `${source.slice(0, element.start)}${source.slice(nextTok.end)}`;
    }
  } else if (prevTok && prevTok.type === 'punct' && prevTok.value === ',') {
    // 最后一个元素（后面没有逗号）：删掉前面的逗号 + 元素所在行（或元素本身）
    const deleteStart = startsLine ? lineStart : element.start;
    let deleteEnd = element.end;
    let cursor = deleteEnd;
    while (cursor < source.length && (source[cursor] === ' ' || source[cursor] === '\t')) cursor += 1;
    if (source[cursor] === '\r') cursor += 1;
    if (source[cursor] === '\n') deleteEnd = cursor + 1;
    next = `${source.slice(0, prevTok.start)}${source.slice(prevTok.end, deleteStart)}${source.slice(deleteEnd)}`;
  } else {
    // 唯一元素：整行删除（单行数组则只删元素）
    const deleteStart = startsLine ? lineStart : element.start;
    let deleteEnd = element.end;
    let cursor = deleteEnd;
    while (cursor < source.length && (source[cursor] === ' ' || source[cursor] === '\t')) cursor += 1;
    if (source[cursor] === '\r') cursor += 1;
    if (source[cursor] === '\n') deleteEnd = cursor + 1;
    next = `${source.slice(0, deleteStart)}${source.slice(deleteEnd)}`;
  }

  const expected = previous.filter((_, i) => i !== index);
  assertSameArray(readArrayChecked(next, key, `删除 ${key}[${index}]`), expected, `删除 ${key}[${index}]`);
  return next;
}

// ---------------------------------------------------------------------------
// 输入解析：GitHub 地址 / npm 包名 → OpenCode plugins 规格
// ---------------------------------------------------------------------------

export interface ParsedAddInput {
  spec: string;
  kind: 'github' | 'npm';
}

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]+$/;
const REF_RE = /^[A-Za-z0-9._/-]+$/;

function validSubpath(subpath: string): boolean {
  return subpath.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function buildGithubSpec(owner: string, repo: string, ref?: string, subpath?: string): string {
  let spec = `github:${owner}/${repo.replace(/\.git$/i, '')}`;
  if (ref) spec += `#${ref}`;
  if (subpath) spec += `::path:${subpath}`;
  return spec;
}

function githubPartsError(owner: string, repo: string, ref?: string, subpath?: string): string | null {
  if (!OWNER_RE.test(owner)) return 'GitHub 用户名格式不正确';
  if (!REPO_RE.test(repo) || repo === '.' || repo === '..') return 'GitHub 仓库名格式不正确';
  if (ref !== undefined && (!REF_RE.test(ref) || ref === '')) return '分支 / 标签名不合法';
  if (subpath !== undefined && subpath !== '' && (!REF_RE.test(subpath) || !validSubpath(subpath))) return '子目录路径不合法';
  return null;
}

/**
 * 把用户输入解析为 OpenCode 能识别的插件规格：
 * - https://github.com/owner/repo（或 …/tree/<ref>/<子目录>）→ github:owner/repo[#ref][::path:<子目录>]
 * - github:owner/repo[#ref][::path:<子目录>]、git@github.com:owner/repo、owner/repo → 同上
 * - npm 包名（可选 @版本）→ 原样
 */
export function parseAddInput(raw: string): ParsedAddInput | { error: string } {
  let input = raw.trim();
  if (!input) return { error: '请输入 GitHub 地址或 npm 包名' };
  if (/\s/.test(input)) return { error: '输入中不能包含空格' };
  if (/^(www\.)?github\.com\//i.test(input)) input = `https://${input}`;

  if (/^github:/i.test(input)) {
    const match = /^github:([^/#]+)\/([^/#]+?)(?:#([^#]+?))?(?:::path:(.+))?$/i.exec(input);
    if (!match) return { error: 'github: 规格格式应为 github:owner/repo[#分支][::path:子目录]' };
    const [, owner = '', rawRepo = '', ref, subpath] = match;
    const error = githubPartsError(owner, rawRepo, ref, subpath);
    if (error) return { error };
    return { spec: buildGithubSpec(owner, rawRepo, ref, subpath), kind: 'github' };
  }

  const ssh = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(input);
  if (ssh) {
    const [, owner = '', repo = ''] = ssh;
    const error = githubPartsError(owner, repo);
    if (error) return { error };
    return { spec: buildGithubSpec(owner, repo), kind: 'github' };
  }

  if (/^https?:\/\//i.test(input)) {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      return { error: '链接格式不正确' };
    }
    const host = url.hostname.toLowerCase();
    if (host !== 'github.com' && host !== 'www.github.com') {
      return { error: '目前只支持 GitHub 仓库链接（github.com）或 npm 包名' };
    }
    let parts: string[];
    try {
      parts = url.pathname.split('/').filter(Boolean).map((part) => decodeURIComponent(part));
    } catch {
      return { error: '链接路径包含无法解析的字符' };
    }
    if (parts.length < 2) return { error: '链接应指向仓库：https://github.com/owner/repo' };
    const [owner = '', rawRepo = '', ...rest] = parts;
    const error = githubPartsError(owner, rawRepo);
    if (error) return { error };
    if (rest.length === 0) return { spec: buildGithubSpec(owner, rawRepo), kind: 'github' };
    if (rest[0] === 'tree' && rest[1]) {
      const ref = rest[1];
      let subpath = rest.slice(2).join('/');
      try {
        subpath = decodeURIComponent(subpath);
      } catch {
        // 保留原样
      }
      subpath = subpath.replace(/^\/+|\/+$/g, '');
      const treeError = githubPartsError(owner, rawRepo, ref, subpath);
      if (treeError) return { error: treeError };
      return { spec: buildGithubSpec(owner, rawRepo, ref, subpath || undefined), kind: 'github' };
    }
    return { error: '请填写仓库地址，或 …/tree/<分支>/<插件子目录>；文件 / Issue 等链接不能安装' };
  }

  if (!input.startsWith('@')) {
    const short = /^([^/]+)\/([^/]+)$/.exec(input);
    if (short) {
      const [, owner = '', rawRepo = ''] = short;
      const error = githubPartsError(owner, rawRepo.replace(/\.git$/i, ''));
      if (error) return { error };
      return { spec: buildGithubSpec(owner, rawRepo), kind: 'github' };
    }
  }

  if (parseNpmSpec(input)) return { spec: input, kind: 'npm' };
  return {
    error: '无法识别：请输入 GitHub 仓库链接（https://github.com/owner/repo）、owner/repo 或 npm 包名',
  };
}

// ---------------------------------------------------------------------------
// 新增插件：写入配置
// ---------------------------------------------------------------------------

const GLOBAL_CONFIG_EXISTING = ['~/.config/opencode/opencode.jsonc', '~/.config/opencode/opencode.json'];
const PROJECT_CONFIG_EXISTING = ['.opencode/opencode.jsonc', '.opencode/opencode.json', 'opencode.jsonc', 'opencode.json'];
const GLOBAL_CONFIG_DEFAULT = '~/.config/opencode/opencode.json';
const PROJECT_CONFIG_DEFAULT = '.opencode/opencode.json';

export interface AddTarget {
  path: string;
  exists: boolean;
}

async function isFile(fs: FsBridge, path: string): Promise<boolean> {
  try {
    return (await fs.stat(path)).kind === 'file';
  } catch {
    return false;
  }
}

async function readFileText(fs: FsBridge, path: string): Promise<string | undefined> {
  try {
    return (await fs.readFile(path)).content;
  } catch {
    return undefined;
  }
}

/** 计算新增插件会写入哪个配置文件：优先已有的最高优先级配置，否则给出默认新建路径。 */
export async function resolveAddTarget(fs: FsBridge, scope: Origin): Promise<AddTarget> {
  const existing = scope === 'global' ? GLOBAL_CONFIG_EXISTING : PROJECT_CONFIG_EXISTING;
  for (const path of existing) {
    if (await isFile(fs, path)) return { path, exists: true };
  }
  return { path: scope === 'global' ? GLOBAL_CONFIG_DEFAULT : PROJECT_CONFIG_DEFAULT, exists: false };
}

export function emptyConfigText(): string {
  return '{\n  "$schema": "https://opencode.ai/config.json",\n  "plugins": []\n}\n';
}

export interface AddPluginResult {
  file: string;
  spec: string;
  /** 是否新建了配置文件。 */
  created: boolean;
}

/** 解析输入、写入配置；返回写入的文件与规格。不改动 OpenCode 进程，由 OpenCode 自动重载并下载安装。 */
export async function addPluginSpec(
  fs: WritableFs,
  input: string,
  scope: Origin,
  hasProject: boolean,
): Promise<AddPluginResult> {
  const parsed = parseAddInput(input);
  if ('error' in parsed) fail(parsed.error);
  if (scope === 'project' && !hasProject) fail('未打开项目，只能安装到全局配置');

  const target = await resolveAddTarget(fs, scope);
  let source = target.exists ? await readFileText(fs, target.path) : '';
  if (source === undefined) fail(`无法读取 ${target.path}`);
  if (!source.trim()) source = emptyConfigText();

  let previous: unknown[] | null;
  try {
    previous = readPluginsArray(source, 'plugins');
  } catch (error) {
    fail(`${target.path} 解析失败，无法安全修改：${errorMessage(error)}`);
  }
  if ((previous ?? []).some((entry) => entry === parsed.spec)) {
    fail(`该插件已在 ${target.path} 中声明`);
  }
  // 旧版 plugin 字段里有同一条目也算重复
  try {
    const doc = parseJsonc(source) as Record<string, unknown>;
    const legacy = doc?.plugin;
    if (Array.isArray(legacy) && legacy.includes(parsed.spec)) {
      fail(`该插件已在 ${target.path} 的 plugin 字段中声明`);
    }
  } catch (error) {
    if (error instanceof ConfigEditError) throw error;
  }

  const next = insertPluginEntry(source, parsed.spec, 'plugins');
  try {
    await fs.writeFile(target.path, next);
  } catch (error) {
    fail(`写入 ${target.path} 失败：${describeError(error)}`);
  }
  return { file: target.path, spec: parsed.spec, created: !target.exists };
}

// ---------------------------------------------------------------------------
// 启用 / 禁用插件
// ---------------------------------------------------------------------------

interface LoadedConfig {
  file: string;
  text: string;
  doc: Record<string, unknown>;
}

interface ToggleRule {
  raw: string;
  target: string;
  enable: boolean;
  explicit: boolean;
  file: string;
  index: number;
}

const RULE_FIELD = 'plugins';

async function loadConfigs(fs: FsBridge, hasProject: boolean): Promise<LoadedConfig[]> {
  const list: LoadedConfig[] = [];
  for (const loc of configLocations(hasProject)) {
    if (!(await isFile(fs, loc.path))) continue;
    let text: string;
    try {
      text = (await fs.readFile(loc.path)).content;
    } catch (error) {
      fail(`无法读取 ${loc.path}：${describeError(error)}`);
    }
    let doc: unknown;
    try {
      doc = parseJsonc(text);
    } catch (error) {
      fail(`${loc.path} 解析失败，无法安全修改：${errorMessage(error)}`);
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) fail(`${loc.path} 顶层不是对象`);
    list.push({ file: loc.path, text, doc: doc as Record<string, unknown> });
  }
  return list;
}

/** 普通声明条目能匹配到的 ID 候选（包名 / 去 scope 包名 / 本地目录名）。 */
function declareTargets(spec: string, base: string): string[] {
  if (isLocalSpec(spec)) {
    const resolved = resolveLocalSpec(spec, base);
    const name = baseNameOf(resolved.replace(/[\\/]+$/, ''));
    const targets = [name];
    if (name.includes('.')) targets.push(name.replace(/\.[^.]+$/, ''));
    return targets.filter(Boolean);
  }
  if (isGitSpec(spec)) return [spec];
  const npm = parseNpmSpec(spec);
  if (npm) return [npm.name, stripScope(npm.name)];
  return [spec];
}

function rulesFromConfigs(configs: LoadedConfig[], hasProject: boolean): ToggleRule[] {
  const bases = new Map(configLocations(hasProject).map((loc) => [loc.path, loc.base]));
  const rules: ToggleRule[] = [];
  for (const config of configs) {
    for (const field of Object.keys(config.doc)) {
      if (field !== 'plugin' && field !== 'plugins') continue;
      const value = config.doc[field];
      if (!Array.isArray(value)) continue;
      const legacy = field === 'plugin';
      value.forEach((entry, index) => {
        const spec = configEntrySpec(entry);
        if (!spec) return;
        if (!legacy && isRuleSpec(spec)) {
          const enable = !spec.startsWith('-');
          rules.push({
            raw: spec,
            target: enable ? spec : spec.slice(1),
            enable,
            explicit: true,
            file: config.file,
            index,
          });
          return;
        }
        if (legacy) return;
        const base = bases.get(config.file) ?? '';
        for (const target of declareTargets(spec, base)) {
          rules.push({ raw: spec, target, enable: true, explicit: false, file: config.file, index });
        }
      });
    }
  }
  return rules;
}

function findLastRule(rules: ToggleRule[], ids: string[]): ToggleRule | undefined {
  let last: ToggleRule | undefined;
  for (const rule of rules) {
    if (ruleMatches(rule.target, ids)) last = rule;
  }
  return last;
}

async function originConfigPath(fs: FsBridge, item: PluginItem, hasProject: boolean): Promise<string> {
  if (item.source === 'config' && item.configFile) return item.configFile;
  if (item.origin === 'project' && hasProject) return (await resolveAddTarget(fs, 'project')).path;
  return (await resolveAddTarget(fs, 'global')).path;
}

/** 在通配禁用规则后追加的“重新启用”条目：npm / Git 复用原声明规格，本地与目录插件用插件 ID。 */
function positiveEntryFor(item: PluginItem, targetId: string): string {
  if (item.source === 'config' && item.spec && (item.kind === 'npm' || item.kind === 'git')) {
    return item.spec.startsWith('-') ? item.spec.slice(1) : item.spec;
  }
  return targetId;
}

export interface ToggleOptions {
  hasProject: boolean;
}

export interface ToggleResult {
  enabled: boolean;
  /** 实际写入过的配置文件（可能多个：启用时可能移除多条禁用规则）。 */
  changedFiles: string[];
  /** 写入规则时使用的插件 ID。 */
  target: string;
}

async function writeConfig(fs: WritableFs, file: string, text: string): Promise<void> {
  try {
    await fs.writeFile(file, text);
  } catch (error) {
    fail(`写入 ${file} 失败：${describeError(error)}`);
  }
}

/**
 * 启用 / 禁用插件：
 * - 禁用：在“当前最后生效规则所在配置”末尾追加 `-<插件 ID>`（没有规则时写到插件来源配置）。
 * - 启用：删除精确的 `-<插件 ID>` 规则；若是通配禁用（-* / -前缀.*），在其后追加正向声明覆盖。
 * 每一步都会重新读写并校验配置文件，遇到无法安全处理的情况直接报错、不写入。
 */
export async function setPluginEnabled(
  fs: WritableFs,
  item: PluginItem,
  wantEnabled: boolean,
  options: ToggleOptions,
): Promise<ToggleResult> {
  const ids = ruleIdsForItem(item);
  const targetId = ids[0];
  if (!targetId) fail('无法确定该插件的 ID，OpenCode 不能通过配置开关它');

  const changedFiles: string[] = [];
  const remember = (file: string) => {
    if (!changedFiles.includes(file)) changedFiles.push(file);
  };

  for (let step = 0; step < 12; step += 1) {
    const configs = await loadConfigs(fs, options.hasProject);
    const rules = rulesFromConfigs(configs, options.hasProject);
    const last = findLastRule(rules, ids);
    const textOf = (file: string) => configs.find((config) => config.file === file)?.text;

    if (wantEnabled) {
      if (!last || last.enable) return { enabled: true, changedFiles, target: targetId };

      if (!last.target.includes('*')) {
        // 精确禁用规则：直接删除该条目，再重新判断（可能还有更早的禁用规则）
        const text = textOf(last.file);
        if (text === undefined) fail(`找不到包含规则的配置文件 ${last.file}`);
        const next = removePluginEntry(text, last.index, RULE_FIELD);
        await writeConfig(fs, last.file, next);
        remember(last.file);
        continue;
      }

      // 通配禁用（-* 或 -前缀.*）：在规则所在文件末尾追加正向条目
      const text = textOf(last.file);
      if (text === undefined) fail(`找不到包含规则的配置文件 ${last.file}`);
      const value = positiveEntryFor(item, targetId);
      let next = insertPluginEntry(text, value, RULE_FIELD);
      await writeConfig(fs, last.file, next);
      remember(last.file);

      let verify = rulesFromConfigs(await loadConfigs(fs, options.hasProject), options.hasProject);
      let verifyLast = findLastRule(verify, ids);
      if (verifyLast && !verifyLast.enable && value !== targetId) {
        // 声明规格没被识别成该 ID 时，再尝试直接追加插件 ID
        next = insertPluginEntry(next, targetId, RULE_FIELD);
        await writeConfig(fs, last.file, next);
        verify = rulesFromConfigs(await loadConfigs(fs, options.hasProject), options.hasProject);
        verifyLast = findLastRule(verify, ids);
      }
      if (verifyLast && !verifyLast.enable) {
        fail(`已写入配置，但 OpenCode 规则仍未把插件 ID「${targetId}」识别为启用；请手动检查 ${last.file}`);
      }
      return { enabled: true, changedFiles, target: targetId };
    }

    // 禁用
    if (last && last.explicit && !last.enable) {
      return { enabled: false, changedFiles, target: targetId };
    }
    const file = last?.file ?? (await originConfigPath(fs, item, options.hasProject));
    let source = textOf(file);
    if (source === undefined) source = await readFileText(fs, file);
    if (source === undefined || !source.trim()) source = emptyConfigText();
    const next = insertPluginEntry(source, `-${targetId}`, RULE_FIELD);
    await writeConfig(fs, file, next);
    remember(file);

    const verify = rulesFromConfigs(await loadConfigs(fs, options.hasProject), options.hasProject);
    const verifyLast = findLastRule(verify, ids);
    if (verifyLast && verifyLast.enable) {
      fail(`已追加 -${targetId}，但读取时插件仍为启用状态，请手动检查 ${file}`);
    }
    return { enabled: false, changedFiles, target: targetId };
  }
  fail('开关规则调整次数过多，已中止');
}
