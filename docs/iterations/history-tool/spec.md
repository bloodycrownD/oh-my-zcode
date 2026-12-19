---
date: 2026-12-18
---

# History 工具虚拟文件系统 技术规格（SPEC）

## 需求来源与设计目标

- 需求来源：用户口述（2026-12-18 对话，记录于 `docs/apm/memory/20261218-history-tool-virtual-fs.md`）。
- 目标：新增只读 `History` 工具，使 agent 通过虚拟文件系统浏览、读取、模式匹配和检索当前会话及其他会话，不需要预先知道 sessionId。
- 核心设计：
  - 工具名 `History`（沿用仓库内置工具 PascalCase 命名），输入为 `{ action, param }`，`action` 取值 `read | list | glob | grep`，`param` 按 action 做严格校验。
  - 会话库映射为虚拟文件系统：顶层会话在 `/sessions/<sessionId>/`；子会话、fork、分支分别嵌套在 `children/`、`forks/`、`branches/`；`/self` 始终指向当前会话所在真实路径。
  - **一条持久化消息对应一个文件** `<零填充序号>.<role>.md`（`role ∈ {user, assistant}`），序号为该文件所属消息序列内的顺序号；不是把同一 role 的所有消息合并成一个文件。
  - 所有操作确定性、只读、不调用任何模型；分页完全沿用标准 `read/glob/grep/list` 的 `offset` + `limit`，不设 `cursor`/`maxTokens`；单次返回内容硬上限 100 KB（102400 字节）。
- 非目标：
  - 不写数据库、不改会话/消息表 schema、不新增存储端口。
  - 不调用模型做摘要、不生成新会话内容。
  - 不改 `#sess_*` 提醒的检测、附件 source 名与注入点（第二轮仅将提醒文案改为指向 History）。
  - 不还原无法从当前存储推导的多次历史 rewind 分支（见「分支语义」）。

## 现状约束与探索结论

1. **会话与消息模型**
   - `SessionInfo` 含 `id/parentID/taskType/title/workspaceID/directory/path/time/revert` 等字段（`apps/zcode-cli/packages/contracts/src/interfaces/session-store.port.ts:135-163`）。
   - 持久化消息 `MessageInfo` 只有 `user | assistant` 两种 role；工具调用与工具结果是 assistant 消息中的 `ToolPart`，不存在独立的 `role: "tool"` 消息。
   - 所有子会话/分支会话都在 `session` 表中有独立行，以 `parent_id` 关联父会话；`taskType` 区分 `subagent_child`、`workflow_child`、`nested_workflow_child`、`fork`、`selection_side_chat` 等（同文件 `:26-35`）。
   - `SessionStorePort` 提供 `getSession / listSessions / messages`（`:1252-1306`）；`listSessions` 支持 `roots: true`（`parent_id is null`）、`taskTypes`、`includeArchived`、`limit`，按 `time_updated desc, id desc` 排序，但**不支持按 parentID 过滤**。实现中一次读取会话后按 `parentID` 建立内存树。
2. **活跃分支裁断**
   - 唯一权威函数是 `selectActiveConversationBranchIds` / `selectActiveConversationBranch`（`contracts/src/rewind/index.ts:185-242`），输入 `session.revert` 的 `rewindTargetMessageId / rewindKeptMessageIds / rewindCreatedMessageId / branchCutAfterMessageId` 四个字段。
   - `SessionRevert` 只保存最近一次 rewind 快照和递增的 `branchGeneration`（`session-store.port.ts:268-285`）；旧分支消息仍留在 append-only 消息表里，但**没有消息级分支标记**，旧 `turn_manifest` 代次在 rewind 时被清理，rewind 事件存于内存不落盘。因此无法恢复多次旧 rewind 的独立分支。
   - 现有 `ReadSessionContext` 的 `buildSessionContextMaterial` 调用 `activeSessionMessages(input.messages)` 时未传入 `session.revert`（`core/src/session-context/read-session-context.ts:72-98`），实际会包含已回滚旧消息。History 必须传入 `session.revert` 做活跃分支过滤，并抽出共享 helper 让 `ReadSessionContext` 对齐。
3. **工具与契约**
   - 工具通过 `ToolEntry` 四件套（input/output/runtimeInput/runtimeOutput schema）、handler、`formatModelContent`、权限、结果预算等注册（`core/src/tool/types.ts:272-357`；`core/src/tool/handlers/index.ts:81-142`）。
   - `ReadSessionContext` 使用严格 zod schema、只读元数据、权限名 `session.context.read`、`resultBudget: truncate + 160000 bytes`、60s 超时（`core/src/tool/handlers/read-session-context.ts:27-190`）。
   - `ReadSessionContext` 因「越界读父会话」被列入 `bootstrap/src/app/workflow-actor-tools.ts` 的 `ACTOR_DISALLOWED_TOOLS`；History 具有更强跨会话能力，必须加入同一禁用名单。
   - `READ_ONLY_TOOLS`（`core/src/tool/scheduler.ts:233-243`）显式登记只读工具；History 必须加入。
   - Magic Context 的 `ACTIVE_TOOL_IDS` 精确锁定 4 个 `ctx_*` 工具，本需求不得改动该集合。
4. **测试与门禁**
   - core 工具测试使用 `node:test` + `tsx --test scripts/*.mjs`，现有 `test-read-session-context-tool.mjs` 用内联假 SessionStore，并通过 `Object.defineProperty(context, "model", { get() { throw ... } })` 防止触碰模型。
   - 真 SQLite 夹具可复用 `openStartupSqliteSessionStore({ dbPath: ":memory:" })` 或 `createSqliteSessionStore` + 临时文件。
   - 新测试脚本需登记到 `apps/zcode-cli/packages/core/package.json`，并追加到根 `package.json` 的 `test:v4-perf` 命令链。
   - 根 `pnpm lint` / `pnpm architecture:check` 覆盖不到 `apps/zcode-cli`；必须单独运行 `pnpm --dir apps/zcode-cli/packages/core lint`、`pnpm --dir apps/zcode-cli/packages/contracts lint`、`pnpm --dir apps/zcode-cli typecheck`。生产代码文件需控制 400 有效行以内（oxlint `max-lines`）。

## 总体方案

### 虚拟文件系统路径

```text
/
├── self -> /sessions/<当前会话真实路径>         # 仅解析输入，结果返回规范路径
└── sessions/
    └── <sessionId>/                             # 只放顶层会话（parentID 为空或父会话缺失的孤儿会话）
        ├── meta.md
        ├── messages/                            # 当前活跃分支的消息快捷入口（别名）
        │   ├── 0001.user.md
        │   ├── 0002.assistant.md
        │   └── ...
        ├── branches/
        │   ├── gen-0000/                        # 当前活跃分支（branchGeneration，补零 4 位）
        │   │   ├── meta.md
        │   │   └── messages/
        │   │       ├── 0001.user.md
        │   │       └── ...
        │   └── discarded/                       # 可选：不属于活跃分支的残留消息（best-effort）
        │       ├── meta.md
        │       └── messages/
        ├── children/                            # 运行期子会话递归嵌套
        │   └── <childSessionId>/                # subagent/workflow/nested/selection_side_chat 等
        │       └── （同构目录树）
        └── forks/                               # taskType === "fork" 的会话递归嵌套
            └── <forkSessionId>/
                └── （同构目录树）
```

规则：

- 顶层目录 `/sessions` 只列根会话；一个会话只在其父会话的 `children/` 或 `forks/` 下出现一次，不在顶层重复。
- 归类规则：`taskType === "fork"` 进入父会话的 `forks/`；其余所有有 `parentID` 的会话进入父会话的 `children/`（包含 `subagent_child`、`workflow_child`、`nested_workflow_child`、`selection_side_chat` 及未来类型）。
- 父会话缺失的会话（孤儿）在 `/sessions` 下作为根显示，`meta.md` 标记 `missingParentId`。构建树时用 visited 集合防环，异常环路不重复展开。
- `/self` 解析：取 `context.sessionId`，沿 `parentID` 向上找到顶层根并以 `parentID` 链生成真实嵌套路径 `/sessions/<root>/.../children|forks/<current>/`；无法解析时返回 `not_found`。`/self/...` 输入映射到该真实路径下的相对路径。
- 路径必须是绝对虚拟路径，按 `/` 分段解析，拒绝空段、`.`、`..` 以及未知目录/文件名；`sessionId` 必须匹配 `^sess_[A-Za-z0-9._-]+$`，不把虚拟路径交给 `resolveWorkspacePath` 或真实文件系统 API。
- `read` / `list` / `glob` / `grep` 结果中的路径统一返回规范绝对路径（`/sessions/...`），不返回 `/self` 别名。

### `meta.md` 与消息文件

- 会话 `meta.md`：Markdown front matter/列表，包含 `id`、`title`、`parentId`、`taskType`、`workspaceId`、`directory`、`path`、`createdAt`、`updatedAt`、`archivedAt`、`branchGeneration`、`messageCount`（活跃分支可读消息数）、`hiddenMessageCount`（被过滤的消息数）、`missingParentId`（如有）。时间统一 ISO 8601。
- 分支 `meta.md`：`generation`、`active: true|false`、`kind: active|discarded`、`messageCount`、`rewindTargetMessageId?`、`branchCutAfterMessageId?`；`discarded` 注明「残留消息，无法还原为具体历史 rewind 代次」。
- 消息文件：
  - 每条消息一个文件，文件名 `<零填充至少4位序号>.<role>.md`，如 `0001.user.md`、`0002.assistant.md`、`0003.assistant.md`。role 取持久化 `MessageInfo.role`（仅 `user` / `assistant`），工具调用/结果作为 assistant 消息文件内的 part 小节，不生成 `.tool.md`。
  - 序号从 1 开始，按活跃分支裁断后的消息顺序编号；`branches/discarded/messages/` 单独从 1 编号（按存储顺序）。
  - 消息文件正文：

    ```markdown
    # Message 0001 · user

    - messageId: msg_...
    - role: user
    - createdAt: 2026-12-18T...

    ...按可读投影格式化后的 part 内容...
    ```

  - 投影采用现有 `session-context/parts.ts` 的可读过滤规则（丢弃 `ignored` 文本、`system-reminder` 文本、synthetic 来源文本、reasoning/timeline/snapshot/step-start），但使用 **full 模式**（不做 2000/4000 字符预览截断），以完整正文供 `read` 分页和 `grep` 匹配；工具调用/结果包含工具名、输入、输出/artifact 引用。
  - 活跃分支过滤跳过 `visibility === "model-only"` 的 user 消息作为独立消息文件；其编号不占位。`meta.md` 的 `hiddenMessageCount` 记录被跳过数量。
- 分支语义降级：
  - `messages/` 与 `branches/gen-<branchGeneration>/messages/` 始终指向同一活跃分支快照。
  - 搜索（glob/grep）从 `branches/` 之外发起时不重复遍历活跃分支目录（包括其 `meta.md` 与 `messages/`），只走顶层 `messages/`，避免同一条消息以两个路径各出现一次；搜索起点本身位于 `branches/` 内时仍照常遍历活跃分支。`list` / `read` 仍可访问 `branches/` 下的两个路径。
  - 若 `session.revert` 存在且存在不满足活跃裁断的消息，提供 `branches/discarded/messages/` 展示这些残留消息；它们可能是多次历史 rewind 的混合，不能拆成 `gen-0000`、`gen-0001` 等多个历史目录。
  - 没有 rewind 时 branchGeneration 视为 `0`，只显示 `branches/gen-0000/`，没有 `discarded/`。

### 工具契约

工具名 `History`。输入采用 `action` 判别联合；外层和每个 `param` 使用 strict zod（拒绝未知字段），JSON Schema 由 `toToolJsonSchema(HistoryInputSchema)` 生成，runtime 校验与 provider JSON Schema 保持一致。

| action | `param` 字段 | 默认/范围 | 语义 |
| --- | --- | --- | --- |
| `list` | `path?: string` | 默认 `/` | 列目录；路径必须指向目录 |
| | `limit?: integer` | 默认 100，1..1000 | 最多返回条目数 |
| | `offset?: integer` | 默认 0，>=0 | 跳过的条目数（条目序号，调用方可推算） |
| `read` | `path: string` | 必填 | 读虚拟文本文件（`meta.md` / 消息 `.md`） |
| | `offset?: integer` | 默认 1，>=1 | 起始行号（1-based，同标准 Read） |
| | `limit?: integer` | 默认 2000，1..5000 | 最多返回行数 |
| `glob` | `pattern: string` | 必填，1..1000 | 虚拟路径 glob：`*` 单段、`**` 零或多段、`?` 单字符 |
| | `path?: string` | 默认 `/` | 匹配起点目录（相对 pattern 也基于它） |
| | `limit?: integer` | 默认 100，1..1000 | 最多返回路径数 |
| | `offset?: integer` | 默认 0，>=0 | 跳过的匹配序号 |
| `grep` | `pattern: string`、`mode?: "literal" \| "like"`（默认 `literal`） | 必填，1..4000 | 字符串或 SQL LIKE（`%` 任意多字符、`_` 单字符、反斜杠转义），逐行匹配；**不是正则**。只搜 user/assistant 的对话正文，不搜工具调用、工具结果与 `meta.md` |
| | `path?: string` | 默认 `/` | 搜索起点目录 |
| | `glob?: string` | — | 进一步限定文件路径的 glob（匹配规范路径或相对 `path` 的路径） |
| | `output_mode?: "files_with_matches" \| "content" \| "count"` | 默认 `content` | 同标准 Grep 三种模式 |
| | `-i?: boolean` | 默认 false | 忽略大小写（等价于 Grep 的 `-i`） |
| | `-n?: boolean` | 默认 true | `content` 模式带行号 |
| | `-A?/-B?/-C?: integer` | 各 0..10，默认 0 | 命中行后/前/前后附带的同文件上下文行数 |
| | `head_limit?: integer` | 默认 250，1..1000 | 本页最多返回的匹配数（同 Grep `head_limit`） |
| | `offset?: integer` | 默认 0，>=0 | 跳过的匹配序号 |

不设 `cursor`/`nextCursor`（分页单位对调用方可见可推算，不需要续读令牌），不设 `maxTokens`/字符预算参数（体积由工具硬上限兜底，调用方无需关心）。

输出统一对象（strict，未知字段拒绝）：

- 公共：`status: "success" | "not_found" | "failed"`、`action`、`source: "local" | "none"`、`truncated: boolean`、`totalCount?: integer`（该次查询在分页/上限前的总数）、`nextOffset?: integer`（被截断时下一次应传的 offset）、`error?: string`。
- `read`：`path`、`content`（所选行的 LF 原文）、`startLine`、`endLine`、`totalLines`。
- `list`：`entries: Array<{ path, name, kind: "directory" | "file", summary?: string }>`。
- `glob`：`paths: string[]`。
- `grep`：`files?: string[]`（`files_with_matches` / `count` 模式）、`matches?: Array<{ path, line, text, before?: string[], after?: string[] }>`（`content` 模式）。

输出体积控制（单一口径）：

- 每次返回的内容硬上限 **100 KB = 102400 字节**（UTF-8），对 `read` 的行、`list` 的条目、`glob` 的路径、`grep` 的匹配按排序顺序逐项填充，装不下就停；至少保证放入第一条（单条超限时该条本身截断并标记）。
- 因 `limit`/`head_limit` 或 100 KB 上限而停止时 `truncated=true`，并给出 `nextOffset`：`read` 为下一行行号，`list`/`glob`/`grep` 为已返回条数 + `offset`；没有更多数据时 `truncated=false` 且不带 `nextOffset`。
- 工具 `resultBudget` 同样设为 `truncate + 102400 bytes`，与内容上限一致，不再出现两层不同口径的截断。

`formatModelContent` 输出：

- `read`：路径与行范围标题 + `<行号>\t<正文>` 行；`truncated` 时尾部附「共 N 行，继续用 offset=M」。
- `list`：每行 `<path>/` 或 `<path>`，附 `summary`（会话标题/时间、消息角色/序号等）；截断时附总数与下一 offset。
- `glob`：按路径排序，每行一个路径；截断时附总数与下一 offset。
- `grep`：`content` 模式匹配行 `path:line: text`，上下文行 `path-line- text`（ripgrep 风格）；`files_with_matches` 每行一个路径；`count` 为 `path:count`；截断时附总数与下一 offset。
- 失败/未找到返回简洁错误文本并保留结构化 `status/error`。

### 排序、错误与状态语义

- `/sessions` 目录条目按 `listSessions` 的 `updatedAt desc, id asc` 排序；会话目录内固定顺序 `meta.md`、`messages/`、`branches/`、`children/`、`forks/`；消息目录按序号升序；分支目录按 generation 升序再 `discarded`；`glob`/`grep` 结果按规范路径字典序（codepoint）再行号升序；保证跨平台确定性。
- 路径不存在/会话不存在 → `status: "not_found"`；非法路径段、目录当文件读、文件当目录列、glob 起点非目录、非法正则 → `status: "failed"` 并带明确 `error`。
- `sessionStore` 端口缺失 → 与 ReadSessionContext 一致抛 `CoreErrorType.ConfigurationError`。
- 会话读取失败（store 异常）包装为稳定工具失败，不泄露内部异常堆栈。

### 工具注册、权限与安全边界

- 新建 `core/src/tool/handlers/history.ts` 并加入 `builtInTools`（`core/src/tool/handlers/index.ts`，放在 `readSessionContextToolEntry` 附近）。
- ToolEntry 元数据与 ReadSessionContext 对齐：`readOnly: true`、`destructive: false`、`concurrentSafe: true`、`sideEffectScope: "session"`、`riskLevel: "low"`、`needsApproval: false`、权限 `session.context.read`、`patternSources: ["toolName", "input"]`、`alwaysAllowPatternSources: ["toolName"]`、`resultBudget: truncate(102400 bytes)`、默认超时 60s、不可被单次调用覆盖、trace 开启。
- 将 `HISTORY_TOOL_NAME` 加入 `core/src/tool/scheduler.ts` 的 `READ_ONLY_TOOLS`。
- 将 `HISTORY_TOOL_NAME` 加入 `bootstrap/src/app/workflow-actor-tools.ts` 的 `ACTOR_DISALLOWED_TOOLS`（与 `ReadSessionContext` 同理由：防止 workflow actor 越界读取父/其他会话）。
- 不改 `Explore` 的显式白名单、`Memory agent` 的只读白名单、Magic Context 的 `ACTIVE_TOOL_IDS`；通用 subagent 通过 `["*"]` 继承与 ReadSessionContext 相同的可用面。权限规则中的路径/模式 subject 提取当前只读顶层键（`permission/service.ts:283-297`），History 的 `param.path` 不参与自定义规则匹配；本迭代不扩展 PermissionService，工具级规则和 `session.context.read` 生效，此限制写入风险章节。
- UI 最小兼容：在 `packages/shared/src/tool-identity.ts` 新增 `History` 名字、`history` family 及映射；`packages/ui/src/ToolCallBlocks/resolveRenderer.ts` 为 `history` family 显式返回 `FallbackToolCallBlock`（或等价通用展示），避免误用 `ReadSessionContextToolCallBlock`；不新增专用卡片。

## 最终项目结构

新增：

```text
apps/zcode-cli/packages/contracts/src/tools/history.ts
apps/zcode-cli/packages/core/src/session-context/active-branch.ts
apps/zcode-cli/packages/core/src/session-context/history-path.ts
apps/zcode-cli/packages/core/src/session-context/history-content.ts
apps/zcode-cli/packages/core/src/session-context/history-search.ts
apps/zcode-cli/packages/core/src/tool/handlers/history.ts
apps/zcode-cli/packages/core/scripts/test-history-tool.mjs
```

修改：

```text
apps/zcode-cli/packages/contracts/src/tools/index.ts
apps/zcode-cli/packages/core/src/tool/handlers/index.ts
apps/zcode-cli/packages/core/src/tool/scheduler.ts
apps/zcode-cli/packages/core/src/session-context/read-session-context.ts
apps/zcode-cli/packages/core/src/tool/handlers/read-session-context.ts
apps/zcode-cli/packages/bootstrap/src/app/workflow-actor-tools.ts
apps/zcode-cli/packages/core/package.json
packages/shared/src/tool-identity.ts
packages/ui/src/ToolCallBlocks/resolveRenderer.ts
package.json
docs/iterations/history-tool/spec.md
```

说明：`history-path.ts` 负责路径解析/规范化/树索引/`/self`；`history-content.ts` 负责 `meta.md`、分支目录、消息文件投影；`history-search.ts` 负责 glob 匹配、grep、list/read/glob/grep 的 offset/limit 分页、100 KB 填充上限和结果排序；单文件控制在 400 有效行以内（超限继续拆分）。

## 变更点清单

- `contracts/src/tools/history.ts`：新增 `HISTORY_TOOL_NAME`、`HistoryInputSchema`（action 判别联合 + strict param）、`HistoryOutputSchema`（strict）、`HistoryInputJsonSchema` / `HistoryOutputJsonSchema`；`contracts/src/tools/index.ts` 导出。
- `core/src/session-context/active-branch.ts`：从 `SessionInfo.revert` 提取 rewind 选项并调用唯一裁断函数 `selectActiveConversationBranchIds`，提供 `activeSessionMessagesForSession(session, messages)`；`ReadSessionContext` 与 History 共用。`buildSessionContextMaterial` 在 handler 侧先按活跃分支过滤（保持纯函数入参形状稳定）。
- `core/src/session-context/history-path.ts`：虚拟路径 grammar/解析/规范化、`resolveVirtualPath`、`resolveSelfPath`、会话树索引（`listSessions({ includeArchived: true })` 后按 `parentID` 建树、children/forks 分类、孤儿/环路处理）、分支目录模型。
- `core/src/session-context/history-content.ts`：`meta.md`、branch `meta.md`、消息文件内容与文件列表（`<序号>.<role>.md`）、活跃/`discarded` 消息投影；复用 `parts.ts` full 模式与消息头部格式。
- `core/src/session-context/history-search.ts`：`listDirectory`、`readVirtualFile`、`globVirtualPaths`、`grepVirtualFiles`、offset/limit 分页、100 KB 填充上限与 `nextOffset` 计算、结果排序/错误转换；纯函数，不依赖真实文件系统或模型。
- `core/src/tool/handlers/history.ts`：handler 校验、`sessionStore` 调用、`formatModelContent`、`History` ToolEntry 元数据与权限/预算/超时/取消/trace；注册到 `handlers/index.ts`。
- `core/src/tool/scheduler.ts`：`READ_ONLY_TOOLS` 加入 `HISTORY_TOOL_NAME`。
- `bootstrap/src/app/workflow-actor-tools.ts`：`ACTOR_DISALLOWED_TOOLS` 加入 `HISTORY_TOOL_NAME`。
- `packages/shared/src/tool-identity.ts` + `packages/ui/src/ToolCallBlocks/resolveRenderer.ts`：登记 `History` 工具身份与 `history` family，渲染走通用 fallback，不误用 ReadSessionContext 卡片。
- `core/scripts/test-history-tool.mjs`：纯函数/handler/注册/安全边界/真 SQLite 集成测试。
- `core/package.json` + 根 `package.json`：登记 `test:history-tool` 到包脚本和根 `test:v4-perf`（依赖 contracts 构建后执行）。
- `docs/iterations/history-tool/spec.md` 与本迭代 APM memory。

## 详细实现步骤

- Step 1 — phase-history-contract — blocking: yes — qa: auto：新增 `contracts/src/tools/history.ts`（action 判别联合、strict param schema、统一输出 schema、JSON Schema、常量）并从 `contracts/src/tools/index.ts` 导出；构建 `@zcode/contracts` 确认类型产物更新。
- Step 2 — phase-history-virtual-fs — blocking: yes — qa: auto：实现 `active-branch.ts`（`session.revert` → `selectActiveConversationBranch`）与 `history-path.ts`（路径 grammar、`/self`、`parentID` 会话树、children/forks 分类、孤儿/环路、目录/分支元数据）；同步让 `ReadSessionContext` 使用 `session.revert` 活跃过滤。
- Step 3 — phase-history-message-files — blocking: yes — qa: auto：实现 `history-content.ts`：会话/分支 `meta.md`、活跃消息文件列表与内容投影（一条消息一个文件、`<序号>.<role>.md`、full 模式 part 格式化、过滤 model-only/system-reminder/reasoning）、可选 `discarded/messages`；保证单文件有效行不超 400。
- Step 4 — phase-history-actions — blocking: yes — qa: auto：实现 `history-search.ts` 的 `list/read/glob/grep` 纯函数：确定性排序、路径/glob 过滤、正则与 context 行、行号/条目 offset/limit、grep 三种 output_mode 与 -i/-n/-A/-B/-C、100 KB 填充上限、`truncated/nextOffset`、not_found/failed 错误语义。
- Step 5 — phase-history-handler — blocking: yes — qa: auto：实现 `tool/handlers/history.ts` handler、`formatModelContent` 与完整 ToolEntry 元数据，加入 `builtInTools`、`READ_ONLY_TOOLS`，并将 `HISTORY_TOOL_NAME` 加入 `ACTOR_DISALLOWED_TOOLS`。
- Step 6 — phase-history-ui — blocking: no — qa: auto：在 `packages/shared/src/tool-identity.ts` 登记 `History` / `history` family，在 `resolveRenderer.ts` 加显式 fallback 分支；不新增专用卡片，不触碰 Magic Context 工具集合。
- Step 7 — phase-history-tests — blocking: yes — qa: auto：编写 `core/scripts/test-history-tool.mjs`（单元 + 内联假 store + 真实内存 SQLite 集成 + 注册/安全断言），登记 `core/package.json` 与根 `package.json` `test:v4-perf`，并运行目标测试。
- Step 8 — phase-history-verify — blocking: yes — qa: auto：构建 contracts/core/bootstrap，运行 root/CLI typecheck、包级/根 lint、改动文件格式检查、architecture check、上游接触面门禁及既有 `ReadSessionContext`/prompt surface 回归测试，确认无新增错误。
- Step 9 — phase-history-desktop — blocking: no — qa: manual_user：合并后在桌面 Electron 实例里让模型执行一次 `History` 的 `list /self` / `grep` 调用，确认工具块使用通用渲染且截断时输出包含 `truncated` 与下一 offset 提示；不写用户真实 provider 配置。

## 测试策略

### 测试用例

- T-H1 — blocking: yes — 输入 schema 校验：四种 action 合法 param 通过、未知字段/缺失必填/超范围被拒绝、输入中不含 `cursor`/`maxTokens` 字段、JSON Schema 与 runtime parse 一致（映射 Step 1）。
- T-H2 — blocking: yes — 路径解析：`/self` 解析到当前会话真实嵌套路径；拒绝 `..`、空段、相对路径、未知段；sessionId 正则校验（映射 Step 2）。
- T-H3 — blocking: yes — 会话树：只列根会话；`children/` 递归嵌套 subagent/workflow/nested/selection_side_chat；`forks/` 只放 taskType=fork；孤儿作为根并标记 missingParent；环路不重复展开；`meta.md` 字段完整（映射 Step 2）。
- T-H4 — blocking: yes — 活跃分支：有 `session.revert` 时按 `selectActiveConversationBranchIds` 过滤 `messages/`；残留消息进入 `branches/discarded/`；无 revert 为 `gen-0000`；`ReadSessionContext` 共用 helper 后行为一致（映射 Step 2）。
- T-H5 — blocking: yes — 消息文件：一条消息一个文件、序号连续、role 取 user/assistant、工具调用/结果作为 assistant 文件内 part；model-only user 消息/系统提醒/reasoning 不进入文件；full 模式不做预览截断（映射 Step 3）。
- T-H6 — blocking: yes — `list`：根、`/sessions`、会话目录、`messages/`、`branches/`、`children/`、`forks/` 条目与排序；limit/offset 分页与续读；文件当目录报错（映射 Step 4）。
- T-H7 — blocking: yes — `read`：offset/limit 行读取、总行号、`nextOffset` 续读拼接后与完整文件一致；不存在的路径 not_found；目录 read 失败（映射 Step 4）。
- T-H8 — blocking: yes — `glob`：`*`、`**`、`?` 匹配；相对/绝对 path 起点；覆盖 `children/`/`forks/`/`branches/`；结果排序、limit/offset 分页（映射 Step 4）。
- T-H9 — blocking: yes — `grep`：正则、`-i`、`glob`/`path` 限定、`-A/-B/-C` 上下文行、三种 `output_mode`、`head_limit`/`offset`、跨会话树搜索、结果格式与排序、非法正则 failed（映射 Step 4）。（2026-12-19 改为字符串与 LIKE 语义：原正则用例改成等价的字面量或 LIKE 用例，交替语法用多次检索合并代替）
- T-H10 — blocking: yes — 错误、上限与确定性：not_found/failed 分类；四种 action 的返回内容均不超过 102400 字节（含中英文混合与单条超限内容）、截断时 `truncated=true` 且 `nextOffset` 正确、未截断时无 `nextOffset`；重复执行结果顺序一致；输出 JSON schema strict 校验通过（映射 Step 4）。
- T-H11 — blocking: yes — handler：`formatModelContent` 覆盖四种 action；`sessionStore` 缺失为 ConfigurationError；`context.model` getter 守卫证明不调用模型；handler 返回结构化结果（映射 Step 5）。
- T-H12 — blocking: yes — 注册与元数据：`builtInTools` 包含 `History`；`readOnly/concurrentSafe/sideEffectScope/permission/resultBudget/timeout` 字段正确；`registerBuiltInTools` 正常注册且不影响 embedded-search/Magic Context 过滤（映射 Step 5）。
- T-H13 — blocking: yes — 安全边界：`READ_ONLY_TOOLS` 包含 History；`workflow actor` 禁用名单包含 History；Magic Context `ACTIVE_TOOL_IDS` 与 Explore 白名单未被改动（映射 Step 5）。
- T-H14 — blocking: no — UI：`History` 在共享已知工具名与 `history` family 中；`resolveRenderer` 为 history 返回 Fallback 而非 ReadSessionContext 卡片；相关纯函数测试通过（映射 Step 6）。
- T-H15 — blocking: yes — SQLite 集成：用内存/临时 SQLite 写入根会话、子会话、fork、消息/parts、session.revert，验证树嵌套、活跃分支消息文件、discarded、list/read/glob/grep 与分页；测试脚本已登记到 package/root 并执行通过（映射 Step 7）。
- T-H16 — blocking: yes — 回归与门禁：contracts/core/bootstrap 构建通过；root/CLI typecheck 0 error；core/contracts 包级 lint 0 error；改动文件 oxfmt 无新增；`architecture:check` 0 违规；`test:read-session-context-tool`、`test:prompt-surface-tiering`、`test:magic-context-section-ctx-note`、`test:prompt-surface-toolset-hash`、Magic Context 闭包测试通过（映射 Step 8）。
- T-H17 — blocking: no — qa: manual_user — 桌面 Electron 实测 `History` 工具调用可正常显示通用结果块，输出包含续读提示；测试完成后恢复/不写真实 provider 配置（映射 Step 9）。

## 风险与回滚方案

- **历史 rewind 分支无法完整枚举**：存储只有最近一次 `SessionRevert` 和 append-only 旧消息，无法区分多次历史分支代次。降级为 `branches/gen-<current>` + 可选 `branches/discarded/`，在 `meta.md` 明示；若后续要完整分支树，需要另立需求增加 rewind 分支持久元数据。
- **跨会话检索性能与内存放大**：`messages()` 每次读取整会话，`listSessions` 无 parent 过滤/游标；全树 `grep`/`glob` 会话多时可能慢。本迭代用 limit/offset、100 KB 内容上限、60s 超时与确定性排序控制输出；不在本迭代扩展存储端口或 SQL 搜索，后续性能不达标时再考虑增加 `parentID` 查询或消息文本索引。
- **权限与越权边界**：History 可遍历全局会话库；通过加入 `ACTOR_DISALLOWED_TOOLS` 防止 workflow actor 越界，与 ReadSessionContext 保持相同边界。自定义权限规则只能按顶层输入键匹配，`param.path` 不参与路径级规则；工具级 `session.context.read` 仍生效。
- **路径遍历/注入**：虚拟路径不经过真实文件系统函数，严格分段语法拒绝 `..`、`.`、未知段和非法 sessionId；纯函数实现无目录穿越面。
- **输出截断边界**：单条内容（如一个超长工具输出的消息文件）本身可能超过 100 KB，`read` 用行 offset/limit 自然分页；`list/glob/grep` 遇单条超限时截断该条并标记，`nextOffset` 指向下一条。测试覆盖中英文混合的字节计数与截断边界，确保 `nextOffset` 提示不丢。
- **既有行为变化**：`ReadSessionContext` 改用 `session.revert` 活跃分支 helper 后，有 rewind 的会话不再返回已回滚消息；这是对齐既有文档语义的修正，用测试覆盖无 revert 会话输出不变。
- **UI 展示**：首版仅 fallback 通用渲染，不做专用卡片；可能显示原始 JSON/简单文本，不影响 agent 执行；后续可按需新增组件。
- **回滚**：无数据库迁移、无持久化/写路径改动；回滚只需删除新增文件并还原 registrations（`contracts/tools/index.ts`、`handlers/index.ts`、`scheduler.ts`、`workflow-actor-tools.ts`、`tool-identity.ts`、`resolveRenderer.ts`、`package.json` 两处与共用 helper 的 ReadSessionContext 改动），不会影响已有数据。

## 第二轮：移除 ReadSessionContext

负责人已拍板：ReadSessionContext 彻底移除，History 成为唯一的会话读取工具。本节为已定范围与决定，与上文冲突处（如「与 ReadSessionContext 对齐」「保留 ReadSessionContext」「UI 不新增专用卡片」）以本节为准。

- **移除范围**：删除 ReadSessionContext 的契约、core 实现、handler、专属测试与脚本登记，不留开关、不留别名、不留兜底；只删工具，不改用户已有会话数据的存储内容。
- **保留复用文件**：History 复用的 `core/src/session-context/` 下 `active-branch.ts`、`history-*.ts`、`parts.ts`、`utils.ts`、`history-types.ts`，以及 `agent/session-history-hydrator.ts` 的 `activeSessionMessages`（另有其他调用方）必须保留；`transcript-assembly.ts` 只被 `read-session-context.ts` 引用，随它一起删除。
- **权限与 workflow actor**：权限名 `session.context.read` 只存在于 ReadSessionContext 的 handler，随文件删除；History 沿用第一轮已定的权限与元数据，本轮不改。workflow actor 禁用名单以 `HISTORY_TOOL_NAME` 取代 `READ_SESSION_CONTEXT_TOOL_NAME`。
- **`#sess_` 提醒**：检测、附件 source 名 `referenced_session_context`、注入点均不变，只把文案改为指向 History——顶层会话目录是 `/sessions/<sessionId>/`，子会话与 fork 嵌套在父会话的 `children/<sessionId>/`、`forks/<sessionId>/` 下（不能直接用 `/sessions/<子会话 id>/` 直达，可用 `list`/`glob` 定位），当前会话是 `/self`（不随嵌套层级变化），列目录用 `list`，按关键词找用 `grep`（`pattern` 是正则、`-i` 不区分大小写、`-n` 带行号），读某条消息用 `read`；用简短关键词而不是自然语言问句；返回超限会有 `truncated` 与 `nextOffset`。
- **UI**：新增 History 专用卡片（family `"history"`）；旧名 `ReadSessionContext` 也映射到 `history` family，由同一个卡片渲染，卡片内部把旧记录的输入/输出转成新展示结构；旧组件文件与旧文案键删除。
- **文档收尾**：`docs/iterations/session-context-raw-search/spec.md` 文首标注该工具已于 2026-12-18 被 History 取代并移除。

## 偏差

- 真机验收时模型报告 grep 命中重复：同一批活跃消息同时以 `messages/` 与 `branches/gen-<当前代次>/messages/` 两个路径各命中一次。据此调整 `walkVirtualFiles`：glob/grep 从 `branches/` 之外发起时跳过活跃分支目录（含分支 `meta.md`），搜索起点落在 `branches/` 内时仍遍历活跃分支；`list`/`read` 不受影响。相关测试已同步更新并补充去重用例。

## 偏差记录（2026-12-19 真机发现）

- **跨会话 grep 曾把代理进程撑到内存溢出**：从根路径发起时要逐会话加载全部正文，真机 8.4 GB 的会话库直接内存溢出（退出码 134），且检索主体是同步循环，停止按钮失效。现在把关键词匹配下推给 SQLite：
  - 迁移 `0025_omz_part_text_search_index` 在 part 表上建部分索引 `part_text_search_idx on part(json_extract(data,'$.text'), session_id) where type='text'`，只收录对话正文。真机副本实测：索引 211 MB，建索引 26 到 28 秒（走现有启动迁移等待页，只在升级后首次启动出现一次），全库检索 1.1 秒（不建索引是 24 秒以上），每写一条正文多 0.3 到 0.7 毫秒。
  - 会话存储端口新增可选方法 `searchSessionText`；宿主不实现时退回逐会话加载（受 20,000 条加载预算限制）。
  - 会话数不超过 64 时不强制走正文索引，让规划器用现有的会话索引（单会话实测 24 毫秒）；更多时强制走正文索引。
  - 排除过两个方案：trigram 全文索引（237 MB、3 字以下中文不可用，只比 1.1 秒快）；默认分词的全文索引对中文是错的（句子中间的词搜不到）。
  - **去掉正则**：正则是唯一不能下推给 SQLite 的部分。改为字符串（默认）与 LIKE 两种模式，匹配结果与直接在正文上 LIKE 完全一致；`json_extract` 取出的是已解码正文，关键词不需要 JSON 转义。
- **检索过程中可以中止**：每处理一批文件让出一次事件循环并检查中止信号。
- **默认范围是当前工作区**（2026-12-19 用户决定）：`grep` 不指定 `path` 时只搜当前会话所在工作区的会话，输出里带一条 `note` 说明这一点并提示用 `path="/"` 搜全库；显式写 `/` 或 `/sessions` 才搜全库。
- **真实实现的全库检索是 1.5 秒**：查询的 WHERE/SELECT 里不能引用索引之外的列做逐行判断，否则每条索引项都要回大表取整行（多一个 `json_extract(data,'$.synthetic')` 就从 1.5 秒变成 4.5 秒）。建索引走真实迁移运行器是 35.9 秒。
