# Submodule Manager（子仓库管理）

![version](https://img.shields.io/github/v/release/EdgerHao/obsidian-submodule-manager) ![platform](https://img.shields.io/badge/platform-Obsidian%20Desktop-8a5cf5) ![license](https://img.shields.io/badge/license-MIT-2ea44f)

> 在 Obsidian 侧边栏里管理 git 子仓库：**状态一眼看清、常用操作点按钮、危险操作有安全检查**。
> 为「一个知识库、多个成果仓」的写作者设计——硕博论文分章、多项目并行、AI 辅助写作，都适用。

![面板示意图](docs/panel-mockup.svg)

---

## 为什么做这个插件

### 先说痛点：一个仓库装下整个学术生涯，撑不住

我的知识库是一个 git 仓库：博士论文十几万字、几百张图件，加上文献笔记、卡片、任务和几个横向项目。写了一年，它变成了这样：

| 症状 | 具体表现 |
| --- | --- |
| 仓库越来越胖 | 图件是二进制，改一次存一版，历史几千条，clone 要等半天 |
| Obsidian 越用越卡 | 几千个文件全量索引，搜索、双链解析都变慢 |
| 版本管理一锅粥 | 想**只回滚第五章**、想**给某一章单独发一版**发给导师——做不到，或者得手动扣文件 |
| 提交历史没法看 | 论文改动、日记、购物清单混在同一条 git log 里 |

解法其实很经典：**把「独立成果」拆成子仓库（git submodule）**。论文按章拆、项目按项拆，父仓库只留笔记和指针：

![架构对比](docs/architecture.svg)

### 但 git submodule 的原生体验，足够把人劝退

拆完之后，问题从「仓库太胖」变成了「submodule 太难用」：

1. **状态要靠背口诀**。`git submodule status` 里 `-` 是没初始化、`+` 是指针漂移、空格是正常、`U` 是冲突——半个月不看，面对一排符号想不起哪个是哪个。
2. **命令又长又容易错**。`git submodule update --init --recursive -- 4-成果/博士论文/第五章-……`，路径忘了补全就是一屏报错。
3. **「两步流」总会漏一步**。子仓库里 commit + push 之后，还得回到父仓库把指针也提交了才算完。漏了第二步，`+` 号就挂在那儿，别人克隆父仓库拿到的还是旧版。
4. **detached HEAD 陷阱**。执行过一次「对齐」之后，子仓库进入分离头指针状态，接着 commit 直接报错——不查资料根本不知道发生了什么，而且这时候连补救按钮都找不到。
5. **磁盘和索引收不回来**。不动的章节想「收起来」，`deinit` 只摘工作区，`.git/modules` 里几十 MB 的 git 数据纹丝不动；手动 `rm -rf` 又怕删错丢数据。
6. **obsidian-git 只管父仓库**。它能把主库 push 得妥妥帖帖，底下的九个子仓库一概不理。

我也试过写 shell 脚本弹窗搞「摘除 / 恢复」——半个月后，连自己都说不清哪个章在什么状态。

所以干脆写了这个插件：**把子仓库的生命周期做成侧边栏卡片。能看见的，才管得住。**

---

## 它能做什么

每个子仓库一张卡片：**状态徽章** + **分支与指针对比** + **与当前状态匹配的按钮**。按钮不是固定一排，而是跟着状态走——漂移时才出现「更新父库指针」，detached 时才出现「切回分支」，隐藏后变成「取消隐藏」。

- **看得清**：状态徽章（已挂载 / 指针漂移 / 已隐藏 / 未初始化 / 未提交 N 条）；顶部汇总行可点击筛选，子仓库多时一键定位；指针对比（`本地 abc1234 ≠ 父库 e456789`）；点名称直接打开远端仓库网页
- **管得住**：初始化并拉取（支持递归嵌套）、拉取更新（`--ff-only`）、提交（备注必填弹窗）、推送（无 upstream 自动建跟踪）、更新父库指针（前进）、对齐父库指针（回退）、切回分支（detached 态恢复）
- **收得起**：隐藏 = 自动 stash 未提交改动 + `deinit`，释放磁盘、停止索引，git 数据留本地；取消隐藏**离线秒级恢复**；深度移除 = 彻底删除 `.git/modules` 数据，三重安全检查后才放行
- **联得上**：obsidian-git 事件联动自动刷新；「打开」可选 VS Code / Cursor / Orca / Warp / 自定义命令直达外部工具；嵌套子仓库自动路由

### 一个子仓库的生命周期（状态机）

```mermaid
stateDiagram-v2
    state "未初始化（需联网）" as off
    state "已挂载" as ok
    state "已隐藏（本地可恢复）" as hidden
    state "指针漂移" as drift
    state "detached HEAD" as detached

    off --> ok: 初始化并拉取
    ok --> ok: 拉取更新 / 提交 / 推送
    ok --> drift: 子仓库新提交、父库指针未回写
    drift --> ok: 更新父库指针（前进）
    drift --> detached: 对齐父库指针（回退）
    detached --> ok: 切回分支
    ok --> hidden: 隐藏（自动 stash + deinit）
    hidden --> ok: 取消隐藏（离线秒回）
    hidden --> off: 深度移除（三重安全检查）
```

### 日常写作闭环：子仓库三步，父仓库自动

```mermaid
flowchart LR
    A["改章节内容"] --> B["「提交」<br>备注必填"]
    B --> C["「推送」<br>自动建跟踪"]
    C --> D["「更新父库指针」<br>回写父库 gitlink"]
    D --> E["obsidian-git<br>自动同步父仓库"]
    E --> F["面板干净 ✓"]
    C -. 忘了回写指针 .-> G["「指针漂移」徽章"]
    G --> D
```

「更新父库指针」之所以是独立按钮而不是自动做：父仓库的 commit 可能还混着别人的改动、别的章节指针，什么时候提交、提交说明写什么，应该由你决定（也可以留空只暂存，回头自己提交）。

---

## 适合谁用

| 场景 | 为什么适合 |
| --- | --- |
| 硕博论文分章管理 | 每章一仓、独立发版回滚，导师要哪章发哪章；不写的章「隐藏」收起 |
| 一个库多个长期项目 | 横向课题、报告各自成仓；结项即隐藏，要翻旧账离线秒回 |
| 大图件 / PDF 成果库 | 二进制不再是父仓库历史的负担 |
| AI 辅助写作 | agent 在单个成果仓里干活（issue → PR），人在面板上点按钮收尾，每步可见可拦 |
| 多机同步 | 私有 Gitea/GitHub 上按需挂载，换电脑不用全量拉所有成果 |

**不适合**：几十个笔记的小库（obsidian-git 足够）；需要所有内容在同一提交历史里原子回滚的库；纯手机端（本插件仅桌面端）。

---

## 推荐姿势：在 IOTO 工作流里用

作者的知识库按 **IOTO 四层**组织（输入 → 处理 → 输出 → 成果），这个插件就是为它设计的，实测这套组合很顺：

```mermaid
flowchart TB
    subgraph VAULT["知识库（父仓库）"]
        IN["1-输入<br>文献笔记 / 资料"] --> PROC["2-输出<br>卡片 / 思考 / 日记"] --> TASK["3-任务<br>项目清单"] --> OUT["4-成果<br>论文章节 / 项目报告"]
    end
    OUT -. "每个成果一个子仓库" .-> REPOS["第一章仓 · 第二章仓 · … · 项目A仓"]
    SM["Submodule Manager 面板"] -. "成果仓的仪表盘<br>挂载 / 提交 / 推送 / 回写指针 / 隐藏" .-> REPOS
```

为什么在 IOTO 下特别好使：

1. **分层天然对应仓库边界**。输入层、输出层是「连续生长」的内容——文献笔记、卡片、日记，需要全库全文检索和双链，留在父仓库；成果层是「有终点的交付物」——一章论文、一份报告，每个成果一仓。粒度天然清晰，拆仓不纠结。
2. **成果仓 = 可版本化交付**。每章独立历史，导出稿挂 Gitea/GitHub Release，「发给导师的 v0.3」有据可查，回滚到任意一版只是 checkout 一下。
3. **任务项目同样适用**。跑几个月的横向项目单独一仓，结项后「隐藏」收起，磁盘和索引立刻清爽；审计或返修时「取消隐藏」，离线秒回。
4. **AI 协作友好**。agent 的改动范围天然限制在单个成果仓里，改完之后人用「提交 → 推送 → 更新父库指针」三连收尾——每一步都看得见、有拦截，不会一把梭把整个库搅乱。
5. **面板 = 成果层仪表盘**。周复盘时扫一眼：哪些章动过没回写指针（漂移）、哪些章处于 detached、哪些已经收起，全部一目了然。

当然，不用 IOTO 也完全没问题——任何「父仓库 + 成果子仓库」结构都适用，插件只认 `.gitmodules`，不关心你的目录怎么分层。

---

## 安全设计

所有可能丢数据的操作都有前置拦截，理由写在对应按钮的 tooltip 里：

| 操作 | 安全检查 |
| --- | --- |
| 提交 | detached HEAD 拒绝（游离提交推不出去）；没有可提交改动时拒绝空提交；备注必填 |
| 推送 | detached / 无远端友好拦截；被拒时透出 git 原始报错 |
| 更新父库指针 | 子仓库提交尚未推送时先弹确认（父库会指向远端不存在的提交）；detached 拒绝；只 `git add -- <该路径>`，不碰父仓库其他改动 |
| 对齐父库指针 | 有未提交改动时拒绝（防丢失）；对齐后本地提交仍保留在分支上 |
| 隐藏 | 未提交改动先自动 stash（标记 `ob-hide`），恢复时自动 pop |
| 深度移除 | 三重检查：无 stash 暂存、无未提交改动、当前 HEAD 已在远端分支上；父仓库记录保留，随时可重新初始化 |
| 切回分支 | 普通 `checkout`，不执行 `reset --hard`；优先回到 reflog 里最近切出的分支 |

---

## 安装

**适用条件**：Obsidian 桌面端；当前库本身是 git 仓库，且仓库根有 `.gitmodules`（至少挂了一个子仓库）。

1. **手动安装**：把 `main.js`、`manifest.json`、`styles.css` 三个文件复制到 `<库>/.obsidian/plugins/submodule-manager/`，重启后在「第三方插件」中启用；
2. **BRAT**（推荐）：安装 [BRAT](https://github.com/TfTHacker/obsidian42-brat) 后添加 `EdgerHao/obsidian-submodule-manager`，之后可随更新一键升级。

---

## 设置项

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| git 可执行文件路径 | `git` | 与 obsidian-git 用同一个 git 即可 |
| 初始化时递归嵌套子仓库 | 开 | 嵌套子仓库一并拉取 |
| 恢复时自动还原隐藏前的暂存 | 开 | `ob-hide` stash 自动 pop |
| obsidian-git 操作后自动刷新 | 开 | 事件联动，未装该插件时无副作用 |
| 外部打开方式 | 前 4 项开，Warp 关 | 「打开」菜单出现哪些项：文件管理器 / VS Code / Cursor / Warp / Orca；未安装的应用自动隐藏 |
| orca 可执行文件路径 | 空（自动探测） | 留空按 `/usr/local/bin/orca`、`/opt/homebrew/bin/orca` 顺序探测 |
| 自定义打开命令 | 空 | 每行 `显示名\|可执行文件\|参数…`，`{path}` 占位；参数数组直接 spawn 不经 shell，中文 / 空格路径安全 |

### 与 obsidian-git 插件的配合（可选，互不依赖）

- 监听其广播的 `obsidian-git:head-change` / `refs-changed` / `refreshed` 事件，它 pull / commit 之后面板自动刷新（可关闭）；
- 本插件完成子仓库操作后，若 obsidian-git 在运行会尝试触发其刷新——**父仓库的提交推送交给它，子仓库交给本插件，正好互补**。

---

## 开发

单文件纯 JavaScript（无需构建），源码即 `main.js`。改完复制三个文件到库内插件目录并重载即可。

- 仓库根通过 `git rev-parse --show-toplevel` 从当前库路径自动向上探测；子仓库清单直接来自 `git submodule status --recursive`，任何人装到自己的多子仓库库都能用；
- 纯本地执行 git / 外部命令，无网络请求、无遥测；
- `main.js` 末尾导出 `__internals`（解析器等纯函数），方便在 Obsidian 之外挂桩模块跑单元测试。

## 版本历史

| 版本 | 内容 |
| --- | --- |
| [v1.5.0](https://github.com/EdgerHao/obsidian-submodule-manager/releases/tag/v1.5.0) | 「打开」支持外部软件：VS Code / Cursor / Orca（CLI 适配）/ Warp / 自定义命令 |
| [v1.4.0](https://github.com/EdgerHao/obsidian-submodule-manager/releases/tag/v1.4.0) | 汇总行点击筛选；子仓库名称点击打开远端网页 |
| [v1.3.0](https://github.com/EdgerHao/obsidian-submodule-manager/releases/tag/v1.3.0) | detached HEAD 态「切回分支」恢复按钮 |
| [v1.2.0](https://github.com/EdgerHao/obsidian-submodule-manager/releases/tag/v1.2.0) | 「更新父库指针」（前进方向回写父库 gitlink） |
| [v1.1.0](https://github.com/EdgerHao/obsidian-submodule-manager/releases/tag/v1.1.0) | 子仓库「提交」「推送」按钮 |
| [v1.0.2](https://github.com/EdgerHao/obsidian-submodule-manager/releases/tag/v1.0.2) | 首版：状态总览、初始化 / 拉取 / 隐藏 / 深度移除、嵌套子仓库、obsidian-git 联动 |

## License

[MIT](LICENSE)
