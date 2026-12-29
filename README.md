# Submodule Manager（子仓库管理）

在 Obsidian **右侧边栏**直观管理 git 子仓库（submodule），替代弹窗式的摘除/恢复脚本。

## 功能

- **状态总览**：每个子仓库一行，状态徽章（已挂载 / 未初始化 / 指针漂移 / 未提交 N 条）+ 分支、文件数、本地与父库指针对比；顶部汇总行的「全部 / 挂载 / 已隐藏 / 未初始化 / 指针漂移」可点击筛选，只显示对应分类，再次点击或点「全部」恢复；
- **点击名称打开网页**：子仓库名称可点击，在系统默认浏览器打开该仓库对应的远端网页（优先 origin，未挂载时回退 `.gitmodules` 的 url；自动规范化 SSH / ssh:// / 含凭据的 https / 带端口 Gitea 地址）；
- **初始化并拉取**：全新克隆父仓库后，逐个（或一键全部）初始化指定子仓库并拉取到父库锁定的提交，支持递归嵌套子仓库；
- **拉取更新**：在子仓库当前分支上 `git pull --ff-only`；
- **隐藏 / 取消隐藏**：`git submodule deinit` 释放磁盘、停止 Obsidian 索引；有未提交改动时自动 `stash`（标记 `ob-hide`），恢复后自动 `stash pop` 还原，数据不丢。隐藏后 git 数据仍在本地——面板显示蓝色"已隐藏"徽章与**取消隐藏**按钮（离线秒级恢复，无需联网）；与"未初始化"（本地无数据、需联网克隆，显示**初始化并拉取**按钮）明确区分；
- **深度移除**：隐藏的加强版——在 deinit 基础上再删除 `.git/modules` 里的 git 数据目录，**彻底释放磁盘**（隐藏只删工作区文件，git 历史/对象仍留在 .git/modules 占空间）。父库记录（.gitmodules + 锁定指针）不动，随时可重新"初始化并拉取"，但恢复需联网重新克隆。三重安全检查全过才允许执行：无 stash 暂存、无未提交改动、当前 HEAD 已在远端分支上；
- **提交**：弹出备注输入框（必填、⌘/Ctrl+Enter 快捷提交）后对子仓库执行 `git add -A` + `git commit`；detached HEAD 时拒绝，避免产生游离提交；
- **推送**：对子仓库执行 `git push`，无 upstream 时自动 `-u origin <当前分支>` 建立跟踪，无远端或推送被拒时透出 git 原始报错；
- **更新父库指针**：漂移时把父库记录的指针**前进**到子仓库当前提交（与「对齐父库指针」的回退方向相反）。弹窗可填父库 commit 说明（默认预填），留空则只暂存 gitlink 不提交；只 `git add -- <子仓库路径>`，不影响父库其他改动；子仓库提交尚未推送时先警告确认；detached HEAD 时拒绝；
- **切回分支**：仅当子仓库处于分离头指针（detached HEAD，如「对齐父库指针」或全新初始化后）时显示。点击后自动选回原分支——优先按 reflog 最近切出的本地分支，其次唯一本地分支，多分支弹窗选择；本地无分支时从远端分支创建本地跟踪分支。普通 `checkout`，不执行 `reset --hard`；切回后「提交」「推送」恢复可用；
- **对齐父库指针**：把漂移的子仓库工作区切回父库记录的提交（有未提交改动时拒绝执行，防丢数据）；
- **外部软件打开**：「打开」按钮弹出菜单，可选择用哪个软件打开子仓库目录——文件管理器（原行为）/ VS Code / Cursor / Orca / Warp（可选）/ 自定义命令。VS Code、Cursor、Warp 走 macOS `open -a`（不依赖 PATH），未安装的应用自动隐藏；Orca 走 CLI 适配器（已注册项目直接新窗口打开，未注册时先确认再 `orca repo add` 注册并打开）；自定义命令格式 `显示名|可执行文件|参数…`，`{path}` 占位、参数数组直接 spawn 不经 shell。仅剩一种可用方式时不弹菜单直接执行；
- **嵌套子仓库支持**：嵌套路径（如 父仓A/子仓B）自动路由到对应父仓库执行 submodule 命令。

## 与 obsidian-git 插件的配合（可选，互不依赖）

- 本插件监听 obsidian-git 广播的 `obsidian-git:head-change` / `obsidian-git:refs-changed` / `obsidian-git:refreshed` 事件，它 pull / commit 之后面板自动刷新（可在设置关闭）；
- 本插件完成子仓库操作后，若 obsidian-git 在运行会尝试触发其刷新；
- 提示：obsidian-git 自带 `Update submodules`（父库 pull 时连带 `--recurse-submodules`）与 `submoduleRecurseCheckout` 设置，与本插件功能互补，按需开启。

## 安装

**适用条件**：桌面端；当前库本身是 git 仓库且仓库根有 `.gitmodules`。

1. 手动安装：把 `manifest.json`、`main.js`、`styles.css` 三个文件复制到 `<库>/.obsidian/plugins/submodule-manager/`，重启后在「第三方插件」中启用；
2. BRAT（推荐给别人用）：把本仓库推到 GitHub 后，在 BRAT 中添加 `EdgerHao/obsidian-submodule-manager`。

## 可复用性设计

- 不依赖任何绝对路径、外部脚本、Python 或其它插件；
- 仓库根通过 `git rev-parse --show-toplevel` 从当前库路径自动向上探测；
- 子仓库清单直接来自 `git submodule status --recursive`，任何人装到自己的多子仓库 OB 库即可使用；
- 纯本地执行 git 命令，无网络请求、无遥测。

## 设置项

| 设置 | 默认 | 说明 |
|---|---|---|
| git 可执行文件路径 | `git` | 与 obsidian-git 用同一个 git 即可 |
| 初始化时递归嵌套子仓库 | 开 | 嵌套子仓库一并拉取 |
| 恢复时自动还原隐藏前的暂存 | 开 | ob-hide stash 自动 pop |
| obsidian-git 操作后自动刷新 | 开 | 事件联动，未装该插件时无副作用 |
| 外部打开方式（文件管理器 / VS Code / Cursor / Warp / Orca） | 前 4 项开，Warp 关 | 控制「打开」菜单出现哪些项；应用未安装时自动隐藏 |
| orca 可执行文件路径 | 空（自动探测） | 留空按 `/usr/local/bin/orca`、`/opt/homebrew/bin/orca` 顺序探测 |
| 自定义打开命令 | 空 | 每行 `显示名\|可执行文件\|参数…`，`{path}` 占位，参数数组 spawn 不经 shell |

## 开发

单文件纯 JavaScript（无需构建）。源码即 `main.js`，改完复制三个文件到库内插件目录并重载即可。
