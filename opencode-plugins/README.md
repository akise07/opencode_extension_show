# OpenCode Plugins

OpenChamber 扩展：查看 OpenCode 插件，支持从 GitHub / npm 新增安装、启用 / 禁用。

- 面板：设置 → 扩展 → 添加扩展，选择本文件夹（或 `opencode-plugins.zip`）。
- 权限：`files`（读写当前项目内文件）与 `filesystem`（读写 `~/.config/opencode`、读取 `~/.cache/opencode/npm`）。
- 功能：
  - 查看：全局 / 项目分组、搜索、已启用 / 已禁用（含生效规则）、版本与缓存、插件 ID、源码预览。
  - 新增：粘贴 GitHub 地址（含 `…/tree/<分支>/<子目录>`）或 npm 包名，写入配置后由 OpenCode 自动下载安装。
  - 启用 / 禁用：按真实插件 ID 改写配置里的 `-id` 规则；保留 JSONC 注释，写前校验。
- 边界：不执行命令、不联网、不申请 service；只写 OpenCode 配置文件；options 中疑似密钥字段展示时遮蔽。

开发与完整说明见上一级目录的 `README.md`。
