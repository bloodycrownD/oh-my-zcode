---
date: 2026-12-20
---

# 五级压缩流程（上下文压缩 v2）技术规格（SPEC）

> 本 SPEC 是上下文压缩的下一次独立需求迭代；前置实现与历史记录保留在 `docs/iterations/context-compression/spec.md`（阶段三），本次不修改前置 SPEC。本 SPEC 与其冲突处（特别是「不做摘要、不调用模型」「两级流程」「按回合保护」以及旧配置表）以本 SPEC 为准。

## 需求来源与设计目标

- 需求来源：用户口述（2026-12-20 对话，记录于 `docs/apm/memory/20261219-context-compression.md`）；无独立 `prd.md`。
- 前置规格与实现：`docs/iterations/context-compression/spec.md`（阶段三）及 `beta/context-compression` 分支（HEAD `2e227b5c`）；本迭代独立建 spec，不改前置迭代文档。
- 目标：在现有程序化压缩基础上改为**五级递进流程**：步骤 1 工具字段截断 + 移除保护区外 reasoning；步骤 2 成对移除保护区外工具调用/结果并用合成 user 占位；步骤 3 保护区外 user/assistant 可见文本按 1500 字符截断并附 History 路径，按老到新循环到达基线即停；步骤 4 可开关的 AGENT 总结阶段（按聚合 token 默认 50k 分批、逐批无工具摘要模型请求，达到基线即停）；步骤 5 消息截断**无条件**兜底（无开关）。（2026-12-28 修订：步骤 1 与步骤 2 合并为一个激进的轻量步骤，步骤 2 的编号保留但不再单独存在，见「触发与流水线顺序」。）
- 明确取代：
  - T-C12 及旧非目标「任何情况下都不为压缩发起模型请求」：默认配置（AGENT 总结关闭）下仍成立；开启后步骤 4 会调用摘要模型。
  - 旧两级流程与旧「按回合保护」描述：保护区按消息统一口径（见下）。
  - 旧 `microcompact` 的 `protectedStartIndex` 按投影消息计数的口径（与第二级条目口径不一致，本次统一）。
- 非目标：不恢复上游 `compact-active` 整套摘要编排与旧摘要自动压缩；不做多策略并存；不改 History 权限边界；步骤 5 不提供用户开关；不把 AGENT 总结模型作为独立设置项（复用当前会话模型）。

## 总体方案

### 数据所有权与写入原则

- 所有者不变：`sessionStore` 持有持久化活跃消息；`runtime.messageHistory` 持有当前运行条目；`turnRequestState.entries` 持有本轮请求条目；`contextCompression` 配置由桌面 `setting.json` → 运行时偏好 → 子代理/工作流继承。
- 流水线在一份 copy-on-write 的运行条目列表上顺序执行步骤 1→5；步骤 1–3 为确定性纯变换写回运行历史（不修改 `sessionStore` 原始消息，与现有第一级一致；冷启动后若需要会按阈值重新执行）。
- 步骤 4 成功或步骤 5 兜底时，使用现有压缩边界持久化路径落盘隐藏的 `compact_summary` user 消息 + `compaction` part + `CompactBoundary` 事件，再经 `hydrateMessageHistoryFromSession` 冷恢复同一路径重建运行历史；原始消息始终保留在会话库中，History 可读。
- 步骤 1–3 的结果不落库；若后续步骤 4/5 落边界，边界重建后的保留段是会话库原文，下一次请求再次经过步骤 1–3 会恢复同样的运行态压缩。该语义与当前第一级「仅写回运行历史」一致，写入本 spec 作为已知行为。
- 所有变换必须幂等（各自带可识别标记）；同一输入两次执行不重复追加占位/路径；确定性纯函数不修改入参。

### 保护区统一口径

- **全五步共用一个保护区边界**：按运行时消息条目从末尾往前数最近 `protectedMessages` 条（默认 20，范围 1–200），只计 `role` 为 `user` / `assistant` / `tool` 的消息条目；不计 `system` 条目与 `RuntimeAttachmentEntry`；合成占位/摘要消息若作为普通 `user` 条目存在，在计数时跳过（仅计原始对话条目：`sourceMessageId` 非空或真实 user/assistant/tool 条目；具体判定在实现中集中在一个 helper）。
- 若保护区边界切入某个工具调用组（assistant 携带 `toolCalls` 与紧随其后的 `role:"tool"` 结果），**整组视为保护区**，不拆开、不删除组内任何工具调用或结果；必要时把保护起点前移到该 assistant 条目。
- 保护区在整个流水线开始时固定一次，五步共用同一保护起点（步骤 2 移除工具调用后索引会变，按原始条目身份/来源 ID 判定保护）。
- 旧第一级按 provider 投影消息计数、第二级按条目过滤计数，两处统一改为上述口径，并同步更新受影响测试（T-C3/T-C9 等）。

### 配置与设置

新增两个平铺字段到 `contextCompression`（桌面 `setting.json` 顶层对象，保持 `.strict()` 且新字段 optional 以兼容旧会话）：

| 字段 | 类型 | 默认 | 约束 | 说明 |
| --- | --- | --- | --- | --- |
| `agentSummaryEnabled` | boolean | `false` | 布尔；非法回落默认 | 设置面板「AGENT 总结」开关 |
| `agentSummaryAggregateTokens` | 整数 | `50000` | 1000–100000；非法回落到默认 | 设置面板「总结聚合 token 数」 |

- 现有字段保持不变：`compressThreshold`（默认 65%，用户设置 30%）、`baselineThreshold`（默认 30%，用户设置 10%）、`protectedMessages`（默认 20）、`fieldCapChars`（默认 1500）、`idleMinutes`（默认 60）；`fieldCapChars` 同时用于步骤 1 工具字段和步骤 3 user/assistant 文本截断。
- **消息截断兜底没有开关**：不增加 `messageTruncationEnabled` 之类字段；步骤 5 始终存在。
- 配置来源仍为桌面设置（`~/.omz/v2/setting.json` 的 `contextCompression`），经 `resolveContextCompression` 校验；运行中会话不热更新，新建会话生效；子代理 `resolveChildContextCompression` 复制父配置（平铺原始字段随 spread 继承，阈值对象继续深拷贝）；工作流继承链路透传。子代理/工作流的强制生效面见下节。
- 中英文文案同步更新：删除「全程不调用模型做摘要」的绝对表述，改为「默认不调用模型；开启 AGENT 总结后……」，并修正仍描述旧报错行为的保护区说明。

### 子代理与工作流生效范围（强制）

- 五级流水线只在 core runtime 的共享入口实现（`microcompactIfNeeded` → `compaction-pipeline.ts`、`runProgrammaticCompaction`），**不得按 `taskType` 或是否主会话分支**。Agent 子代理（`taskType: "subagent_child"`）、legacy/脚本工作流子运行时（`workflow_child`）、动态工作流 actor（`workflowActor`）都执行同一 `runRegularTurnLoop` 与 `runProgrammaticCompaction`，因此占用触发、提示过长恢复与可见时的 `/compact` 都执行步骤 1–5；闲置触发同样只做步骤 1；新增摘要阶段不设主会话门控。
- 配置继承（针对历史反复出现的漏接问题，逐条设防）：
  - **Agent 子代理**：`subagent.ts` 进程内构造 child runtime 时必须继续传 `resolveChildContextCompression(this.config)`（保留 84d0cb08 修复）；该函数对父 `contextCompression` 做独立副本，新增两个平铺字段随 spread 自动继承，阈值对象继续深拷贝；父无配置则子也无配置并沿用默认。禁止只复制阈值对象而漏掉 `agentSummaryEnabled` / `agentSummaryAggregateTokens`。
  - **工作流**：legacy/script workflow child（`workflow-facade.ts:createWorkflowChildRuntime`、`script-workflow-child-runtime.ts`）从 `deps.runtimeConfig` 展开继承 `contextCompression`；动态工作流 actor 经 driver 的 `deps.runtimeConfig` 同源继承；`configOverrides` 目前不覆盖压缩配置，不得在 actor 构造中剥离该字段。
  - **协议偏好链路**：`contextCompressionConfigSchema` 是 strict，新字段必须是 optional 字段并随 `runtimePreferences.contextCompression` 下发；`server-operations.ts` 的正常启动偏好与 `source.kind === "inherit"`（`source.parent.contextCompression`）两条链都要带全字段，且不得被序列化/校验裁掉。
  - 父会话配置必须在创建子会话时生效（与现有“新会话生效”一致）；子运行时自己的 `resolveContextCompression` 读取继承值，不能回落到默认 65%/30% 或默认关闭摘要。
- **摘要模型与工作流准入**：步骤 4 在子运行时内必须用 `createRuntimeModel(runtime, { selection: runtime.getSessionModelSelection() })` 构造摘要模型并复用恢复的 `runCompactSummaryModelRequest`；禁止直接调用 `modelFactory` / provider 绕过 runtime 模型包装，否则会漏掉子运行时的 `modelSelection` 与动态工作流 actor 的 `modelRequestAdmission`（每次模型请求的进程级准入闸门）。摘要请求不携带工具，仍使用当前子运行时自己的模型（子代理继承/覆盖模型、工作流配置模型），usage 记在子会话的 `querySource: "compact"`，不写入父会话或运行历史。
- **无 History 变体**：动态工作流 actor 等禁用 History 的子运行时，步骤 2/3/4 的提示与批次来源标签一律走无 History/无路径文案，不得向模型承诺不可用的 History 工具；有 History 工具的普通子代理则生成子会话自己的 canonical History 路径（按各自活跃分支），不要误用父会话路径。
- 验收必须包含**真实子运行时执行**，而不只是 `resolveChildContextCompression` 的 deepEqual：分别用测试构造的 Agent 子代理 runtime、legacy workflow child runtime 与 dwf actor runtime（或生产构造 helper）注入启用 AGENT 总结的父配置并触发超阈值，断言五级流程、摘要模型调用与兜底都在子运行时内发生，并断言摘要请求经过 runtime 模型准入与子模型选择。

### 触发与流水线顺序

- 总开关：`features.compact` 与 `config.compact?.enabled !== false` 与策略 `enabled`（沿用）。
- **占用触发**（校准后总估算 ≥ `compressThreshold`）：进入完整五级流水线。每步完成后重算估算，`<= baselineThreshold` 立即结束。
- **闲置触发**（`idleMinutes` 到达，且 `idleMinutes > 0`，且当前总估算未达到 `compressThreshold`）：**只执行步骤 1，随后立即结束**（不看基线、不执行步骤 3–5、不调用模型）。若同时达到占用阈值，占用触发优先，走完整流水线，避免大历史仅做步骤 1 后仍超窗。2026-12-28 起步骤 1 已并入原步骤 2 的成对移除（见下），闲置触发因此也会移除保护区外的旧工具记录；此前「闲置只截断字段、不移除工具记录」的口径（2026-12-19 拍板）由本次合并取代。
- **手动 `/compact`**：不看压缩阈值，强制进入完整流水线（步骤 1 强制生效；之后各步按基线判断）；时间线分隔行语义不变。
- **提示过长恢复**：最多两次尝试（沿用 `MAX_REACTIVE_PROGRAMMATIC_ATTEMPTS = 2`）。第一次强制完整流水线（含步骤 4，若开启）；仍失败时第二次跳过步骤 4、以 `dropAllRemovableTurns = true` 在步骤 5 截到保护区边缘后重试；仍失败才报错。
- **固定开销超限**：系统提示词 + 全部工具定义的校准估算超过 `baselineThreshold` 时，沿用现有错误（`context_compression_overhead_exceeded`，带 `*Estimate` 字段）。该检查必须在**任何步骤 4 摘要模型调用之前**执行，避免白耗模型请求；请求侧 `applyRequestSideContextCompression` 仍保留同一检查。
- **请求侧同步压缩** `applyRequestSideContextCompression`：不调用模型；保留固定开销检查、紧急 `dropAllRemovableTurns` 请求副本截断与提示注入；常规步骤 1–5 由异步流水线（`microcompactIfNeeded` / `programmatic-compaction`）负责。
- **校准**：流水线开始时从最近已提交 assistant 的 provider usage 计算一次 `TokenEstimateCalibration`，五步共用同一 scale；各步写回后继续用该 scale 重算，并在流水线结束/历史替换时 `invalidateAssistantTokenUsage`。步骤 4 摘要请求的 usage 不进入运行历史、不作为主会话校准锚点，单独以 `querySource: "compact"` 记录。
- **校准比例的合理区间与离群丢弃（2026-12-26 修复）**：比例只在分子分母对应同一份内容时成立。服务商在自己服务器上执行内置工具时，会把内部多轮循环的 token 一并计入 `inputTokens`，而请求内容本身没有变，比例随即失真（实测某会话一次请求的 inputTokens 从约 3.3 万涨到 15.7 万，比例被放大到 3.23；同一用户其余 51 个会话的比例都落在 0.77–0.92）。新鲜锚点算出的比例超出 `[TOKEN_CALIBRATION_SCALE_MIN, TOKEN_CALIBRATION_SCALE_MAX]`（`[0.34, 1.5]`）时整份丢弃：本次估算退回缓存比例或本地估算，也不写入比例缓存；已持久化的缓存比例落在区间外同样不沿用，避免异常值在重启后继续生效。请求侧固定开销检查与触发判定共用这一规则。被丢弃时记一条 `context_token_calibration.anchor_rejected`（warn，带比例与区间）。区间只拦截明显异常；服务商侧只多执行一轮内置工具时的轻度放大仍可能落在区间内，精确的做法是不把这类响应用作锚点，本次未做。
- **重水合与 rewind 校准（2026-12-21 修复）**：`hydrateMessageHistoryFromSession` 从持久化消息重建运行时（resume、懒历史闸门、rewind、压缩边界重建）时，持久化 assistant 的 provider usage 对应的是当时实际请求前缀；重水合可能恢复未压缩原始历史或按 rewind 切分支，前缀已不同，**不得**继续作为 `TokenEstimateCalibration` 锚点。水合保留 assistant 条目形状但将运行时 `tokens` 清零（`invalidateRuntimeTokenUsage`），原始持久化消息的 `tokens` 不改写；下一次 provider 响应再重新建立锚点。rewind 重建同时清空 `lastAssistantCompletedAtMs`，避免把用户主动回滚后的首轮误判为闲置而只走步骤 1。rewind 后按当前配置重新执行五级流水线即可，不要求与回滚前上下文完全一致；带 `session.revert` 时步骤 4 跳过、步骤 5 走运行时回退路径，下一次 rewind 重新计算。
- **日志与事件**：步骤 1 沿用 `MicrocompactBoundary` 事件（策略 `local_tool_io_truncate`，不新增契约字段；reasoning 移除统计记日志）；步骤 2/3/4 记 `info/warn` 级 `core.runtime` 日志（事件名含 `compact.tools_removed`、`compact.text_truncated`、`compact.agent_summary.*`）；步骤 4/5 持久化沿用 `CompactBoundary` 与现有 `/compact` 时间线分隔行，不新增 UI 事件类型。

### 步骤 1：成对移除保护区外工具调用/结果 + 移除保护区外 reasoning（2026-12-28 合并）

原步骤 1（工具字段截断）与原步骤 2（成对移除工具记录）合并为一个激进的轻量步骤：先成对移除，再对剩下无法移除的工具组截断字段。只改运行历史，不落库；所有触发（占用、闲置、手动、提示过长恢复、步骤 5 重建后的重跑）都执行本步，不再受初始阈值门控。

- **成对移除**（`remove-old-tools.ts`）：保护区外助手条目的 `toolCalls` 及其对应 `role:"tool"` 结果条目按 `toolCallId` 成对移除；任一侧在保护区内则整组保留（保护区优先，不拆对）。assistant 移除后为空（无文本、无媒体、无剩余工具调用）则整条移除。每个连续被移除区段前插一条合成 user 占位（`systemReminderAttachmentEntry("context_compression", ...)`，不新建 `role:"system"` 消息）；有 `History` 工具时文案为「较早的工具调用记录已移除，更多内容请使用 History 工具读取原文」，否则为无 History 文案；占位带幂等标记 `[工具记录已移除`。
- **移除 reasoning**：保护区外 assistant 消息 `content` 中的所有 `type === "reasoning"` 块整块移除（不截文本、不改签名/`providerOptions`）；保护区内的 reasoning 与当前工具循环原样保留。移除后内容为空且无 `toolCalls` 的 assistant 条目整条移除。
- **字段截断在流水线内不再产生改动**：保护区起点会把「调用在外、结果在内」的工具组整组拉进保护区，所以成对移除之后保护区外不再剩任何工具记录，保护区内的条目又原样保留；`maybeLocalMicrocompactRuntimeEntries` 仍在这之后调用，但只承担 reasoning 移除与 `MicrocompactBoundary` 事件，其字段截断分支（`fieldCapChars` 对工具入参/结果）成为防御性代码。`fieldCapChars` 仍用于步骤 3 的文本截断。`/compact` 的展示文案不再输出计数为 0 的「已截断 0 处工具结果」。
- 事件与日志：字段截断或 reasoning 移除产生节省时沿用 `MicrocompactBoundary` 事件（策略 `local_tool_io_truncate`）与 `compact.micro.applied` 日志；成对移除记 `compact.tools_removed`（info）。`level1Applied` 表示本步整体（成对移除或字段截断/reasoning 移除任一）是否生效，请求侧据此追加「消息被压缩」提示。- 写回：只修改运行条目副本并同步 `messageHistory` / `turnRequestState.entries`；不修改会话库，原文始终可由 History 读取。

### 步骤 2：（已并入步骤 1，编号保留）

2026-12-28 起本步不再单独存在：成对移除在步骤 1 内无条件执行，不再等步骤 1 后仍超 `baselineThreshold` 才触发。占位文案、位置（连续区段最前、不落入剩余工具组中间）、成对与跨保护区规则见步骤 1。保留编号是为了步骤 3–5、T-V 用例与日志事件名不动。

### 步骤 3：保护区外 user/assistant 文本截断 + History 路径

- 仅当步骤 1 后仍 `> baselineThreshold` 时执行。
- 范围：保护区外的真实 user/assistant 消息条目中的可见文本（`type === "text"` 块）；跳过 `system`、附件条目、工具条目、合成提醒/占位、`compact_summary` 摘要消息及其他非原始对话条目。
- 每条消息累计可见文本超过 `fieldCapChars`（默认 1500 字符）时：保留前 `fieldCapChars` 字符及非文本内容块（图片/文件等按原顺序保留），其余文本移除，并追加截断提示后缀：
  - 有 History 工具且能解析来源消息路径：`\n[消息文本已截断：原长 N 字符，更多内容请使用 History 工具读取 <path>]`
  - 无 History 工具或无法解析路径：`\n[消息文本已截断：原长 N 字符，更多内容不在上下文中]`
  - 幂等标记 `[消息文本已截断`：已含标记的消息不再重复截断。
- **History 路径解析**：
  - 在 `RuntimeMessageEntry` 上增加非持久化可选字段 `sourceMessageId?: MessageId`（不进入 provider 投影/持久化）：
    - `session-history-hydrator` 水合持久化消息时使用原始消息 `info.id` 写入；
    - 新创建真实 user/assistant 消息并分配/持有消息 ID 时同步带入（`turn.ts`、`steering.ts`、`turn-model-step.ts`、`turn-tools.ts` 等创建/持久化路径）；
    - 附件、system 与纯合成条目保持无 `sourceMessageId`。
  - 新增 `session-context/history-message-path.ts`（或复用 `history-directory.ts` 的可见消息列表并导出 helper）：按作为权威的 History 可见消息口径（活跃分支、过滤 `model-only` 的 user）建立 `messageId → 四位序号 + role` 映射；路径使用与 History 工具相同的 canonical 路径（主会话 `/sessions/<sessionId>/messages/NNNN.<role>.md`，子会话按 History 树的对应路径；不要手写字符串绕过 `history-path.ts`）。读取路径指向会话库中的**原文**，不是运行时截断后的文本。
  - 若 `sourceMessageId` 不存在、消息未落库、带有分支回退/无法解析（如无 sessionStore 的纯运行时、session.revert）或没有 History 工具，返回无路径变体。
- **循环**：从最老的符合条件消息开始依次截断；每截断一条后按流水线校准 scale 重算总估算，`<= baselineThreshold` 立即停止；否则继续下一条；没有更多可截文本时进入步骤 4。每次截断必须让估算严格下降（跳过无需截断/已标记的消息），设置循环上限防护，防止不收敛。
- 只修改运行条目，不修改会话库原文；步骤 2 已移除工具后只剩 user/assistant 文本，其他附件与前缀不动。

### 步骤 4：AGENT 总结（可开关，默认关闭）

- 触发：`agentSummaryEnabled === true`，步骤 3 后仍 `> baselineThreshold`，且存在至少一条可总结的保护区外**新原始** user/assistant 文本条目（只有上一轮摘要不算）；关闭时不进入本步，直接进入步骤 5。
- **可总结候选**：保护区外的原始 user/assistant 消息（步骤 3 后文本已 ≤1500 字符），以及当前活跃的上一轮 `compact_summary` 摘要消息本身；排除 system/附件/工具/其他合成占位。上一轮摘要带 `origin=compact_summary` 并排在候选最前，随新候选一起总结进新摘要，避免旧摘要成为死摘要或旧原文被重复总结；若保护区外没有新的原始候选则跳过本步（不单独重复总结旧摘要）。按持久化/运行顺序从老到新，原始候选携带其 `sourceMessageId`（有则附 History 路径，无则标记 `path=<none>`）。
- **分批**：
  - 估算口径：复用流水线的 `tokenCalibration`（最近一次 provider usage 校准的 scale），对每条候选可见文本的本地 `estimateTokens` 结果用 `scaleLocalTokens` 折算（不叠加工具定义固定开销）；无校准比例时等价于本地中文感知字符估算（中文按 2 字符/token）。按从老到新贪心聚合成批，使每批 token 和 ≤ `agentSummaryAggregateTokens`（默认 50000）；单条超过批次上限时单独成批（步骤 3 已限长，通常不会发生）。
  - 不跨保护区、不把不同消息拼到同一批次字段之外；批次按顺序串行处理（不并发），以支持达到基线提前停止与确定性。
- **模型请求**：
  - **无工具**：请求 `tools: []`（不传主会话工具、不传 MCP、不传旧 `compactTools`）；不携带主会话 system prompt，只使用固定的摘要 system 提示词 + 本批 user 内容。内容逐条标记来源：`#<batchIndex> role=<user|assistant> history=<path|none>\n<text>`，上一轮摘要额外带 `kind=prior_summary`。
  - 摘要提示词：要求纯文本、同源语言、保留用户意图/关键决策/文件路径/错误与修复/当前状态/待办；禁止分析标签（不要 `<analysis>`/`<summary>`）、不要伪造工具调用；精简至约 350–500 tokens（50k 批），输出硬上限由请求 `maxOutputTokens = 1024` 控制；直接取 `result.text.trim()` 作为批次摘要，不再使用旧 `formatCompactSummary` 的 XML 标签解析。
  - 复用 git 历史 `41aff443^` 的 `runtime/methods/compact-summary-model-request.ts` 骨架（裁剪为上述无工具/纯文本行为）：流式优先、提交前流失败降级非流式；保留 `runWithModelInvocationContext`/`modelRequestSessionType`/`statusSink`/取消传播/超窗与媒体错误分类；`abortSignal` 传入并尊重 turn 取消；若仍有工具调用或空文本则视为本批失败。
  - 模型：使用当前会话模型选择（`getSessionModelSelection` + `createRuntimeModel`，不新增独立模型设置）；每条批次请求的 usage 用 `recordModelUsageFact` 记录，`querySource: "compact"` 且 `logicalRequestId` 独立；不写入运行历史，不作为 `resolveTokenEstimateCalibration` 的锚点。
- **循环与停止**：
  - 从最老批次开始逐批请求；每批成功后在“工作估算”中用该批摘要文本替换该批原文（同时把摘要作为局部片段累计），按流水线校准 scale 重算总估算；`<= baselineThreshold` 停止，不再请求后续批次。
  - 若全部候选批都处理完仍 `> baselineThreshold`：认为已到保护区边缘，**接受略超并发送**，不再删除已生成的摘要（等价于步骤 5 保护区边缘规则）。
  - 单次流水线最多 `MAX_AGENT_SUMMARY_BATCHES = 64` 批；达到上限仍未到基线则**放弃本次摘要阶段**（丢弃全部未提交摘要，记 warn 日志），继续进入步骤 5 兜底。
  - 任一批失败（模型错误、超时、空输出、出现工具调用、解析失败、取消以外的异常）：停止摘要阶段，丢弃未提交的部分摘要，不写任何摘要消息/边界，记 warn 日志后继续步骤 5；用户/轮次中止（`abortSignal` 取消）直接向上传播取消，不降级。
- **摘要合并与持久化**（至少成功一批且准备提交时）：
  - 将各批摘要按批拼接成**一条**隐藏 `user` 消息正文（带每批来源范围标签与 History 路径，如 `### 批次 1（0001.user.md – 0008.assistant.md）\n...`）；若没有路径则只写序号/范围。单条消息保持 `semantics.kind = "compact_summary"`、`uiVisibility: "hidden"`、`providerVisibility: "visible"`、`transcriptVisibility: "hidden"`、`summary.title = "Compact summary"`。
  - 复用/扩展现有 `compact-truncation.ts` 的边界落库形状（不要恢复 `compact-active` 或旧 `persistCompactSummary` 的整套流程）：写一条 `text` part（摘要正文）+ 一条 `compaction` part（`compactBoundary`，`summarySource: "model"`、`summaryMessageIds: [新摘要消息 id]`、`summarizedMessageCount` 为本轮摘要覆盖的消息数、`lastSummarizedMessageId` 为最后被摘要的原始消息持久化 id；若本轮只处理了旧摘要则省略该字段并保留全部活跃原始消息、`keptMessageCount` 与 `preservedSegment` 指向边界后的保留段（未摘要旧消息+保护区）、pre/post/truePost token 估算、trigger/phase/reason 沿用当前触发）；
  - 追加 `CompactBoundary` 事件，按 `hydrateMessageHistoryFromSession` 同路径重建运行历史并清 `readFileState`/更新 `latestConversationMessageId`；写入失败时按旧摘要落库的 best-effort 清理本次新建消息/part（`removeRuntimePersistenceMessagesBestEffort` 等价实现）后继续步骤 5。
  - 原始消息一条不删；`History` 仍读取原文；摘要消息带 `metadata.source = "compact_summary"`，不参与步骤 1–3 的再次截断，只在步骤 4 以 `kind=prior_summary` 与新候选合并成新摘要；新边界落盘后旧摘要被替换，不会重复总结旧原文，也不会留下无法回收的死摘要。
- 复用边界：摘要复用现有 `CompactBoundaryPayload` 字段，**不新增契约字段**（`summarySource: "model"` 已存在）；一次压缩写一条摘要消息（多批摘要合并为一条消息），因此现有 `summaryMessageIds` 单元素即可。若未来改成每批一条消息，才需要扩展 hydration 多摘要支持。
- 默认关闭的原因：默认行为与现有纯程序化压缩一致、不产生额外模型调用与延迟；开启后仅在步骤 3 后仍超基线才调用。少于 1 批（无可总结候选）不调用模型。

### 步骤 5：消息截断（无条件最终兜底，无开关）

- 没有配置项可关闭，始终作为兜底存在；仅在以下情况触发：
  - AGENT 总结关闭；或
  - AGENT 总结无候选/失败/达到 64 批上限被放弃；或
  - 步骤 3 后仍超基线且步骤 4 未实际提交摘要；
  - 提示过长恢复第二次尝试的强制 `dropAllRemovableTurns`（跳过步骤 4）。
- 复用当前消息级截断实现（`dropOldestTurnsForRequest` / `truncateOldestTurns`）：
  - 以持久化活跃消息为权威选保留段（`loadPersistedCut`），如需与请求侧一致，统一按消息粒度并保持截断点不落在工具结果上（现有不一致点见风险）；保留区不得动。
  - 从最老可删除消息开始删到 `<= baselineThreshold` 或到达保护区边缘；到保护区边缘仍超基线时**照常发送、接受略超**（不报错）。
  - 持久化路径：写隐藏 `compact_summary` 通知消息 + `compaction` 边界 part + `CompactBoundary` 事件，按冷恢复同路径重建；其正文为「消息被截断，更多消息请调用 History 恢复」（无 History 用现有无 History 文案），不重复插提示。无 `sessionStore` 或 `session.revert` 会话退回运行条目截断并插运行时提示（沿用现状）。
  - 请求侧 `applyRequestSideContextCompression` 保留固定开销检查；`dropAllRemovableTurns === true` 时仍可在请求副本上兜底截断，避免同步路径失效。
- 步骤 4 已成功提交摘要且所有可总结批次处理完仍超基线时，不再执行步骤 5（视为保护区边缘，接受略超，避免删掉已生成摘要）；步骤 4 达到批次数上限/失败则其未提交摘要按未生效处理，继续步骤 5。

### 提示与可恢复性语义汇总

- 步骤 1：保留现有请求末提示「消息被压缩，需要调用 History 工具恢复记忆」（无 History 变体）。
- 步骤 2：被移除工具区段处合成 user 提醒：「较早的工具调用记录已移除，更多内容请使用 History 工具读取原文」（无 History 变体）。
- 步骤 3：被截断消息尾部内联提示 + History 路径：「消息文本已截断：原长 N 字符，更多内容请使用 History 工具读取 <path>」（无路径无 History 变体）。
- 步骤 4：摘要消息内每批带原文范围/History 路径；摘要正文本身可见于 provider、UI 隐藏、transcript 隐藏；原消息在 History 中可恢复。
- 步骤 5：边界通知「消息被截断，更多消息请调用 History 恢复」（无 History 变体）。
- 所有 `hasHistoryTool === false` 场景（工作流 actor、无 History 的子代理）继续使用无 History 文案/不生成路径，不改变工具白名单/禁用规则。

## 最终项目结构（本次迭代涉及）

```
apps/zcode-cli/packages/core/src/compact/
  microcompact.ts                    # 步骤 1：工具字段截断 + 保护区外 reasoning 移除（可再拆 reasoning helper）
  remove-old-tools.ts                # 新增：步骤 2 纯函数（成对移除工具调用/结果 + 合成占位）
  truncate-old-text.ts               # 新增：步骤 3 纯函数（1500 字符文本截断 + History 路径后缀 + 幂等）
  agent-summary-plan.ts              # 新增：步骤 4 候选筛选与聚合 token 分批（贪心、老→新）
  agent-summary-prompt.ts            # 新增：步骤 4 system/user 提示词与纯文本输出校验
  agent-summary.ts                   # 新增：步骤 4 分批循环编排、合并摘要、统计与失败策略
  drop-oldest-turns.ts               # 复用：步骤 5 请求侧消息级截断；复用估算/提示 helper
  context-compression-policy.ts      # 扩展：agentSummaryEnabled / agentSummaryAggregateTokens 默认与校验
  manual.ts                          # 复用：紧凑估算/边界类型；不再承载摘要式路径
apps/zcode-cli/packages/core/src/runtime/methods/
  compaction-pipeline.ts             # 新增：五级流水线编排、触发分支（占用/手动/闲置只步骤1/超长恢复）
  microcompact.ts                    # 接入流水线；闲置触发仅步骤1；移除 TokenPressure 单一门控
  programmatic-compaction.ts         # /compact 与提示过长恢复接入流水线；displayText/统计更新
  compact-summary-model-request.ts   # 从 41aff443^ 恢复骨架并裁剪：无工具、纯文本、batch 级 usage
  compact-truncation.ts              # 保留步骤5；导出共享边界落库 helper（摘要复用）
  compact-persistence.ts             # 保持边界/时间线持久化；新增摘要失败清理复用
  context-compression.ts             # 固定开销检查；请求侧同步兜底（无模型调用）
  compact.ts                         # 手动/恢复编排与时间线统计；摘要失败降级语义
apps/zcode-cli/packages/core/src/runtime/helpers/compact.ts   # 运行条目写回扩展（reasoning/文本映射）
apps/zcode-cli/packages/core/src/runtime/helpers/runtime-reminders.ts # 复用合成提醒入口（如需要）
apps/zcode-cli/packages/core/src/agent/message-history.ts      # RuntimeMessageEntry 增加 sourceMessageId（非持久化）
apps/zcode-cli/packages/core/src/agent/session-history-hydrator.ts # 水合时写入 sourceMessageId
apps/zcode-cli/packages/core/src/runtime/methods/{turn,steering,turn-model-step,turn-tools}.ts # 新消息带入 sourceMessageId
apps/zcode-cli/packages/core/src/session-context/history-message-path.ts # 新增：messageId→活跃分支 History 路径解析
apps/zcode-cli/packages/contracts/src/compact/index.ts         # 扩展 ContextCompressionPolicy/UserConfig/默认值/limits
packages/shared/src/validationAppSettings.ts                   # strict schema 增加 optional 两字段
apps/zcode-cli/packages/services/src/node.ts / bootstrap 运行时偏好透传 # 自动随对象透传，补校验测试
packages/ui/src/settings/contextCompressionForm.ts             # 表单字段、默认值、映射与数字校验
packages/ui/src/settings/ContextCompressionSection.tsx         # 「AGENT 总结」开关 + 「总结聚合 token 数」输入
packages/ui/src/i18n/locales/{zh-CN,en-US}.ts                  # 新文案 + 修正旧“不调用模型”/保护区说明
apps/zcode-cli/packages/core/scripts/test-context-compression.mjs # 重写/扩充回归
apps/zcode-cli/packages/core/scripts/test-agent-summary.mjs    # 新增（或并入上述脚本）摘要与流水线测试
packages/ui/test/contextCompressionForm.test.ts / contextCompressionUi.test.ts # 更新
```

恢复/参考边界：
- 只复用 `41aff443^` 的 `runtime/methods/compact-summary-model-request.ts` 传输/流式骨架与少量 `compact-active-helpers.ts` 的超窗/空结果判断思路；**不恢复** `compact-active.ts`、`compact-selection.ts`、`compact-preservation.ts`、旧 prompt（`compact/prompt.ts`）与旧测试断言。
- 当前代码已含 `compact-timeline-event.ts`，不要重复恢复旧 `persistCompactTimelineEvent`；`compactBoundaryPayloadSchema` 无需扩展即可记录摘要（`summarySource: "model"` 已有）。
- 新模块遵循 core 单文件 400 有效行限制，必要时拆 helper，不再把逻辑堆入已接近上限的 `microcompact.ts`/`compact-truncation.ts`。

## 变更点清单（文件级）

| 文件/模块 | 改动 |
| --- | --- |
| `contracts/src/compact/index.ts` | `ContextCompressionPolicy`/`ContextCompressionUserConfig` 增加 `agentSummaryEnabled`/`agentSummaryAggregateTokens`，默认 false/50000，limits 1000–100000；不新增步骤 5 开关；同步校验函数。 |
| `packages/shared/src/validationAppSettings.ts` | `contextCompressionConfigSchema`（strict）增加 optional 两字段，保持旧配置合法；保存整对象时表单必须回填/保留新字段。 |
| `core/src/compact/context-compression-policy.ts` | 解析与回落新字段；确保新字段通过 `resolveContextCompression` 输出。 |
| `core/src/compact/microcompact.ts` | 统一步骤 1 保护区口径为运行时条目（忽略附件/system、工具组整体保护）；移除保护区外 reasoning 块；无工具候选/仅 reasoning 时仍可生效；保留工具截断幂等逻辑与 payload 兼容。 |
| `core/src/runtime/helpers/compact.ts` | 映射回写扩展到 reasoning 移除与条目删除，保留 copy-on-write、工具配对与 context prefix。 |
| `core/src/compact/remove-old-tools.ts`（新） | 步骤 2 纯函数：识别保护区外工具调用与结果、成对移除、空 assistant 清理、合成 user 占位、History/无 History 文案、幂等。 |
| `core/src/compact/truncate-old-text.ts`（新） | 步骤 3 纯函数：可见文本 1500 字符截断、History 路径后缀/无路径变体、幂等标记、严格下降保证。 |
| `core/src/session-context/history-message-path.ts`（新） | 复用 History 活跃分支可见消息口径解析 `messageId → canonical path`；导出给压缩/History 共用。 |
| `core/src/agent/message-history.ts`、`session-history-hydrator.ts`、`turn*.ts` 等 | `RuntimeMessageEntry.sourceMessageId` 定义、水合与新建消息传递；不进入序列化/provider。 |
| `core/src/compact/agent-summary-plan.ts`（新） | 候选过滤、本地估算、聚合 token 贪心分批、批数上限/路径标记。 |
| `core/src/compact/agent-summary-prompt.ts`（新） | 无工具摘要 system 提示词、批次用户内容封装、纯文本非空/工具调用校验。 |
| `core/src/compact/agent-summary.ts`（新） | 逐批调用编排、累计摘要、基线重算、失败/取消/64 批上限、合并摘要正文与来源标签。 |
| `core/src/runtime/methods/compact-summary-model-request.ts`（恢复裁剪） | 从 `41aff443^` 恢复：流式优先→非流式回退、取消/超窗/媒体错误分类、边界事件；适配无工具 `tools: []`、纯文本输出、批次 usage 记账（`querySource: "compact"`、独立 logicalRequestId）。 |
| `core/src/runtime/methods/compaction-pipeline.ts`（新） | 统一五级流水线：计算保护边界/估算/校准一次；占用/手动/超长恢复执行全梯级，闲置只执行步骤 1；每步后重算并在 `<= baselineThreshold` 停止；固定开销先检查；接入步骤 4/5 落库；所有 taskType 共用，不设主会话门控。 |
| `core/src/runtime/methods/subagent.ts`、`bootstrap/src/app/{workflow-facade,script-workflow-child-runtime,dynamic-workflow-run-launch}.ts`、`bootstrap/src/zcode-protocol/server-operations.ts` | 配置继承保持现状（平铺字段随继承对象透传），但必须回归验证新字段：子代理 `resolveChildContextCompression`、工作流 `deps.runtimeConfig` 展开、协议 strict schema 与 startup `inherit` 分支；新增真实子运行时触发断言；摘要模型经 `createRuntimeModel` 保留 `modelSelection`/`modelRequestAdmission`。 |
| `core/src/runtime/methods/microcompact.ts` | 用统一流水线替换当前“步骤1 + 仅 TokenPressure 做第二级”；保留闲置只步骤1；同步更新事件/日志/统计。 |
| `core/src/runtime/methods/programmatic-compaction.ts`、`compact.ts` | `/compact`、提示过长两次恢复接入流水线；摘要开启/失败分支；手动时间线仍只显示分隔行；`projectNextRequestTokens` 反映新流程估算。 |
| `core/src/runtime/methods/compact-truncation.ts` | 步骤 5 保持为无条件兜底；抽取/扩展边界持久化 helper 支持摘要正文 + 摘要边界；核对 `loadPersistedCut` 与消息级一致性和保护区统一口径。 |
| `core/src/runtime/methods/context-compression.ts` | 固定开销检查保留；请求侧只做同步兜底/应急 dropAll，不调用模型；更新提示注入与日志。 |
| `packages/ui/src/settings/contextCompressionForm.ts`、`ContextCompressionSection.tsx` | 新增开关与聚合 token 输入（默认 50k、范围校验、非法不写盘、自动保存整对象回填）；不改步骤 5 开关。 |
| `packages/ui/src/i18n/locales/zh-CN.ts`、`en-US.ts` | 新设置项/说明、摘要调用说明、保护区/兜底说明更新；中英文键一致。 |
| 测试脚本与包脚本 | 更新 `core/scripts/test-context-compression.mjs` 受影响的旧断言（T-C3/4/9/12/13/14/16 等），新增摘要/路径/配置/持久化测试并登记 `core/package.json` 与根回归链。 |

## 详细实现步骤

在 `beta/context-compression` 分支实施；开始前打回滚标签 `rollback/before-five-stage-compression`（建议）。

- Step 14 — phase-config — blocking: yes — qa: auto：扩展 `ContextCompressionPolicy`/`ContextCompressionUserConfig`/默认值/limits 与 `resolveContextCompression`，增加 `agentSummaryEnabled`（默认 false）与 `agentSummaryAggregateTokens`（默认 50000，1000–100000）；更新 `validationAppSettings.ts` strict schema 为 optional 字段；补 core 解析与 shared schema 测试（T-V1）。
- Step 15 — phase-provenance — blocking: yes — qa: auto：为 `RuntimeMessageEntry` 增加非持久化 `sourceMessageId`，覆盖水合与新建 user/assistant 消息路径；新增 `history-message-path.ts`，复用 History 活跃分支可见列表解析 canonical 路径，覆盖无路径/无 History/分支回退分支（T-V2）。
- Step 16 — phase-stage1 — blocking: yes — qa: auto：统一保护区口径（运行时条目计数 + 工具组整体保护）；扩展 `compact/microcompact.ts` 与 `runtime/helpers/compact.ts` 移除保护区外 reasoning 块、处理空 assistant、调整候选/最小节省判断与回写映射；保留工具字段截断；更新现有第一级测试并新增 reasoning 用例（T-V3）。
- Step 17 — phase-stage23 — blocking: yes — qa: auto：实现 `remove-old-tools.ts`（成对移除保护区外工具调用/结果、合成 user 占位、跨保护区成组保留、幂等）与 `truncate-old-text.ts`（1500 字符文本截断、History/no-History 后缀、老→新循环/严格下降）；接入运行时写回与提示（T-V4、T-V5）。
- Step 18 — phase-pipeline — blocking: yes — qa: auto：新增 `compaction-pipeline.ts` 统一编排五级；实现触发语义（占用/手动/超长恢复全梯级，闲置仅步骤1）、固定开销前置检查、一次性校准复用、每步重算与基线即停、日志与统计；将 `microcompactIfNeeded`/`runProgrammaticCompaction`/`executeManualCompact` 接入；移除自动路径第二级 `TokenPressure` 单一门控（T-V6、T-V9）。
- Step 19 — phase-agent-summary — blocking: yes — qa: auto：从 `41aff443^` 恢复并裁剪 `compact-summary-model-request.ts`（无工具、纯文本、流式回退、取消/错误分类、批次 usage 独立记录）；摘要模型必须经 `createRuntimeModel(runtime, { selection: runtime.getSessionModelSelection() })` 构造以保留子运行时模型选择与 `modelRequestAdmission`；实现分批规划（聚合 token 默认 50000、串行、最多 64 批）、摘要提示词、逐批循环、失败丢弃与降级、摘要合并与边界/隐藏 `compact_summary` 消息持久化/冷恢复、原消息保留与幂等跳过（T-V7、T-V8）。
- Step 20 — phase-fallback — blocking: yes — qa: auto：将步骤 5 接入为无条件最终兜底（无开关）：摘要关闭/失败/上限放弃时执行；保留现有消息级截断与边界冷恢复；保护区边缘接受略超；处理摘要成功已耗尽全部批次仍超基线时不删摘要；提示过长恢复第二次走强制截断；核对/修正 `loadPersistedCut` 与消息粒度、保护区口径（T-V9）。
- Step 21 — phase-ui — blocking: yes — qa: auto：设置面板新增「AGENT 总结」开关与「总结聚合 token 数」输入（默认关闭/50000、禁用/展示规则按现有表单风格、自动保存、非法值拦截、整对象保存不丢字段）；更新中英文文案（去掉“全程不调用模型”，修正保护区/兜底说明）；更新表单与 UI 纯函数测试（T-V10）。
- Step 22 — phase-tests — blocking: yes — qa: auto：重写/扩展 `test-context-compression.mjs`（更新 T-C 受影响断言，覆盖新保护区/步骤1-3/闲置只步骤1/手动/超长恢复/固定开销），新增 `test-agent-summary.mjs`（批处理、无工具请求、流式降级、取消/失败/上限、摘要持久化冷恢复、usage 隔离、History 路径）；同步注册 core `package.json` 与根回归链（T-V11）。
- Step 23 — phase-child-scope — blocking: yes — qa: auto：固定子代理/工作流生效面：Agent 子代理（`resolveChildContextCompression` 继承两个新字段 + 84d0cb08 传递）、legacy/script workflow child（`deps.runtimeConfig` 展开）、动态工作流 actor（driver `deps.runtimeConfig` 与 `modelRequestAdmission`）、协议 strict schema/startup inherit 全链；用真实子运行时构造触发五级流程与摘要请求，断言无 History actor 走无路径变体、子代理生成子会话自己的 History 路径（T-V13）。
- Step 24 — phase-gates — blocking: yes — qa: auto：运行并修复 core/contracts/shared/services/bootstrap/adapters/ui 相关测试、根与 agent 侧 typecheck、core 及改动包 lint、`node scripts/check-i18n-parity.mjs`、零残留门禁 `test-legacy-context-tool-removed.mjs`、根 `verified` 回归；确认无新增 lint/typecheck 告警（T-V11）。
- Step 25 — phase-realdevice — blocking: no — qa: manual_user：隔离桌面实例验收（独立 home/APPDATA/会话库）：设置页开关/聚合值读写、关闭时无摘要模型请求、开启时长会话触发 AGENT 总结并生成隐藏摘要 + 时间线/冷启动一致性、步骤 3 History 路径可用 History 读取原文、手动 `/compact`、提示过长恢复、子代理与工作流真实触发五级流程及 AGENT 总结，日志零错误；清理测试实例与临时数据（T-V12）。

## 测试策略

- 单元测试（纯函数）：
  - `remove-old-tools`：成对移除、跨保护区保留、占位位置、幂等、无 History 文案；
  - `truncate-old-text`：消息级 1500 字符截断、多个 text/media 块保留顺序、后缀格式、无路径/无 History 变体、循环与严格下降；
  - `agent-summary-plan`：50k 批次贪心切分、顺序、边界、排除项、最大 64 批；
  - `agent-summary-prompt/validation`：纯文本提示词、工具调用/空输出拒绝、批次标签与路径格式；
  - 配置解析/表单纯函数：新字段默认值、范围、非法回落、双语文案键一致。
- 集成/回归：
  - 扩展现有 `test-context-compression.mjs`（fake runtime/model/sessionStore）：五级流水线顺序、停止条件、闲置只步骤1、手动 `/compact`、提示过长两次恢复、固定开销前置报错、保护区跨工具组保护、步骤 1 reasoning 移除、步骤 2 工具移除与占位、步骤 3 文本截断与路径、步骤 4 摘要批处理与失败降级、步骤 5 无条件兜底、持久化边界冷恢复、原始消息保留、usage 校准隔离。
  - 配置/UI 测试：`validationAppSettings.ts` schema、services/bootstrap 透传、core resolver、`contextCompressionForm`/`ContextCompressionSection`、i18n parity。
  - 子代理/工作流生效测试（独立硬门槛，不能只测配置深拷贝）：Agent 子代理、legacy workflow child、script workflow child、dwf actor 四条真实构造路径各自从启用 AGENT 总结的父配置继承并实际触发步骤 1–5；摘要模型经 `createRuntimeModel` 携带子模型选择与 `modelRequestAdmission`；无 History actor 走无 History 文案且不出现父会话 History 路径。
  - 门禁命令：`pnpm --dir apps/zcode-cli/packages/core run test:context-compression`、新增摘要测试脚本、子代理/工作流继承测试、`pnpm typecheck`、`pnpm --dir apps/zcode-cli run typecheck`（或包级）、改动包 lint、`node scripts/check-i18n-parity.mjs`、`node apps/zcode-cli/packages/bootstrap/scripts/test-legacy-context-tool-removed.mjs`；根 `test:v4-perf` 相关链按仓库脚本执行。
  - 不把单测/CLI 测试冒充桌面验收；隔离桌面实例验收留作 `qa: manual_user`（Step 25）。

## 测试用例

- T-V1 — blocking: yes — 配置契约：`agentSummaryEnabled` 默认 false、`agentSummaryAggregateTokens` 默认 50000、范围 1000–100000，非法值回落；strict schema 接受缺省/新字段并保留旧配置；core/UI/contracts/shared/services 透传一致（Step 14/21/24）。
- T-V2 — blocking: yes — 来源 ID 与 History 路径：水合与新消息携带 `sourceMessageId`；路径解析与 History 可见 ordinal 一致、指向原文可读；无 ID/无 History/分支回退/合成条目返回无路径变体，不手写错误序号（Step 15）。
- T-V3 — blocking: yes — 步骤 1：保护区为最近 N 条运行时消息且工具组整体保护；保护区外 reasoning 整块移除（保留签名语义与保护区内 reasoning），空 assistant 清理；只有 reasoning 可移除时仍生效并写回；闲置触发只执行步骤 1（含成对移除）且不调用模型（Step 16/18）。
- T-V4 — blocking: yes — 步骤 1 成对移除：保护区外工具调用与结果成对移除；保护区内/跨保护区工具组不拆；占位为合成 user 提醒且插在连续区段最前/不落入剩余工具组中间；无 History 文案不含 History；幂等（Step 17）。
- T-V21 — blocking: yes — 步骤 1/2 合并（2026-12-28）：成对移除在步骤 1 内无条件执行——占用低于初始阈值、闲置触发时同样移除保护区外的旧工具记录与 reasoning，不再等步骤 1 后仍超基线；成对移除后保护区外不再有工具调用与工具结果条目，原位留下占位；成对移除生效时 `level1Applied` 为真；重复执行不重复插占位；步骤 5 重建后的重跑得到同样的结果；`/compact` 文案在成对移除后不再出现计数为 0 的「已截断」字样（来源：用户要求把只截断字段和成对移除两步合并为一步激进步骤）。
- T-V5 — blocking: yes — 步骤 3：保护区外 user/assistant 文本截到 1500 字符（保留媒体块顺序/非文本块），后缀含原长与 History 路径；无 History 用无路径文案；从老到新循环到达基线即停；原消息在会话库不变且路径可读全文；重复执行幂等（Step 17）。
- T-V6 — blocking: yes — 流水线顺序与停止：每步后重算校准估算并在 `<= baseline` 停止；占用触发跑全梯级；手动 `/compact` 强制步骤1后按基线继续；提示过长恢复两次策略；固定开销超限在任何摘要模型调用前报错且不调用模型；五步共用流水线起始的校准 scale（Step 18/20）。
- T-V7 — blocking: yes — AGENT 总结请求与分批：开关关闭不调用模型；开启后候选排除保护区内/附件/system/摘要消息，按 50k（可配）聚合成批、老→新串行；请求 `tools: []`、不带主 system/tools、纯文本输出；工具调用/空输出拒绝；流式失败降级非流式；任意批失败/超时丢弃未提交摘要并进入步骤 5；取消向上传播；64 批上限触发放弃（Step 19）。
- T-V8 — blocking: yes — 摘要持久化与恢复：成功摘要生成一条隐藏 `compact_summary` 消息 + 带 `compactBoundary`（`summarySource:"model"`、`summarizedMessageCount`/`lastSummarizedMessageId`/`preservedSegment`/token 估算）的 compaction part 与 `CompactBoundary` 事件；冷启动经 `hydrateMessageHistoryFromSession` 得到同一摘要态；原始消息仍可由 History 读取；摘要消息不再被步骤 1–4 处理/递归总结；写入失败清理并可降级；摘要 usage 记 `querySource:"compact"` 且不污染主校准（Step 19/20）。
- T-V9 — blocking: yes — 最终兜底：步骤 5 无配置开关、始终存在；摘要关闭/失败/放弃后仍超基线时执行；截断点不拆工具对、系统前缀/附件/保护区不动；到保护区边缘仍超基线照常发送接受略超；摘要已成功耗尽全部批次仍超时不删摘要并接受略超；无 sessionStore/revert 选运行条目回退路径；持久化边界可冷恢复（Step 18/20）。
- T-V10 — blocking: yes — 设置 UI/文案：开关默认关闭、聚合 token 默认 50000、范围校验与保存整对象不丢字段、非法值不写盘；中英文案键集合一致且不再有“全程不调用模型/截断报错”旧描述（Step 21）。
- T-V11 — blocking: yes — 回归与门禁：更新 T-C3/T-C4/T-C9/T-C12/T-C13/T-C14/T-C16 等旧断言以匹配新流程；既有 History/模型折叠/MCP/默认模型测试保持通过；根与 agent 类型检查、lint、i18n parity、零残留门禁、核心/契约/界面/服务/适配相关测试全绿且无新增告警（Step 22/24）。
- T-V12 — blocking: no — qa: manual_user — 隔离桌面实例验收：AGENT 总结开关与聚合 token 设置保存/重开生效；长会话触发步骤 1–4 并在界面/冷启动保持一致；步骤 3 History 路径可读原文；`/compact`、提示过长恢复、子代理与工作流真实触发五级流程及 AGENT 总结；日志无错误（Step 25）。
- T-V13 — blocking: yes — 子代理/工作流生效：父配置启用 AGENT 总结并自定义阈值/聚合 token 后，Agent 子代理、legacy/script workflow child、dwf actor 的 child runtime 配置逐字段继承（含两个新字段、独立副本、父缺省则沿用默认）；真实子运行时超阈值实际执行五级流程（含摘要模型请求与步骤 5 兜底），摘要模型经 `createRuntimeModel` 带子 `modelSelection` 且 dwf actor 受 `modelRequestAdmission` 约束；无 History actor 走无路径/无 History 变体且不出现父会话 History 路径；协议 `runtimePreferences` 与 startup inherit strict schema 不丢字段（Step 14/19/23）。
- T-V14 — blocking: yes — 重水合/rewind 校准：持久化 assistant 带 provider usage 的历史重水合后运行时使用量锚点清零、原始持久化 usage 不变；大历史经 rewind 重建后不再被旧 inputTokens 比例估小，占用触发 `TokenPressure`；占用与闲置同时命中时按占用走完整流水线，仅未达占用阈值时走闲置步骤 1；rewind 重建清空 `lastAssistantCompletedAtMs`。
- T-V15 — blocking: yes — 校准口径：提醒/通知等附件渲染出的投影消息没有来源条目，它们的本地量必须计入逐条目总量（记到不可截断的前缀条目上），保证逐条目总和等于投影总和；锚点按投影下标切「上次请求的本地量」；有新鲜 usage 锚点时校准后的估算不低于锚点请求的真实 inputTokens（修复前该用例失败：逐条目总量 37039 < 投影总量 37559，估算被压低提醒类占比，真实用量越过触发线后迟迟不触发）。
- T-V16 — blocking: yes — 校准比例缓存：缓存按「模型标识 + 工具定义指纹」记录；没有新鲜锚点时沿用缓存比例，且只允许把估算抬高（缓存比例把估算压到本地估算以下时退回本地估算）；换模型不沿用；工具集与保存时不同（冷启动时 MCP 握手超时、插件增减）仍沿用比例，固定开销换成当前工具定义的本地估算；无锚点无缓存时按本地估算。
- T-V17 — blocking: yes — 自动入口缓存行为：每个模型步用新鲜锚点刷新缓存（含模型与工具面键）；回滚/恢复重建后条目没有 usage 时，带缓存的运行时按缓存比例判定并触发 `TokenPressure`，无缓存时按裸估算不触发；缓存按会话条目 `runtime/context_token_calibration` 持久化（变化超过 2% 才落盘），冷启动恢复时读回；触发路径记录 `compact.auto.triggered`（比例、来源、估算相对触发线的比值）。
- T-V18 — blocking: yes — 步骤 3 幂等判定：只有可见文本以截断后缀（`[消息文本已截断：原长 N 字符，更多内容…]`）结尾才算已截断；正文中间提到标记原文的消息仍可截断，截断后不重复截断。来源：Electron 实测中，正文含这句标记的超长 user 消息被当成已截断整条跳过，真实用量停在触发线之上（166k / 触发线 120k）。
- T-V19 — blocking: yes — 步骤 5 重建后重跑步骤 1–3：步骤 5 走持久化路径（落截断边界并按冷启动流程重建运行历史）时，对重建出的条目重跑步骤 1–3；重跑不发 `MicrocompactBoundary` 事件、不记逐步日志、步骤 2/3 不按初始阈值提前停止，只记一条 `compact.light_steps.reapplied`。重建后位于保护区内（保护窗口随历史变短而后移覆盖到）的条目保持原样，与冷启动后的状态一致。无会话库的运行时回退路径不重建，也不重跑。来源：Electron 实测中步骤 2 移除的工具记录在步骤 5 之后回到请求里；步骤 1–3 抽到 `compaction-light-steps.ts`，正常流程与重跑共用同一实现。

- T-V20 — blocking: yes — 校准比例离群丢弃：新鲜锚点算出的比例超出 `[0.34, 1.5]` 时不产生校准（估算退回缓存比例或本地估算）、不刷新比例缓存，并记 `context_token_calibration.anchor_rejected`；区间内的比例照常使用。缓存里的比例落在区间外时不沿用（换回本地估算），修复前持久化的异常比例（3.23）在重启后不再把固定开销放大到超过初始阈值。来源：sess_091f10a8 中服务商侧执行内置工具后比例被放大到 3.23，系统提示词与工具定义的估算被乘到 115,766，超过初始阈值 100,000，会话每一轮都直接失败。

## 风险与回滚方案

1. **模型成本与延迟**：步骤 4 长历史可能触发多批模型请求；缓解：默认关闭、仅步骤 3 后仍超基线才触发、串行按 50k 聚合并到达基线即停、单轮最多 64 批、失败/取消直接降级步骤 5、独立 usage 记账便于观察。
2. **摘要质量/幻觉/提示注入**：批次带来源标签与 History 路径可追溯原文；输出限长且拒绝工具调用；不把摘要写回主对话 assistant；原消息永不删除；默认关闭让用户显式启用。
3. **History 路径映射漂移**：路径按活跃分支可见消息推导；运行条目缺 ID、fork/rewind 或未落库时返回无路径变体而不是错误路径；实现需复用 History 自己的列表/路径函数并测试；路径只是恢复线索，不影响压缩正确性。
4. **保护区口径统一导致的行为变化**：旧第一级按投影消息、第二级按条目；统一为运行时消息条目 + 工具组整体保护后，现有 T-C3/T-C9 等断言需更新；统一 helper 计算一次保护起点，五步共享，避免半保护。
5. **步骤 1/2/3 不持久化的重启行为**：步骤 1–3 的运行态压缩在重启后丢失并由下次请求重算；步骤 4/5 的边界持久化保证昂贵摘要/截断结果可恢复；文档与测试明确此语义，避免误认为原文已被修改。
6. **摘要边界与步骤 5 交互**：摘要到达基线后持久化单条合并摘要 + 一条 boundary，复用现有单摘要 hydration；摘要耗尽批次仍超或失败时已定义接受略超/降级步骤 5 分支；实现先跑摘要成功、摘要失败、摘要上限、无 sessionStore、session.revert 五种集成用例。
7. **固定开销检查顺序**：必须在步骤 4 模型调用前复用请求侧检查，避免先付费摘要再报超限；同时保留请求侧检查防止同步路径漏检。
8. **历史请求克隆/契约 strict 风险**：`contextCompressionConfigSchema` 是 strict，新增字段必须 optional 且 UI 保存整对象时不能丢旧字段；`CompactBoundaryPayload` 不新增字段，复用 `summarySource:"model"`；不恢复 `compact-active`/旧 prompt/旧 selection，避免与当前消息级流程冲突。
9. **估算/校准污染**：步骤 4 摘要 usage 只记 `querySource:"compact"` 不进入运行历史/不成为校准锚点；五步复用起始校准并将历史替换后调用 `invalidateAssistantTokenUsage`；步骤 3/4 的循环都保证严格下降与终止上限。
10. **回滚**：所有改动在 `beta/context-compression`；开始前打 `rollback/before-five-stage-compression` 标签。若上线出现回归，可整体 revert 本 SPEC 对应实现提交（保留现有阶段三程序化压缩），并把配置两字段 optional 留给旧代码无害忽略；不在 `main` 上直接开发/发布。
11. **工具调用/Reasoning 兼容性**：步骤 1 只整块删保护区外 reasoning、不修改签名；步骤 2 工具调用与结果同进同退、占位不落入工具组；若 provider 对空 assistant/配对有额外限制，由既有 `reasoning-history-normalization` 兜底并在集成测试覆盖 OpenAI/Anthropic 模拟投影。
12. **子代理/工作流漏接（历史高发）**：`resolveChildContextCompression` 只复制阈值对象、workflow child 未展开 `deps.runtimeConfig`、协议 strict schema 裁掉新字段、摘要请求绕过 `createRuntimeModel` 丢失 `modelRequestAdmission` 都是已知易错点；对策是五级流水线只放在共享 core 入口、配置继承与真实子运行时触发分别设测试（T-V13），并在实现评审时逐项核对四条子运行时构造路径。
