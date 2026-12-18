# handler 与注册线（history-tool）汇报

## 1. 做了什么

- 核查并收尾既有半成品 `tool/handlers/history.ts`：输入解析、`sessionStore` 缺失抛 `ConfigurationError`、`listSessions({ includeArchived: true })`、`/self` 用 `context.sessionId`、分派四个检索函数、`formatHistoryModelContent`、完整 `ToolEntry` 元数据/权限/预算/超时/取消/trace，不触碰 `context.model`。
- 核查三处注册：`handlers/index.ts` 的 `builtInTools`、`scheduler.ts` 的 `READ_ONLY_TOOLS`、`bootstrap/src/app/workflow-actor-tools.ts` 的 `ACTOR_DISALLOWED_TOOLS` 均含 `History`；未改 `ReadSessionContext` 项、Magic Context `ACTIVE_TOOL_IDS`、Explore/Memory 白名单。
- 在 `scripts/test-history-tool.mjs` 中补齐 T-H1 输入 schema 用例（四种 action 合法参数、未知字段/缺失必填/超范围拒绝、`cursor`/`nextCursor`/`maxTokens` 禁止、JSON Schema 与 runtime parse 一致性矩阵），保留原有全部用例。
- 未修改 `session-context/` 下任何文件，未改数据库 schema 或存储端口。

## 2. 最终形态

- 新增/修改文件：
  - `apps/zcode-cli/packages/core/src/tool/handlers/history.ts`（未提交，既有半成品）：History handler 与 ToolEntry 定义。
  - `apps/zcode-cli/packages/core/src/tool/handlers/index.ts`：导入 `historyToolEntry` 并加入 `builtInTools`（`:60`、`:112`）。
  - `apps/zcode-cli/packages/core/src/tool/scheduler.ts`：导入 `HISTORY_TOOL_NAME` 并加入 `READ_ONLY_TOOLS`（`:6`、`:243`）。
  - `apps/zcode-cli/packages/bootstrap/src/app/workflow-actor-tools.ts`：`ACTOR_DISALLOWED_TOOLS` 加入 `HISTORY_TOOL_NAME`（`:19`、`:43`）。
  - `apps/zcode-cli/packages/core/scripts/test-history-tool.mjs`（未提交；本线新增 T-H1 用例与 `validateJsonSchemaValue` 导入）：T-H1、T-H6~T-H13、history-search 纯函数直调与 T-H15 真 SQLite 集成。
- 名字表与导出名：`historyToolEntry: ToolEntry`（`history.ts:72`）；内部 `historyHandler: ToolHandler = async (input, context)`（`:30`）与 `handlerFailureOutput(input: HistoryInput, error: unknown): HistoryOutput`（`:144`）不导出。
- 关键字段：`metadata`（`readOnly: true`、`destructive: false`、`concurrentSafe: true`、`sideEffectScope: "session"`、`riskLevel: "low"`、`needsApproval: false`、`timeoutMs: 60000`、`maxOutputBytes: 102400`）、`permission.permission = "session.context.read"`、`patternSources: ["toolName","input"]`、`alwaysAllowPatternSources: ["toolName"]`、`denyPriority: "beforeAsk"`、`resultBudget` 为 `truncate` 且 inline/model/preview 均 102400 字节、`timeout` 60s 且 `allowCallOverride: false`、`cancellation.supported: true`、`trace` 全开。

## 3. 行为变化

- 原来仓库没有 `History` 工具；现在 `builtInTools` 注册 `History`，支持 `list`/`read`/`glob`/`grep` 四种只读动作，经 `HistoryInputSchema` 严格校验后分派到 `listHistory`/`readHistory`/`globHistory`/`grepHistory`，输出经 `formatHistoryModelContent` 渲染。
- `sessionStore` 缺失抛 `CoreErrorType.ConfigurationError`（消息含 `SessionStorePort is not configured for History`）；store 抛错在未中止时包装为 `status: "failed"`、`source: "none"` 的结构化输出且不泄露堆栈；`read` 失败保留 `path`。
- 调度与安全边界：`READ_ONLY_TOOLS` 含 `History`；workflow actor 的 `toolDisallowlist` 含 `History` 与 `ReadSessionContext`；`registerBuiltInTools` 的 embedded-search 过滤仍只隐藏 `Glob`/`Grep`，Magic Context 过滤仍只控制四个 `ctx_*`。
- 测试变化：新增 T-H1 用例验证四分支 JSON Schema 的 `additionalProperties: false`、param 键集合、合法边界值与非法输入拒绝，并断言 runtime parse 与 JSON Schema 判定逐例一致。

## 4. 检查结果

- `cd apps/zcode-cli/packages/core && node ../../node_modules/typescript/bin/tsc --noEmit -p .`：通过，exit 0（输出 `CORE_TSC_OK`）。
- `cd apps/zcode-cli/packages/core && node D:/Dev/Js/oh-my-zcode/node_modules/tsx/dist/cli.mjs --test scripts/test-history-tool.mjs scripts/test-read-session-context-tool.mjs scripts/test-ctx-search-memory.mjs`：36/36 通过，0 失败（History 14 例 + ReadSessionContext + ctx-search-memory）。
- `cd apps/zcode-cli/packages/bootstrap && node ../../node_modules/typescript/bin/tsc --noEmit -p .`：通过，exit 0（输出 `BOOTSTRAP_TSC_OK`）。
- 额外：`pnpm --dir apps/zcode-cli/packages/core exec oxlint src/tool/handlers/history.ts src/tool/handlers/index.ts src/tool/scheduler.ts` 0 warnings / 0 errors；五个归属文件 `\r` 计数均为 0（`history.ts` 154 行、`test-history-tool.mjs` 2072 行）。
- 未跑：contracts/bootstrap 构建、根与 CLI 全量 typecheck、包级 `lint`、oxfmt 格式检查、其他线的测试脚本（按并行纪律只跑本线范围）。

## 5. 没做完与待裁决

- `apps/zcode-cli/packages/core/package.json` 的 `test:history-tool` 与根 `package.json` 的 `test:v4-perf` 尚未登记（不在本线归属，当前 grep 无 `history-tool` 条目），留给登记线/主代理接线。
- T-H15 通过相对路径导入 `apps/zcode-cli/packages/adapters/dist/storage/session-store/sqlite-session-store.js`（adapters 的 dist 产物，git 未跟踪）；当前工作区可解析并通过，但要求执行前已构建 adapters dist，若测试环境未先构建会解析失败。
- T-H12/T-H13 对 bootstrap 的验证通过相对 URL 引入 `workflow-actor-tools.ts` 源码调用 `workflowActorToolPolicy()`；未做 cross-package runtime / UI 集成断言（T-H14/T-H17 不在本线）。
- Memory agent 只读白名单常量为 `memory-agent-loop.ts` 内部非导出常量，测试未直接断言；T-H13 按任务仅断言 Magic Context `ACTIVE_TOOL_IDS` 与 Explore 两个白名单未变。
- 无越界改动，无升级提问。

## 6. 接手提示

- 入口与关键行号：`apps/zcode-cli/packages/core/src/tool/handlers/history.ts:30`（handler 起点）、`:48`（loader 包装）、`:72`（`historyToolEntry`）、`:95`（`formatModelContent`）、`:144`（失败输出）；`handlers/index.ts:60`/`:112`；`scheduler.ts:6`/`:243`；`bootstrap/src/app/workflow-actor-tools.ts:19`/`:43`。
- 测试入口：`apps/zcode-cli/packages/core/scripts/test-history-tool.mjs:249`（T-H1）、`:373`（T-H6）、`:518`（T-H7）、`:650`（T-H8）、`:768`/`:870`/`:992`（T-H9）、`:1107`/`:1272`（T-H10）、`:1438`（T-H11）、`:1608`（T-H12）、`:1719`（T-H13）、`:1766`（T-H15）。
- 读代码顺序：`tool/types.ts` 的 `ToolEntry` → `read-session-context.ts`（对齐基线）→ `handlers/history.ts` → `session-context/history-search.ts` → 测试脚本。
- 易踩的坑：handler 的 `formatModelContent` 先读 `recalledGrepLineNumbers(output)` 再 `HistoryOutputSchema.parse`，依赖输出对象身份传递 `-n` 选择（WeakMap），不要在调用前先 clone/parse 输出；`/self` 仅在 `context.sessionId` 存在时传给 `HistorySearchOptions`，否则返回 not_found；测试中 `runHistory` 用 `Object.defineProperty(context, "model", { get() { throw } })` 守卫不触碰模型；T-H15 直接导入 adapters 源码，不依赖 dist 构建产物。

## 修复记录

- 第 1 轮修复：用 `apps/zcode-cli` 的 oxfmt（0.47.0）重新格式化 `apps/zcode-cli/packages/core/src/tool/scheduler.ts` 与 `apps/zcode-cli/packages/core/scripts/test-history-tool.mjs`，仅换行/缩进变化，无逻辑与断言改动；修复「格式（apps/zcode-cli 改动文件 oxfmt）」失败。
- 复核：工作流同一格式检查命令输出 `All matched files use the correct format.`；`core` 的 `tsc --noEmit -p .` 通过；core 五个 history 相关测试脚本（含本文件）43/43 通过。
- 第 2 轮修复：将 `apps/zcode-cli/packages/core/scripts/test-history-tool.mjs:1801` 的 T-H15 动态导入从 `../../adapters/dist/storage/session-store/sqlite-session-store.js` 改为源码 `../../adapters/src/storage/session-store/sqlite-session-store.ts`（与 `bootstrap/scripts/test-cold-open-window.mjs:78` 同惯例），并附一句中文说明；`dist/` 被 `apps/zcode-cli/.gitignore` 忽略且根 `test:v4-perf` 的构建步骤排在 `test:history-tool` 之后，改走源码后干净检出不再依赖预构建产物，adapters/src 改动也即时生效。同步修正本文件第 6 段「T-H15 依赖 adapters dist 已构建」的过时描述。
- 复核：`apps/zcode-cli/packages/core` 下 `node D:/Dev/Js/oh-my-zcode/node_modules/tsx/dist/cli.mjs --test scripts/test-history-tool.mjs` 14/14 通过；`apps/zcode-cli` 下 `node D:/Dev/Js/oh-my-zcode/node_modules/oxfmt/bin/oxfmt --check packages/core/scripts/test-history-tool.mjs` 输出 `All matched files use the correct format.`；改动文件 CRLF=0。
