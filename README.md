# OpenCode Plugins — OpenChamber 扩展

在 OpenChamber 的右侧栏（面板轨道）里查看 **OpenCode 已配置 / 已发现的插件**：全局与当前项目、npm 与本地、已启用与已禁用，一眼看清。只读视图，不修改任何文件。

![列表面板](dev/shots/list-light.png)

| 详情（npm 插件，敏感选项已遮蔽） | 详情（本地插件源码预览） | 深色主题 |
| --- | --- | --- |
| ![详情](dev/shots/detail-light.png) | ![源码预览](dev/shots/detail-file.png) | ![深色](dev/shots/list-dark.png) |

---

## 1. 安装到 OpenChamber（设置 → 扩展）

**方式 A：文件夹（推荐，可边改边刷新）**

1. 打开 OpenChamber → 左下角 **设置** → **扩展**。
2. 点 **添加扩展**，粘贴这个文件夹的绝对路径：

   ```text
   G:\_Project\Python\opencode_extension_show\opencode-plugins
   ```

3. 在权限审批框里确认：
   - **读取当前项目内的文件**（`files`）
   - **读取 `~/.config/opencode` 与 `~/.cache/opencode/node_modules` 下的部分文件**（`filesystem`）
4. 批准后，右侧栏出现插头图标 **OpenCode Plugins**，点击即可打开面板；也可以从侧边栏的 **Pages** 菜单把它作为全屏页面打开。

**方式 B：ZIP**：在添加扩展里选择 `opencode-plugins.zip`（与本说明同级）。

> 扩展安装后不需联网、不需要 `npm install`：`opencode-plugins/panel/main.js` 已经是打好的单文件 IIFE。

---

## 2. 它展示什么

数据全部来自对 OpenCode 配置与目录的只读扫描（支持 OpenCode V2 的 `plugins` 与 V1 的 `plugin`）：

| 来源 | 路径 | 说明 |
| --- | --- | --- |
| 全局配置 | `~/.config/opencode/opencode.jsonc`、`opencode.json` | `plugins`（V2）/ `plugin`（V1）数组里的 npm 包、Git 地址、本地路径、对象条目（`{ package, options }`）与开关规则 |
| 项目配置 | `opencode.jsonc`、`opencode.json`、`.opencode/opencode.jsonc`、`.opencode/opencode.json` | 同上；相对路径按「包含该条目的配置文件所在目录」解析 |
| 全局插件目录 | `~/.config/opencode/plugins/`（V2 自动发现）、`~/.config/opencode/plugin/`（V1 旧目录） | `.ts/.js/.mjs/.cjs/.mts` 单文件，以及一层插件包目录（有 `package.json` 或 `index/server` 入口） |
| 项目插件目录 | `.opencode/plugins/`、`.opencode/plugin/` | 同上 |
| 版本 / 描述 | `~/.cache/opencode/node_modules/<包名>/package.json`（含 `@scope/包名`） | OpenCode 已安装到缓存时显示实际版本与描述；未命中则显示声明值并标注「未在缓存中找到」 |

### 开关规则的还原

OpenCode 在 `plugins` 数组里按顺序处理规则，后面的覆盖前面的：

```jsonc
{
  "plugins": [
    "*",                        // 启用全部
    "-opencode.provider.*",     // 按前缀禁用
    "opencode.provider.openai", // 后面的声明重新启用
    "-acme.reviewer"            // 按 ID 精确禁用
  ]
}
```

扩展会把 `-id`、`*`、`前缀.*` 作为「开关规则」条目列出来，并据此计算每个插件的 **已启用 / 已禁用** 状态；详情里会写明是哪条规则决定的。普通条目被后面的声明重新启用时，不会残留旧的禁用标记。V1 的 `plugin` 字段只当作插件声明，不解析规则。

> 说明：OpenCode 的规则匹配的是**插件 ID**，它不一定等于 npm 包名或文件名。扩展按「包名、去掉 scope 的包名、本地目录/文件名、package.json 的 name」做尽力匹配；对不上号的规则仍会作为条目展示，不会被隐藏。

---

## 3. 面板交互

- **标题栏**：插件计数（含已禁用、规则条数）+ **刷新**（重新扫描）。
- **分页**：全部 / 全局 / 项目，带数量；未打开项目时「项目」页给出提示。
- **搜索**：按插件名、声明、路径、来源、描述、类型过滤，空格分隔多个关键词为「且」。
- **分组列表**：按 `全局 · ~/.config/opencode` 与 `当前项目 · <目录名>` 分组；每行显示类型标签（npm / 路径 / git / 规则 / TS / 包）、名称、来源与状态徽章（已启用 / 已禁用 / 启用规则 / 禁用规则）、版本或大小。
- **详情页**（点任意条目）：
  - 类型说明、来源、声明、路径、入口、版本（是否已缓存）、描述、状态（由哪条规则决定）、大小 / 修改时间；
  - **选项**：`{ package, options }` 中的 options 会原样展示结构，但疑似密钥字段（`key / token / secret / password / auth / cookie / credential`）的值替换为 `••••••`；
  - **复制信息**：把插件摘要复制到剪贴板；
  - **在对话中询问**：把「帮我分析这个 OpenCode 插件…」填进当前会话输入框（不发送）；
  - **源码预览**：本地文件 / 插件包入口读取前 80 行（最多 8000 字符）并标注截断。
- **异常提示**：配置解析失败、字段类型错误等显示黄色警告；路径无权限 / 越界显示红色错误，其余来源继续展示。
- **只读**：没有写入、删除、执行命令、联网行为；页脚始终注明「只读视图 · 不会修改配置」。

---

## 4. 权限与安全边界

| 项目 | 内容 |
| --- | --- |
| 声明的能力 | `capabilities: ["files"]`（项目内相对路径读取）、`filesystem`（由下面的模式自动派生） |
| 文件系统模式 | `~/.config/opencode`、`~/.config/opencode/**`、`~/.cache/opencode/node_modules/*/package.json`、`~/.cache/opencode/node_modules/@*/*/package.json` |
| 不申请的能力 | `prompt`、`sessions`、`model`、`shells`、`notify`、`network`、`service` 等一律未声明 |
| 网络 | 无 `origins`、无 `integration`；页面在沙箱 iframe 中不发任何网络请求 |
| 写入 | 只调用 `readFile / listDir / stat`，从不调用 `writeFile` |
| 对话写入 | 「在对话中询问」只调用 `compose`（放进输入框，不发送）与 `toast` / `writeClipboard` |

---

## 5. 目录结构

```text
opencode_extension_show/
├── opencode-plugins/            ← 在 OpenChamber「添加扩展」时填写的文件夹（可直接分发）
│   ├── package.json             # 扩展 manifest（openchamber 块）
│   ├── icon.svg                 # 轨道图标（currentColor 描边，随主题变色）
│   ├── README.md                # 简版说明
│   └── panel/
│       ├── index.html           # 面板入口（经典脚本加载 main.js）
│       ├── panel.css            # 面板样式（基于 --oc-* 主题变量，带兜底值）
│       └── main.js              # 构建产物：单文件 IIFE（约 98 KB）
├── src/
│   ├── core.ts                  # 纯逻辑：JSONC 解析、规格分类、路径解析、插件发现与规则计算
│   ├── app.ts                   # 面板 UI（依赖注入 AppHost，使用 @openchamber/sdk/ui）
│   └── main.ts                  # 真实入口：connectHost() + mountApp()
├── dev/                         # 本地 mock 预览（不在扩展包内）
│   ├── preview.ts / preview.html / preview.bundle.js
│   └── shots/                   # 预览截图
├── scripts/
│   ├── build.mjs                # esbuild → IIFE 打包
│   └── check.mjs                # 用 @openchamber/sdk/schemas 校验 manifest 与产物
├── test/core.test.ts            # 16 个单元测试（node --test，直接跑 TS）
└── package.json                 # 开发依赖与脚本
```

文件比分发形态多：`opencode-plugins/` 是唯一需要交给 OpenChamber 的文件夹，`src/`、`dev/`、`test/`、`scripts/` 只用于开发和构建。

---

## 6. 开发命令

```bash
npm install            # 安装开发依赖（@openchamber/sdk 2.11.0、esbuild、typescript）
npm run build          # 构建 opencode-plugins/panel/main.js
npm run typecheck      # tsc --noEmit
npm test               # 单元测试（Node 22 原生 TS 类型剥离）
npm run check          # 用 OpenChamber 官方 manifest 解析器校验扩展包
npm run build:preview  # 额外构建 dev/preview.bundle.js（mock host 预览）
```

预览页 `dev/preview.html` 支持参数：`?theme=dark`、`?surface=page`、`?item=<名称片段>`（打开详情）、`?noproject=1`（模拟未打开项目）。

**本机验证记录**

- `npm run check`：`@openchamber/sdk@2.11.0` 的 `parseManifestJson` 通过；请求能力 `files, filesystem`。
- `npm test`：16/16 通过（JSONC、npm/本地/Git 规格、规则覆盖与前缀通配、V1 兼容、损坏配置降级、未授权错误、敏感字段遮蔽等）。
- 本机 OpenChamber 版本经 `app.asar` 内 `package.json` 确认为 `2.11.0`，与构建所用 SDK 版本一致；并根据本机安装包内服务端 `lib/guests/files.js` 的 `globToRegExp` / `resolveGuestFilePath` 核对了上述 4 条 filesystem 模式（`~/.config/opencode/**` 可同时匹配目录本身与其下任意文件；`@*/*/package.json` 匹配 scoped 包）。
- 界面在 Edge 无头模式下用 mock host 截图检查了浅色 / 深色 / 详情 / 规则 / 无项目等状态。

---

## 7. 已知限制

- **远端模式**：如果 OpenChamber 连接的是另一台机器上的 server，读取的是那台机器上的 `~` 与项目目录；插件本身在那台机器上运行，结果仍然正确，只是不会反映你本地电脑的文件。
- **不是「实际加载列表」**：扩展只做静态读取，无法执行 `opencode plugin list`，因此运行时才确定的插件真实 ID、内置插件（如 `opencode.config.policy`）的启用状态无法枚举；它与 `opencode plugin list` 的口径可能略有差异。
- **自定义配置目录**：不读取 `OPENCODE_CONFIG`、`OPENCODE_CONFIG_DIR` 等环境变量指向的另类路径，只覆盖默认的 `~/.config/opencode` 与项目目录。
- **OpenChamber 扩展自带的 OpenCode 插件**（其他扩展通过 `contributes.opencodePlugin` 注入的插件目录）不单独枚举；如果它们的目录写进了 `~/.config/opencode/plugins/` 或配置，会随常规扫描一起出现。
- **规则匹配是尽力而为**：如上文所述，规则针对插件 ID 而非包名。
- 详情页的源码预览只读前 80 行 / 8000 字符；超过 2 MB 的文件宿主会拒绝读取并显示提示。

---

## 8. 设计取舍

1. **只读 + 最小权限**：查看插件不需要写权限，因此不申请 `service`、不写配置、不执行命令、不联网；4 条 `filesystem` 模式精确圈定到 OpenCode 的配置目录与 npm 缓存里的 `package.json`，不申请 `~/**` 这类大范围授权。
2. **纯静态发现**：OpenChamber 的 guest 桥没有「查询 OpenCode 插件」的 API，所以直接从 OpenCode 真正读取的位置（配置数组 + 自动发现目录 + 缓存元数据）还原，结果与 OpenCode 文档描述一致。
3. **逻辑与视图分离**：`core.ts` 不依赖 DOM / host，方便单测与 mock 预览；`app.ts` 只通过注入的 `AppHost` 与宿主交互，真实入口 `main.ts` 直接传 `connectHost()` 的客户端。
4. **复用官方 UI kit**：按钮、分页、搜索、列表、空状态、加载、横幅全部来自 `@openchamber/sdk/ui`，颜色与圆角由宿主在运行时注入，主题切换无需改代码；少量自定义样式（详情卡片、徽章、源码块）只使用 `--oc-*` 变量并带兜底色。
5. **安全展示**：所有来自插件的文本都用 `textContent` 写入，不拼 HTML；options 中的疑似密钥默认遮蔽，复制内容不包含 options 值。
