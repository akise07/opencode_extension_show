# OpenCode Plugins — OpenChamber 扩展

在 OpenChamber 的侧栏里 **查看、新增、启用 / 禁用** OpenCode 插件：全局与当前项目、npm 与本地与 Git、已安装版本与源码 ID 一目了然；支持粘贴 GitHub 地址（或 npm 包名）安装，由 OpenCode 自动下载并加载。

![列表面板](dev/shots/list-light.png)

| 详情（npm 插件 · 开关按钮） | 新增插件 | 禁用后启用（移除项目里的禁用规则） |
| --- | --- | --- |
| ![详情](dev/shots/detail-magic.png) | ![新增](dev/shots/add-filled.png) | ![启用后](dev/shots/toggle-detail.png) |

| 本地插件详情（源码预览） | 深色主题 | 未打开项目 |
| --- | --- | --- |
| ![源码预览](dev/shots/detail-file.png) | ![深色](dev/shots/list-dark.png) | ![未打开项目](dev/shots/noproject.png) |

---

## 1. 安装到 OpenChamber（设置 → 扩展）

**方式 A：文件夹（推荐，可随时重新构建刷新）**

1. 打开 OpenChamber → **设置** → **扩展**。
2. 点 **添加扩展**，粘贴这个文件夹的绝对路径：

   ```text
   G:\_Project\Python\opencode_extension_show\opencode-plugins
   ```

3. 审批框里确认权限：
   - **读取 / 写入当前项目内的文件**（`files`）——项目级 `opencode.json(c)`、`.opencode/opencode.json`
   - **读取 / 写入 `~/.config/opencode` 与 `~/.cache/opencode/npm`**（`filesystem`）
4. 批准后右侧栏出现插头图标 **OpenCode Plugins**；也可从侧边栏 **Pages** 菜单全屏打开。

**方式 B：ZIP**：在添加扩展里选择 `opencode-plugins.zip`。

> 扩展安装后不需要 `npm install`：`opencode-plugins/panel/main.js` 是打好的单文件 IIFE。

---

## 2. 功能总览

| 操作 | 入口 | 行为 |
| --- | --- | --- |
| **查看** | 列表 / 分页 / 搜索 / 详情 | 全局与项目分组；类型、来源、状态（含是哪条规则生效）、版本、缓存、源码预览（前 80 行） |
| **新增** | 右上角 **＋ 新增** | 输入 GitHub 地址（或 npm 包名）→ 写入全局 / 项目配置的 `plugins` 数组 → OpenCode 自动下载并加载；面板每隔 2.5s / 5s / 10s 自动复查，直到缓存里出现版本 |
| **启用 / 禁用** | 插件详情里的 **禁用插件 / 启用插件** | 改写配置文件里的 `-插件ID` 规则；写前校验、写后重扫，详情与列表立即反映新状态 |
| 其他 | 详情 | 复制信息、在对话中询问（只填入输入框不发送）、源码预览 |

---

## 3. 新增：从 GitHub 地址或 npm 包名安装

在 **新增** 表单里粘贴以下任一形式，实时预览「将写入的规格」与「目标配置文件」：

| 输入 | 写入 `plugins` 的规格 |
| --- | --- |
| `https://github.com/owner/repo` | `github:owner/repo` |
| `https://github.com/owner/repo.git` / `github.com/owner/repo` / `owner/repo` | `github:owner/repo` |
| `git@github.com:owner/repo.git` / `ssh://git@github.com/owner/repo.git` | `github:owner/repo` |
| `https://github.com/owner/plugins/tree/main/packages/plugin` | `github:owner/plugins#main::path:packages/plugin` |
| `github:owner/repo[#分支][::path:子目录]` | 原样规范化 |
| `opencode-wakatime` / `opencode-wakatime@1.3.0` / `@scope/pkg@latest` | 原样（npm 包名） |

**写入位置**（安装范围可选 全局 / 当前项目；未打开项目时只能选全局）：

| 范围 | 优先写入已存在的 | 都不存在时新建 |
| --- | --- | --- |
| 全局 | `~/.config/opencode/opencode.jsonc` → `opencode.json` | `~/.config/opencode/opencode.json`（带 `$schema`） |
| 当前项目 | `.opencode/opencode.jsonc` → `.opencode/opencode.json` → `opencode.jsonc` → `opencode.json` | `.opencode/opencode.json`（带 `$schema`） |

- 同一规格已在该配置文件声明（包括旧版 `plugin` 字段）时会拒绝并提示，不重复写入。
- **「下载并安装」由 OpenCode 完成**：写入后 OpenCode 监控到配置变化会自动重载，并把这行规格从 GitHub / npm 下载安装到 `~/.cache/opencode/npm/<规格>/<时间戳>/`，随后插件生效。扩展本身不执行下载命令、不联网。
- 实测（OpenCode 2.3.2，隔离环境）：把 `github:sindresorhus/parse-ms` 写进 `plugins` 后约 6 秒内出现在缓存与 `opencode plugin list` 中；写启用 / 禁用规则后热重载立即生效，无需重启。

---

## 4. 启用 / 禁用：基于「插件 ID」的规则

OpenCode 的启停规则匹配的是**插件 ID**（插件导出对象里的 `id`，如 `opencode-magic-context`、`acme.reviewer`），不是 npm 包名或文件名。扩展的做法：

1. **静态解析插件 ID**：读取入口源码（本地文件、插件包入口、npm / Git 缓存包入口，≤ 1.5 MB）匹配 `{ id: "…", setup / server / hooks … }`；失败时回退到「去 scope 包名 / 目录名」推断，并在详情里标注「推断」或「未声明」。
2. **规则模型**：`plugins` 按顺序处理；`-id`、`*`、`前缀.*` 是显式规则；普通声明条目等同于启用；后面的规则覆盖前面的。
3. **禁用**：在「当前最后生效规则所在的配置文件」末尾追加 `-<插件ID>`（没有任何规则时写入插件来源配置；目录插件写入已有配置或新建默认配置）。
4. **启用**：
   - 若被精确规则 `-<插件ID>` 禁用 → 从对应配置文件里删除该条目（若还有更早的禁用规则会继续处理）；
   - 若被通配规则（`-*`、`-前缀.*`）禁用 → 在规则所在文件末尾追加正向条目（npm / Git 复用原声明规格，本地与目录插件追加插件 ID）覆盖它。
   - 已经启用或已经禁用时点击不产生任何写入。
5. **安全编辑 JSONC**：按 token 定位数组与元素，只增删目标条目，**保留注释、缩进与其它字段**；每次写入前都重新解析并核对「修改后的数组 = 修改前的数组 ± 目标条目」，校验不通过或配置本身损坏时直接报错、**不写入**。
6. **确认无 ID 的插件不能开关**：入口源码里没有 `id` 的插件（如 `export default { setup }`）OpenCode 无法用规则匹配，详情会说明原因并禁用开关按钮（实测 OpenCode 2.3.2 中其 ID 显示为 `-`，`-文件名` 规则无效）。

> 多配置文件近似优先级（从低到高）：全局 `opencode.json` → `opencode.jsonc` → 项目 `opencode.json` → `opencode.jsonc` → `.opencode/opencode.json` → `.opencode/opencode.jsonc`。点开关时总是写入「当前最后生效规则所在文件」，保证在面板里看到的状态与实际一致。

---

## 5. 数据来源

| 来源 | 路径 | 说明 |
| --- | --- | --- |
| 全局配置 | `~/.config/opencode/opencode.jsonc`、`opencode.json` | `plugins`（V2）/ `plugin`（V1 旧字段）里的 npm 包、对象条目 `{ package, options }`、Git 规格、本地路径与开关规则 |
| 项目配置 | `opencode.jsonc`、`opencode.json`、`.opencode/opencode.jsonc`、`.opencode/opencode.json` | 同上；相对路径按「包含该条目的配置文件所在目录」解析 |
| 全局插件目录 | `~/.config/opencode/plugins/`（V2 自动发现）、`~/.config/opencode/plugin/`（V1 旧目录） | 直接放置的 `.ts/.js/.mjs/.cjs/.mts` 文件，及一层插件包目录（有 `package.json` 或 `index / server` 入口） |
| 项目插件目录 | `.opencode/plugins/`、`.opencode/plugin/` | 同上 |
| 已安装缓存 | `~/.cache/opencode/npm/<规格目录>/<时间戳>/package.json` 与 `node_modules/<包>/package.json` | OpenCode V2 布局：npm 包目录名如 `@cortexkit/opencode-magic-context@latest`、`opencode-wakatime@latest`；Git 安装为 `git-<仓库>-<哈希>`。读到实际版本、描述与入口文件 |

---

## 6. 权限与安全边界

| 项目 | 内容 |
| --- | --- |
| 声明的能力 | `capabilities: ["files"]` + `filesystem`（由模式自动派生） |
| 文件系统模式 | `~/.config/opencode`、`~/.config/opencode/**`、`~/.cache/opencode/npm/**` |
| 写入范围 | 仅 OpenCode 配置文件（`~/.config/opencode/opencode.json(c)`、项目 `opencode.json(c)`、`.opencode/opencode.json(c)`）；缓存目录只读 |
| 不申请的能力 | `prompt`、`sessions`、`model`、`shells`、`notify`、`network`、`service` 等一律未声明 |
| 网络 / 进程 | 无 `origins`、无 `integration`、无 `service`；不执行下载、不启动进程 |
| 对话写入 | 「在对话中询问」只调用 `compose`（填入输入框，不发送） |
| 展示安全 | 插件文本一律 `textContent` 写入；options 中疑似密钥字段（apiKey / token / password…）展示时遮蔽为 `••••••`，复制内容不含 options 值 |

---

## 7. 目录结构

```text
opencode_extension_show/
├── opencode-plugins/            ← 在 OpenChamber「添加扩展」时填写的文件夹（可直接分发）
│   ├── package.json             # 扩展 manifest（v1.1.0）
│   ├── icon.svg                 # 轨道图标（currentColor 描边，随主题变色）
│   ├── README.md                # 简版说明
│   └── panel/
│       ├── index.html           # 面板入口
│       ├── panel.css            # 样式（--oc-* 主题变量 + 兜底值）
│       └── main.js              # 构建产物：单文件 IIFE
├── src/
│   ├── core.ts                  # JSONC 解析、规格分类、缓存扫描、插件 ID 静态解析、规则计算
│   ├── mutate.ts                # JSONC 安全改写、输入解析（GitHub/npm）、新增插件、启用/禁用
│   ├── app.ts                   # 面板 UI（列表 / 详情 / 新增表单 / 开关）
│   └── main.ts                  # 真实入口：connectHost() + mountApp()
├── dev/                         # 本地 mock 预览（不在扩展包内）
│   ├── preview.ts / preview.html / preview.bundle.js
│   └── shots/                   # 预览截图
├── scripts/
│   ├── build.mjs                # esbuild → IIFE 打包
│   └── check.mjs                # @openchamber/sdk/schemas 校验 manifest 与产物
├── test/core.test.ts            # 36 个单元测试（node --test 直接跑 TS）
└── package.json                 # 开发依赖与脚本
```

---

## 8. 开发命令与验证记录

```bash
npm install            # @openchamber/sdk 2.11.0、esbuild、typescript
npm run build          # 构建 opencode-plugins/panel/main.js
npm run typecheck      # tsc --noEmit
npm test               # 单元测试（Node 22 原生 TS 类型剥离）
npm run check          # 用 OpenChamber 官方 manifest 解析器校验扩展包
npm run build:preview  # 额外构建 dev/preview.bundle.js（mock host 预览）
```

预览页 `dev/preview.html` 参数：`?theme=dark`、`?surface=page`、`?noproject=1`、`?item=<名称片段>`（打开详情）、`?item=…&toggle=1`（再点一次开关）、`?add=1[&q=<输入>][&submit=1]`（新增表单自动填写 / 提交）。

**已做的验证**

- `npm run check`：`@openchamber/sdk@2.11.0` 的 `parseManifestJson` 通过；请求能力 `files, filesystem`；版本 `1.1.0`（本机 OpenChamber `app.asar` 版本同为 2.11.0）。
- `npm test`：36/36 通过。覆盖 JSONC 解析、npm / 本地 / Git 规格、源码 ID 解析（含真实打包产物形态）、缓存布局（npm & Git 两种目录）、规则顺序与通配、JSONC 插入 / 删除（多行、单行、空数组、尾逗号、注释、缺失字段、对象元素）、GitHub 链接解析与拒绝、新增写入与重复 / 损坏配置处理、禁用→启用往返一致、通配后启用、项目级规则移除、无 ID 插件拒绝等。
- **OpenCode 2.3.2 隔离实验**（临时 `OPENCODE_CONFIG_DIR` / `XDG_*`，不触碰用户真实配置）：
  - 确认插件 ID 来自导出对象的 `id`：`hello-local`、`dir-plugin-id`；无 `id` 的插件列出的 ID 为 `-`。
  - 确认 `-<ID>`、`-*`、`-前缀.*` 按 ID 生效，包名 / 文件名规则**不**生效；`["-*", "hello-local"]` 可重新启用；改配置后热重载无需重启。
  - 确认写入 `plugins: ["github:owner/repo"]` 后 OpenCode 会自动下载安装到 `~/.cache/opencode/npm/git-<仓库>-<哈希>/<时间戳>/node_modules/<包>/`，实际布局与本扩展扫描的一致。
  - 用真实的 `@cortexkit/opencode-magic-context@latest` 缓存验证：其 ID 为 `opencode-magic-context`（与包名、去 scope 包名均不同），`dist/index.js` 中的 `{ id, server, setup }` 能被静态解析命中。
- 界面在 Edge 无头模式下用 mock host 走通了：列表 / 详情 / 源码预览 / **新增（输入 tree 链接 → 提交 → 列表出现新条目）** / **启用（点击后项目 `opencode.jsonc` 里的 `-opencode-wakatime` 被移除并变为已启用）** / 深色 / 未打开项目，并保存截图于 `dev/shots/`。

---

## 9. 已知限制

- **下载依赖 OpenCode**：新增只写配置；若 OpenCode 没在运行、连不上 GitHub/npm 或包构建失败，安装不会完成（详情里会显示「未在 ~/.cache/opencode/npm 中找到」）。
- **远端模式**：连接远端 OpenChamber server 时，配置读写、插件下载都发生在服务器上；本机文件不参与。
- **自定义配置目录**：不处理 `OPENCODE_CONFIG` / `OPENCODE_CONFIG_DIR` 环境变量指向的另类路径，只覆盖默认全局与项目配置。
- **无法静态确认的插件 ID**：入口文件超过 1.5 MB、读取失败或写法特殊时，ID 只能按名称推断（详情会标注），此时开关规则可能不生效；源码确认「未声明 id」的插件不提供开关。
- **开关粒度为当前生效范围**：禁用被项目级声明重新启用的全局插件时，写入的是项目配置（最后生效规则所在文件），因此只影响当前项目。
- **不枚举内置插件与其它 OpenChamber 扩展注入的插件**：只看配置文件与目录里的声明；OpenChamber 扩展通过 `contributes.opencodePlugin` 注入的目录若不在这些位置不会显示。
- **配置手工编辑冲突**：若其它程序在面板打开期间修改了同一配置，点开关时以磁盘上的最新内容为准重新计算，但仍建议刷新后再操作。

---

## 10. 设计取舍

1. **把「下载安装」交给 OpenCode**：OpenCode V2 原生支持 `github:` / npm 规格写入 `plugins` 后自动下载安装与热重载；扩展只负责安全地改配置，因此不需要申请 `service`（本机进程 / 执行命令）或网络权限，也不受 Bun 下载进度拖累。
2. **按真实语义做开关**：实验确认规则匹配的是插件 `id` 而非包名，因此引入了「入口源码静态解析 ID」；解析不到才退回名称推断，并明确标注，避免给出看似成功实则无效的开关。
3. **最小权限 + 写前校验**：权限仍是 `files` + `filesystem`，文件系统模式只有 3 条（配置目录与缓存目录）；缓存只读；JSONC 文本编辑先定位 token、再校验解析结果，确保不破坏用户注释与配置。
4. **逻辑分层**：`core.ts`（发现与解析）、`mutate.ts`（写操作）不依赖 DOM / host，可单测；`app.ts` 通过注入的 `AppHost` 渲染，真实入口 `main.ts` 直接传 `connectHost()`，`dev/preview.ts` 用 mock host 做完整交互预览。
