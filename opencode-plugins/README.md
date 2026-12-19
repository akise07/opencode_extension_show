# OpenCode Plugins

OpenChamber 扩展：在侧栏查看 OpenCode 已配置 / 已发现的插件（只读）。

- 面板：设置 → 扩展 → 添加扩展，选择本文件夹（或 `opencode-plugins.zip`）。
- 权限：`files`（读取当前项目内的文件）与 `filesystem`（读取 `~/.config/opencode` 与 `~/.cache/opencode/node_modules` 下相关 `package.json`）。
- 功能：全局 / 项目分组、搜索、启用状态（含 `-id` / `*` / 前缀通配规则）、详情、复制信息、在对话中询问、本地源码预览；不写文件、不执行命令、不联网。

开发与完整说明见上一级目录的 `README.md`。
