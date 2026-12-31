# dsh-shinki-git-graph

DSH Web GUI 的**侧边栏 Git 图谱插件**：在右侧栏 / 下方面板提供分支树、Git Extensions 风格曲线提交图、
提交详情、工作区与分支写操作、merge 处理，以及分支和标签的远程同步。

host 半边挂在 `/shinki-git` 前缀下，浏览器半边经 `dsh-shinki-sidebar-tools` 的 `shinkiViews` 注册视图；
工作区本身不是 Git 仓库时，自动探测子目录仓库并以折叠列表独立管理。

刻意不做三方合并编辑器、外部 diff 窗口和终端提示式认证：冲突解决交给编辑器 + 暂存区，认证只走网页对话框。

---

## 功能

| 区域 | 能力 |
|---|---|
| 仓库发现 | **DSH 0.4 工作区多目录**：按 environment.resources 的有序目录扫描（主目录在前），`init` 返回 `workspaceDirs` + `workspaceRepos`，列表按目录分组并用「主工作目录 / 子工作目录」徽标区分，跨目录用绝对 root 安全定位（白名单 realpath）。单目录时沿用旧行为：工作区本身是 Git 仓库时按单仓库管理；不是时按广度优先扫描子目录（默认 3 层，跳过隐藏目录与 `node_modules`，最多 3000 个目录 / 200 个仓库），按工作区相对路径折叠展示、分页加载，点开独立管理 |
| 分支范围 | 默认当前分支 + 其上游远程分支；可切换全部本地 / 远程分支，并按分支树勾选过滤 |
| 分支树 | 本地 / 远程分组，当前分支 ✓、上游 ↔；多选时每个分支分配稳定色板色，树行带同色圆点 |
| 提交图 | 泳道式提交图，分叉 / 合并画曲线；refs 徽标、作者、相对时间；分页加载时跨页泳道续接 |
| 提交详情 | 作者 / 提交者 / 父提交 / 正文、文件增删统计、完整 diff；文件行与右键「查看 diff」都内联展开 |
| 工作区操作 | 已暂存 / 未暂存 / 未跟踪三组；暂存、取消暂存、丢弃（未跟踪删除需三次勾选）、一键全部；提交框支持 Ctrl+Enter、Signed-off-by、允许空提交说明 |
| 分支与提交写操作 | 切换分支、基于分支或提交新建、检出提交（detached）；远程分支自动设置上游；脏工作区二次确认，可选自动 reset |
| 重置与合并 | `reset --soft/--mixed/--hard`（hard 二次确认）；按 `MERGE_HEAD` 检测合并状态，横幅展示冲突文件，可继续或中止；冲突不当作命令错误 |
| 标签 | 创建轻量 / 注释 / GPG 签名标签，可创建后立即推送；推送、删除、拉取远程标签；删除需三重勾选确认，可选同时删除远程标签 |
| 远程同步 | 拉取（可选仅 fetch / `--rebase`）、推送（可选 `-u`）、`fetch --all --prune`；推送前展示 ahead / behind，失败给出认证提示 |
| 认证 | 网页对话框输入账号 / 口令，经 `GIT_ASKPASS` 助手走回环 HTTP；密码掩码输入，SSH 保持 BatchMode；显示凭据助手是否已配置 |
| 设置与主题 | 分支范围、页大小（50/100/200/500）、显示标签，经 `pluginSettings` 持久化并以 localStorage 兜底；浅色 / 深色各一套 `--sgg-*` 配色 |

---

## 核心设计

- **工作目录只由 host 解析**：依次取活跃会话、磁盘会话头（`sessionQuery`）、工作区台账
  （`workspaceRegistry`），最后才考虑客户端传来的 `cwd` 提示 —— 且必须 realpath 命中台账里的某个工作区；
  没有台账可校验时直接忽略（fail closed）。`repoPath` 只能是工作区相对路径，绝对路径、`..`、盘符段一律 400。

- **信任边界收在路由层**：仅回环 socket，或 Host 命中 `--trusted-host` 白名单（`lib/trust-fence.js`；
  DSH 0.2.1 从 `ctx.web.trustedHosts` 读取，取不到时退化为仅回环）。只接受 `POST` + JSON，请求体上限 64 KiB；
  其余路径、方法、Content-Type 分别以 404 / 405 / 415 拒绝。

- **git 调用逐条 spawn、不用 shell**：默认 10s 超时、网络操作 120s，stdout / stderr 各 1 MiB 上限。
  分支名、远程名、标签名走白名单，提交 hash 走正则校验；非 ASCII 路径依赖统一注入的
  `LC_ALL=C` 与 `core.quotepath=false`（见「容易踩的坑」）。TAG 创建、`reset --hard`、删除标签等
  危险操作的模式与参数白名单放在 service 层，UI 只负责二次 / 三重确认。

- **认证不经过终端**：网络操作固定 `GIT_TERMINAL_PROMPT=0` + `GIT_ASKPASS` 助手，SSH 用
  `BatchMode=yes`。助手把 git 的提示 POST 到插件自己的回环端点，浏览器轮询 `prompt-poll` 后作答；
  提示按**每条提示**登记（一次操作会先问用户名再问密码），且带每操作一次性令牌。助手只把答案写到
  stdout，任何失败都不打印 stdout 并以非 0 退出，让 git 快速失败而不是挂住。

- **布局只有一个真源**：`lib/graph-layout.js` 定义泳道分配、配色和曲线几何，逐字内联到 `lib/client.js`
  的标记区（浏览器半包不能 require 兄弟文件）；`tests/client-inline.test.mjs` 按 LF 归一化校验两份一致。
  `lib/lanes.js` 只做 `assignLanes` / `layoutGraph` 的兼容再导出。

---

## HTTP API（host 半边）

单一 JSON 入口：`POST /shinki-git/api`，请求体 `{ sessionId, method, ...payload }`。响应外壳为
`{ ok: true, value }` 或 `{ ok: false, error: { code, message } }`；`not-a-repo` / `git-missing`
以 HTTP 200 加 `value.error` 返回，会话或工作区问题分别返回 404 `session-not-found` /
`workspace-missing`。

| 方法 | 路径 | 说明 |
|---|---|---|
| `POST` | `/shinki-git/api` | 唯一入口；`Content-Type: application/json`，请求体上限 64 KiB |

`method` 分派如下：

| 方法 | 说明 |
|---|---|
| `init` | 探测仓库；工作区不是仓库时附带 `subrepos`（相对路径、分支、HEAD、子目录） |
| `branches` / `graph` / `commit` | 分支与上游映射；提交拓扑（`revs` 白名单、`skip`/`limit`）；单提交元信息、numstat 与 diff |
| `status` / `diff` / `absPath` | 工作区状态；文件 diff；仓库相对路径转绝对路径（只读，供内置文件管理器打开） |
| `stage` / `unstage` / `discard` / `wcommit` | 暂存、取消暂存、丢弃；提交（可选 `allowEmptyMessage`） |
| `checkout` / `createBranch` / `checkoutCommit` / `reset` | 分支与提交写操作；`reset` 支持 soft / mixed / hard |
| `mergeState` / `merge` / `mergeContinue` / `mergeAbort` | 合并状态、发起合并、继续提交、中止 |
| `remotes` / `tags` / `tagCreate` / `tagDelete` | 远程清单、标签清单、创建标签、删除本地标签 |
| `push` / `pull` / `fetchAll` | 分支或标签推送、拉取（可仅 fetch / `--rebase`）、全量 fetch |
| `tagsFetch` / `tagsRemote` / `tagDeleteRemote` | 拉取远程标签、列出远程标签、删除远程标签 |
| `credentialInfo` | 查询 `credential.helper` 是否已配置，供对话框提示 |
| `askpass-wait` / `prompt-poll` / `prompt-answer` | askpass 桥：助手投递提示、浏览器轮询与作答 |

---

## 目录结构

```text
dsh-shinki-git-graph/
├── package.json          # dsh.bundle.patch + dsh.client(platform: web)
├── cordis.patch.yml      # 把插件行插进 profile roster
├── lib/
│   ├── index.js          # host 半边：挂载 /shinki-git 前缀路由
│   ├── routes.js         # JSON 分派 + 信任栅栏 + askpass 凭据桥
│   ├── git-service.js    # 仓库探测 / 图谱 / 状态 / 写操作 / merge / TAG / 同步
│   ├── git-runner.js     # git 子进程（超时、输出上限、locale / quotepath）
│   ├── trust-fence.js    # 回环 / 受信 Host 栅栏
│   ├── graph-layout.js   # 曲线泳道布局唯一真源（内联进 client.js）
│   ├── lanes.js          # assignLanes / layoutGraph 兼容再导出
│   ├── askpass.sh        # GIT_ASKPASS 启动器（POSIX）
│   ├── askpass.cmd       # GIT_ASKPASS 启动器（Windows）
│   ├── askpass-main.mjs  # askpass 助手：POST 回环端点并等待浏览器回答
│   └── client.js         # 浏览器半边：侧边栏视图
└── tests/                # node --test（18 个测试文件，212 项）
```

---

## 安装与生效

前置：宿主已安装 **`dsh-shinki-sidebar-tools`**（提供 `shinkiViews`，本插件经它注册视图；缺失时只记一行
「等待超时、已跳过」日志，不阻塞插件激活）；`git` 在 `PATH` 上。

```sh
# 本地源码（link: 改完刷新页面；host 改动需重启）
dsh plugin --profile web add link:E:/path/to/dsh-shinki-git-graph

# 从主库 GitHub 安装
dsh plugin --profile web add github:huanxuantian/dsh-shinki-git-graph

# 备用库（自建 Git，GitHub 访问不畅时）
dsh plugin --profile web add git+https://shinkigit.cpolar.cn/huanxuantian/dsh-shinki-git-graph.git
```

主库：[github.com/huanxuantian/dsh-shinki-git-graph](https://github.com/huanxuantian/dsh-shinki-git-graph)；
备用库：[shinkigit.cpolar.cn/huanxuantian/dsh-shinki-git-graph](https://shinkigit.cpolar.cn/huanxuantian/dsh-shinki-git-graph)。
两处内容一致，以主库为准。

安装后重启 `dsh web`，右侧栏 / 下方面板出现「Git 图谱」视图；验证页面出现 `dsh-shinki-git-graph` 的 boot 行。

> `file:` 与 `link:` 的区别：`file:` 是安装时的**快照**，改源码后要重跑 `plugin add`；`link:` 直接服务
> 源码。无论哪种方式，host 半边（`lib/*.js`）改动都必须重启 `dsh web`，仅客户端改动刷新页面即可。

### 官方 DSH 桌面端的 profile 名（实测）

官方客户端启动的是固定 profile 名 `desktop`（`@deepseek-ai/dsh-desktop-host/lib/index.js` 的 `main()` 中
`runProfile({ profile: "desktop", args: ["--no-open", "--port", "19387"] })`），目录为
`%USERPROFILE%\.dsh\profiles\desktop`：

```powershell
& 'E:\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd' plugin --profile desktop add `
  file:E:\path\to\dsh-shinki-git-graph
```

**不要用 agent shell 里的 `DSH_HOME` / `DSH_PROFILE_DIR` 判断目标 profile**：机器上若还留着旧的可移植
（EAC）实例，它指向另外的 profile（如 `web-desktop`），装到那里官方客户端完全看不到。

- **生效是热挂载**：`dsh plugin add` 完成后通常立即挂进运行中的会话，**不一定要重启**；没生效时再重启客户端。
- **验证**：`dsh plugin --profile desktop list --depth 0` 应列出本插件；设置 → 插件页（`pluginInventory`）
  应能搜到 `dsh-shinki-git-graph`。
- **卸载**：`dsh plugin --profile desktop remove dsh-shinki-git-graph`。

---

## 环境要求

- **Node 20+**（宿主进程；`package.json` 的 `engines`）。
- **`git` 在 `PATH` 上**：插件以 `spawn('git', ...)` 逐条调用，不走 shell，也没有自定义 git 路径变量。
- **Git 2.28+ 建议**：测试夹具使用 `git init -b`；更旧的 git 会让部分单测失败，功能本身仍可用
  （`GIT_CONFIG_*` 注入需要 2.31，旧版会优雅退化为各调用点已有的 `-c` 参数）。
- **签名标签**（`-s`）需本机已配置 GPG 密钥；没有密钥时 git 直接报错，不会卡住。
- **仅 web profile**（`dsh.client.platform` 为 `web`）；Windows / macOS / Linux 均有对应的 askpass 启动器。

---

## 开发

```sh
npm test                                  # = node --test，自动发现 tests/*.test.mjs（212 项）
node --test tests/graph-layout.test.mjs   # 泳道配色 / 曲线图元 / 压缩滑移 / 跨页续接
node --test tests/client-inline.test.mjs  # client.js 内联区与 lib/graph-layout.js 一致性
node --test tests/git-service.test.mjs    # 真实 git，临时仓库
node tests/graph-preview.mjs --png        # 深浅两套预览图，输出到 /tmp
```

测试用例零第三方依赖，涉及 git 的用例在临时仓库里跑真实 git；`graph-preview.mjs` 的 PNG 需要
`rsvg-convert`，缺失时只写 SVG 并提示可忽略。

### 容易踩的坑

- **布局真源与内联副本**：改 `lib/graph-layout.js` 后必须手工同步 `lib/client.js` 里
  `//#region INLINE:lib/graph-layout.js` 与 `//#endregion` 之间的内容（每行 +4 空格、去掉 `export `）。
  两份漂移时单测会失败；比较前统一按 LF 归一化，避免 Windows 检出的 CRLF 误报。

- **非 ASCII 路径与 locale**：所有 git 子进程统一注入 `LC_ALL=C` + `core.quotepath=false`。前者让错误
  文案匹配稳定，后者避免中文文件名被八进制转义。git 不会按 locale 转码 argv，别照搬 svn 的 UTF-8
  覆盖，否则会把正确行为改坏。

- **认证不能回落到终端**：网络操作必须带 `GIT_TERMINAL_PROMPT=0` 和 `GIT_ASKPASS`。助手拿不到 git 的
  stdin，答案只能经回环 HTTP 送回；stdout 只放凭据。丢掉这层会在 Linux 上把宿主控制台卡死。

- **带注释 / 签名的 TAG 必须有消息**，否则 git 会打开编辑器并阻塞；轻量标签显式 `--no-sign`，
  避免用户配置了 `tag.gpgSign=true` 时被意外签名。删除远程标签前先用 `ls-remote` 确认存在
  （`push --delete` 删除不存在的 ref 也返回 0）。

### 版本号

当前 **v0.12.0**（`package.json`）；`main` 与 `dsh0.4.0` 已对齐到同一提交，旧的 `dsh0.2.0` / `dsh0.2.1` 分支保留。DSH 0.4 的工作区多目录扫描与主/子工作目录标记在当前 main / dsh0.4.0 中提供。

`lib/client.js` 的 `PLUGIN_VERSION` 是 `package.json` 的**硬编码副本**（浏览器半边读不到包元数据），
侧边栏角标显示的正是它。当前两处都是 `0.12.0`，改版本时两处都要改。

没有构建步骤；`files` 只发布 `lib/`、`cordis.patch.yml` 与 `README.md`。发版时同步两处版本号、跑全量单测，
再打 tag。

---

## 许可

Apache-2.0。见 [LICENSE](LICENSE)。

---

## 相关路线图（依赖提示）

视图注册依赖 **`dsh-shinki-sidebar-tools`** 的 `shinkiViews` 服务：运行时经 `ctx.get('shinkiViews')` 探测，
最长等 100s（400 × 250ms）；缺失时跳过注册并记一行日志，插件不阻塞。better-sidebar 老模式兜底已于
2026-10-09 移除。暂无其它计划。
