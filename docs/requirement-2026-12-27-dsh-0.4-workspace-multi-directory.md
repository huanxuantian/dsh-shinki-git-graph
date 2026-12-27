# 需求计划：DSH 0.4 工作区多目录（多子工作目录）兼容 — git-graph

- 状态：**已实现（2026-12-27）**，待真实多目录工作区复测
- 日期：2026-12-27
- 适用：`dsh-shinki-git-graph` 0.11.6，DSH **0.4.0-rc.1**（0.4 起的工作区模型）
- 同主题：`../dsh-shinki-svn-graph/docs/requirement-2026-12-27-dsh-0.4-workspace-multi-directory.md`

## 1. 背景（为什么做）

DSH 0.4 起，**一个 Workspace 改为拥有一个「环境」，环境按顺序列出多个目录**（可以理解为「主工作目录 + 多个子工作目录 / 附加文件夹」）。

- storage `workspace` 升到 **v3**：记录只存 `title`、`defaultEnvironmentId`、`sessionIds`；
- `Workspace.path`、`Workspace.status()` **已移除**；原 path 移入 `environments` 表；
- 环境的 `resources` 是**有序**的 `{ kind: 'dir', path }[]`，**第一项是主目录**；
- 新会话在 `defaultEnvironmentId` 所指环境的**主目录**启动，`sessionIds` 不再按目录归属；
- 同一个目录可以有多个 Workspace（因此不能用目录反查唯一工作区，要用 session → workspace）。

官方依据（DSH 0.4 升级指南，master 分支）：

- `docs/upgrade-guide/v0.4.0-alpha.1/workspace-environment/guide.md`
- `docs/upgrade-guide/v0.4.0-alpha.1/workspace-client-environments/guide.md`
- `docs/upgrade-guide/v0.4.0-alpha.1/workspace-identity-by-id/guide.md`

本仓库当前**仍能加载**（0.4.0-rc.1 下 active），但有一处已知遗留风险：**会话 cwd 解析的最后回退仍读 `workspace.path`**，该属性在 0.4 已不存在 → 回退到 workspaces 台账时会失效。

## 2. 0.4 权威 API 速查（已核对安装的 0.4.0-rc.1 运行时的 `cordis_inspect` 类型）

```ts
interface Workspace {
  readonly id: WorkspaceId
  readonly defaultEnvironmentId: EnvironmentId
  readonly title: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly sessionIds: readonly SessionId[]
  getSessionHeaders(): readonly SessionHeader[]
  // 无 path、无 status()
}

interface Environment {
  readonly id: EnvironmentId
  readonly resources: readonly [{ kind: 'dir'; path: string }, ...]  // 有序；第一个 = 主目录
  // createdAt/updatedAt...
}

interface EnvironmentStore { // ctx.workspaceRegistry.environments
  get(id): Environment | undefined
  require(id): Environment
  mainDirectory(id): string
  setResources(id, resources): Promise<Environment>
  unavailable(resources): Promise<EnvironmentResource[]>
}
```

- 通过 session 找 workspace：`ctx.workspaceRegistry.resolveBySession(sessionId)` → `Workspace`；
  再 `workspace.defaultEnvironmentId` → `ctx.workspaceRegistry.environments.get/require(id)` → `resources`。
- 主目录：`ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)`。
- `workspaceRegistry.resolveByPath(path)` / `create(path)` 只返回「主目录命中」的**第一个** workspace，当前模型下可能多个；**不要**再用它做唯一会话归属判断。
- 客户端（Web）的 `workspace/follow` baseline / `WorkspaceView` 也已带 `defaultEnvironmentId` + `environments`；插件 host 半边可直接用 `ctx.workspaceRegistry`，无需依赖客户端传。
- `workspace.path` 没有兼容别名，读它会得到 `undefined`。

## 3. 本仓库现状（0.11.6）与缺口

### 3.1 cwd 解析

`lib/git-service.js` 的 `resolveSessionCwd(ctx, sessionId, clientCwd)`（约 303 行起）顺序为：

1. `ctx.sessions.get(sessionId).header.cwd`（live session）
2. `ctx.get('sessionQuery').listSessions()` 里的 `header.cwd`（持久化）
3. `ctx.get('workspaceRegistry').list()` 里 `workspace.sessionIds` 命中后取 **`workspace.path`** ← **0.4 已失效**
4. 客户端 `cwd` 提示（仅当它是台账里某个 workspace 路径时接受）← 同样依赖 `workspace.path`

→ 0.4 上 1/2 正常时功能照旧；只有「无 live session + 无持久化 cwd 命中」时才落到 3，这里会得到 `undefined`。
这条回退需要换成 `workspaceRegistry.resolveBySession(sessionId)` + `environments`（见 §4）。

`workspace` 的列表/当前路径还隐含「一个 workspace 一个目录」的假设，需要整体改为**目录集合**。

### 3.2 仓库发现（已有「子目录多仓库」模式，需扩展）

`lib/git-service.js`：

- 常量 `DEFAULT_SCAN_DEPTH = 3`、`MAX_SCAN_DIRS = 3000`；
- `findRepoDirs(cwd, depth, maxDirs)`（约 422 行）按 BFS 找 `.git` 候选；
- `scanSubRepos(cwd, options)`（约 467 行）返回 `{ path(相对), root, branch, head, subdir }[]`；
- `lib/routes.js` 的 `init`（约 257 行）：先 `service.init(cwd)`；**仅当 `!result.isRepo` 时**才 `result.subrepos = await service.scanSubRepos(cwd)`；
- 所有操作用客户端 `repoPath`（相对 cwd，`subRepoDir()` 校验越界）定位子仓库 → 目标目录＝`path.resolve(cwd, repoPath)`，工作区根只能一个 `cwd`。
- `lib/client.js`：`activeRepo`（`repoPath` 字符串）、`subrepos` 列表、`sgg-repolist` 折叠列表、点击进入单个仓库的图/分支/状态面板；i18n 的 `subrepos/subreposHint` 等。

**缺口**：0.4 的「多个目录资源」目前完全没接；且**主目录本身是 Git 仓库时就不会去扫子目录**（这是旧行为，新模型下会漏掉其它子工作目录的仓库）；`repoPath` 只相对单一 cwd，多目录时会有歧义（两个目录下都有 `src` 之类）。

### 3.3 相关测试（改需求时同步扩展）

`tests/session-cwd.test.mjs`（cwd 解析）、`tests/git-service.test.mjs`（scanSubRepos/服务）、`tests/routes.test.mjs`、`tests/client-interaction.test.mjs`、`tests/client-load.test.mjs`、`tests/i18n.test.mjs`、`tests/validate-subrepos.mjs`。
全部 `node --test`。

## 4. 需求（功能）

**FR-1 工作区目录集合解析（host 权威）**

- 用 `workspaceRegistry.resolveBySession(sessionId)` 找会话所属 Workspace，读 `workspace.defaultEnvironmentId` 对应 `Environment.resources`（有序的目录列表），第一项为主工作目录；后续为附加/子工作目录。
- 旧回退 `workspace.path` 全部移除；不要再依赖「路径 ↔ workspace」唯一反查（多 workspace 可共享目录）。
- 保留 live session / `sessionQuery` 的 cwd 作为「会话当前目录」提示（只读 header.cwd），但**工作区目录集合必须来自 environment.resources**。
- 客户端传的 cwd 只能作为辅助提示，且必须 realpath 命中该 workspace 的某个 resource 目录；不得把任意绝对路径当仓库目标。

**FR-2 扫描多个目录里的 Git 仓库**

- 对 workspace environment 的**每个**目录资源做仓库发现（复用现有 BFS：默认 3 层、跳过隐藏目录/node_modules、总目录预算 3000、仓库上限 200）。
- 每个目录的发现结果要能区分「该目录本身是仓库」与「其子目录里发现的仓库」；**主目录是仓库时，也不能跳过其它资源目录与其它子目录里的仓库**（新需求）。
- 跨资源目录的嵌套/重复/软链接要按 realpath 去重；先命中主目录的优先，保留资源顺序作为排序依据。
- 找不到任何仓库依旧走旧的 `not-repo` 空态；扫描预算按全局总量控制（避免每目录各 3000 爆量）。

**FR-3 层级 + 标记 UI**

- 把单一平铺 `subrepos` 列表升级为工作区树/分组视图：
  - 顶层按环境目录 resources 分组；主工作目录组带「主工作目录 / primary」徽标或符号，后续目录标「附加目录 / 子工作目录」；
  - 组内仓库按相对路径显示，保留分支、head 等现有信息；
  - 同一仓库可点入现有图/分支/status/commit 等全部操作（无需改这些操作的行为）；
  - 主工作路径仓库与子目录仓库要有明确视觉区别（readme 里「类似之前子目录多仓库」的折叠列表 + 层级标记）。
- 原有「工作区本身不是 git 仓库 → 子目录仓库列表」的行为要保留并融入新树；返回入口/面包屑不能丢。
- i18n（zh/en）占位文案补齐；不出现只有英文的标记。

**FR-4 目标寻址（repo 选择）**

- 现 `repoPath`（相对唯一 cwd）改为**工作区内的稳定目标**，避免多目录重名冲突。建议结构：
  - host 侧维护已知目标集合（`repoKey` 或 `{ resourceIndex|resourceId, relPath }`），客户端只回传 key；
  - host 对 key 做白名单/包含校验（realpath 在对应资源目录内，或等于其 root），拒绝绝对路径、`..`、跨资源逃逸；
  - 保留旧 `repoPath` 对「只有主目录、无歧义」的兼容（可选），但新 UI 用新寻址。
- 返回结构建议（草案，实施时可调整）：
  `init → { workspace: { id, defaultEnvironmentId, resources:[{index,path,isPrimary}] }, roots:[…], repos:[{key, resourceId, relPath, root, isRepo, branch, head, isPrimary,…}], subrepos?: 兼容旧字段 }`

**FR-5 缓存/刷新**

- `cwdCache` 现按 sessionId 缓存「cwd」；0.4 下需缓存「workspace 目录集合/签名」（或改为每次 init 走 registry 实时读，量很小）。
- 用户经官方 Edit workspace 增加/删除/改目录后，刷新视图即能反映；旧缓存不得把新目录当不存在。
- 会话切换、workspace 切换后列表要刷新（沿用现有重挂载/可见性刷新机制）。

**FR-6 安全 / 性能**

- 不得把客户端给的任意路径直接交给 git；仍是 host 解析 + 允许集合。
- 统一扫描预算（目录数 / 仓库数 / 并发 8），不做无上限递归；跳过 `.` 开头目录、node_modules 等既有规则照旧。
- 调用 git 的 cwd 必须是已确认的资源目录内路径（或经 realpath 校验后的子仓库 root）。

**FR-7 兼容性/门禁**

- 移除 `workspace.path` 引用；新增静态/单元门禁防止回归（例如 grep lib 不得再有 `workspace\.path`、旧 path 反查用例覆盖）。
- 0.4.0-rc.1 上实测：多目录 workspace 的 `init`、进入主/附加目录仓库、status、log/graph、切换、返回列表、刷新都正常。
- 至少保留现有全部测试并补：**主目录是 git 仓库 + 附加目录另有仓库**、**主目录非仓库 + 两个附加目录各含仓库**、重复/嵌套/符号链接去重、越界 key 被拒、缓存失效。
- 若 0.3.x 还需要支持：只在 `workspace.path` API 存在时走旧路径（特性检测，不写死版本号），0.4 必走环境 resources。

## 5. 非目标

- 不改 git 提交/合并/变基/分支/远程同步的行为与协议（除目标寻址参数外）。
- 不处理子模块（`.gitmodules`）或 worktree 的专门展示（除非后续单独立项）。
- 不做跨主机/远程仓库浏览；不改变现有 HTTP 认证与 trusted-host 围栏。
- 本次不实现代码：仅建立需求计划与调研记录，后续按本计划开发。

## 6. 实施建议（分步）

1. **Resolver**：抽 `resolveWorkspaceScope(ctx, sessionId, clientCwd)`，返回 `{workspaceId, environmentId, resources(有序), primaryDir, source}`；替换 `workspace.path` 回退；补单测（fake `workspaceRegistry` 多 resources / `resolveBySession`）。
2. **Discovery**：`scanWorkspaceRepos` 对每个 resource 做 git 发现；合并去重、全局预算；返回带 `resourceId/index` 和 primary 标记的结构；保留旧 `subrepos` 字段/行为给单目录场景。
3. **Route/UI**：`init` 响应的新结构 + 目标 key 校验；client 分组树、标记、进入/返回；更新 i18n。
4. **刷新/缓存**：替换 cwd 缓存键/签名，加 workspace 目录变化后刷新。
5. **门禁/回归**：加 `workspace.path` 禁用断言、多目录路由/扫描测试；0.4 实机验证；更新 README/路线图链接。
6. **发布**：版本号 +1，`node --test` 全绿，重装 profile 验证，再按惯例更新 manifest。

## 7. 验收清单

- [ ] 0.4.0-rc.1 下，一个 Workspace 的 environment 有 ≥2 个目录资源时，git-graph 能看到**所有**资源中的 Git 仓库；
- [ ] 主目录仓库有「主工作目录」标记，附加目录/子目录仓库有不同标记，并按目录层级分组展示；
- [ ] 主目录本身是 Git 仓库时，附加目录/子目录的仓库仍被发现（不被旧逻辑短路）；
- [ ] 进入每个仓库后，分支图/分支/状态/提交/合并等既有操作正常，返回列表路径正确；
- [ ] 目录资源重复、嵌套、含 symlink 时不重复列同一仓库，且没有越界读；
- [ ] 无 workspace.path 引用；旧回退场景（无 live session、无持久 cwd）能用 environments 命中；
- [ ] 目录资源变化（Edit workspace 增删文件夹）后，刷新可见新结果；
- [ ] 现有测试 + 新测试全绿；zh/en 文案完整；
- [ ] 清单校验/安装复核通过（若版本 bump）。

## 8. 风险 / 待确认

- 「主工作路径仓库」的边界：主目录是一般子目录（仓库在其祖先）时沿用现有 `isRepo`/`subdir` 语义，需要明确主目录标记落在哪个仓库上。
- 多个 resources 互相嵌套或重复时，哪一份算「主」：建议按 resources 顺序、先命中的为主，realpath 去重。
- 目录资源顺序与 UI 排序：按 `Environment.resources` 顺序而非字母序；用户改序后应跟随。
- 扫描成本：多目录 × BFS（深 3 / 3000 目录）可能放大；需要全局预算并在 0.4 实机量测（大工作区）。
- 未来 0.4.x 的 Workspace API 是否再变：本计划锁定 0.4.0-rc.1 实测类型；升级时重跑检查。

## 9. 参考

- DSH 0.4.0-rc.1 运行时类型（`cordis_inspect` host Service: `workspaceRegistry` / `Workspace` / `Environment` / `EnvironmentStore`）
- DSH 0.4 升级指南（master）：`docs/upgrade-guide/v0.4.0-alpha.1/workspace-environment/guide.md`、`workspace-client-environments/guide.md`、`workspace-identity-by-id/guide.md`
- 本仓库：`lib/git-service.js` `resolveSessionCwd`（~303 行）、`scanSubRepos`（~467 行）、`findRepoDirs`（~422 行）、`lib/routes.js` `init`（~257 行）、`lib/client.js` 的 `activeRepo` / `subrepos` / `sgg-repolist`

## 10. 相关提交（此前的 0.4 兼容状态）

- `dsh-shinki-serial-monitor` 0.2.12（`1dcc174`）：`engines.dsh >=0.3.0-rc.4 <0.5.0`，0.4.0-rc.1 恢复加载；顺带证明 0.4 仍是 session format v4，消息 source 规则未变。


## 11. 实现记录（2026-12-27）

- `lib/git-service.js`：`resolveCwd` 增加 `workspaceEnvironmentDirs()`（session→resolveBySession→defaultEnvironmentId→environments.resources，保序/主目录在前，旧 workspace.path 保留作 0.3 兼容）；`resolveSessionCwd` 返回 `dirs`；新增 `scanWorkspaceRepos(dirs)`（主目录根仓库 + 既有 BFS 子仓库，跨目录去重并带 `resourceIndex/resourcePath/primary/key`）。
- `lib/routes.js`：`subRepoDir(..., allowedRoots)` 允许 realpath 在 workspace resource 内的绝对 repo 路径（越界仍 400）；`init` 返回 additive `workspaceDirs` / `workspaceRepos`；`subrepos` 旧字段保留。
- `lib/client.js`：`workspaceDirs` 状态 + 分组仓库列表（主工作目录 / 子工作目录徽标）；点击改用 `repo.key ?? repo.path`。
- 版本 0.11.6 → 0.12.0，PLUGIN_VERSION 同步 0.12.0。
- 测试：`tests/workspace-0.4.test.mjs`（3 项新用例）+ 全套 214 项通过（`validate-subrepos.mjs` 是原本就依赖 Windows `D:/` 的临时脚本，macOS 上基线也失败，未计入）。
