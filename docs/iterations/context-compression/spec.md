---
date: 2026-12-19
---

# 程序化上下文压缩（取代 magic-context）技术规格（SPEC）

## 需求来源与设计目标

- 需求来源：用户口述（2026-12-19 对话，记录于 `docs/apm/memory/20261219-context-compression.md`）。无独立 `prd.md`。
- 目标：移除 magic-context 及其全部附属功能，替换为纯程序化压缩。**单一策略，不并存**；在 `beta/context-compression` 分支一次完成，`main` 不动，用户验收后再合入。
- 用户已拍板：
  - 阈值单位为 token，略超可接受；两个阈值：压缩阈值、初始阈值。
  - 超过压缩阈值：裁剪工具调用的输入与输出（超长截断 + 占位）。
  - 裁剪后仍超过初始阈值：截掉最早的旧消息（按完整回合），使剩余内容低于初始阈值。
  - 在相应位置插入提示「消息被压缩，需要调用 History 工具恢复记忆」「消息被截断，更多消息请调用 History 恢复」。
  - 保护最近若干轮不裁。
  - `ctx_memory` 连同 magic-context 全部移除。
  - 子代理、动态工作流子运行时必须同样生效。
- 非目标：不做多策略开关；不做摘要、不调用模型；不改会话存储 schema；不自动删除用户目录下的旧 magic-context 数据文件；不改 History 工具的权限边界。

## 现状约束与探索结论

来源：三个只读探索代理的报告（核心钩子与用量、代理侧移除面、界面与宿主侧移除面）。

1. **唯一的请求改写口**：`core/src/runtime/methods/turn-loop.ts:114-128` 每个模型步都从 `state.turnRequestState.entries` 取浅快照，经 `runMagicContextTurnTransform`（`core/src/runtime/helpers/magic-context-turn-transform.ts:221`）后再投影给服务商。转换结果**不写回**存储；原始条目照常追加（`turn-output-token-continuation.ts:108`、`turn-tools.ts:357`）。因此新压缩必须是**确定性纯函数**：同一份原始历史每次算出同一结果。
2. **条目类型**（`core/src/agent/message-history.ts:18-86`）：`RuntimeMessageEntry` = 消息条目 `{ kind?: "message", message: ModelInputMessage, metadata?, tokens? }` 或附件条目 `{ kind: "attachment", content, metadata, … }`。工具调用在 assistant 的 `message.toolCalls[] { id, name, input }`，工具结果是独立的 `role: "tool"` 条目（`toolCallId`、`toolName`、`content`、`isError`）。条目**没有回合标识**，回合边界要在序列上推导。
3. **服务商合法性**：工具调用与结果必须按 `toolCallId` 成对；提示不得插进同一组工具结果中间（`provider-mid-conversation-system.ts:112-116`）。附件条目的 `metadata.source` 必须是 `core/src/system-reminder/source.ts` 登记过的来源，否则投影时抛错（`provider-request-messages.ts:184-205`）。
4. **token 读数**：条目上的 `tokens` 是在**上一次实际发出的请求**（即已压缩的请求）上测得的。若拿它当触发依据，压缩后读数下降、下一轮判定"不需要压缩"、于是不压缩、读数又上升——来回抖动。**触发与截断判定必须基于原始历史的本地估算**，它随历史只增不减。
5. **估算工具**：核心只有 `estimateTokens`（中文 x2，再除以 3，`core/src/context/utils.ts:12-18`）；没有真正的分词器（`ai-tokenizer` 只在待删的 magic-context 包里）。
6. **子运行时继承**：子代理的运行时配置是显式白名单（`core/src/runtime/methods/subagent.ts:292-298`），新增配置字段必须手工加入；工作流子运行时用展开继承（`script-workflow-child-runtime.ts:108-125`、`workflow-facade.ts:296-305`）。若压缩做成核心内置、按配置生效（不靠外部注入的端口），就不再依赖四处装配点都记得注入。
7. **History 与工作流 actor 冲突**：`bootstrap/src/app/workflow-actor-tools.ts:41-50` 把 `History` 放在工作流 actor 的禁用名单（可跨会话读取），有测试锁定（`bootstrap/scripts/test-history-actor-policy.mjs`）。
8. **旧数据**：历史库里已有 9,522 条 assistant 正文以 `§N§` 标签开头（`packages/ui/src/v4/ConversationRowView.tsx:1585` 注释），剥离逻辑分布在界面、会话索引、转录导出等处。用户配置文件顶层 schema 是 passthrough、`features` 是普通对象（`adapters/src/config/schema.ts:307-333, 38-45`），旧的 `magicContext` 与 `features.magicContext` 键残留不会导致启动失败。
9. **移除面**（文件数，均为探索实测）：`magic-context` 包 175；`bootstrap` 63；`core` 40；界面 `packages/ui` 20；`cli`/`adapters`/`contracts` 25；`services`/`shared`/桌面打包脚本 9。另含根 `package.json` 的 `test:v4-perf`、`knip.json`、`NOTICE.md`、`UPSTREAM-SYNC.md`、`third-party/inventory.json`、四处打包脚本。
10. **名称相近但无关，不得误删**：`readSessionContextUsage`（会话上下文用量）、`BindRemoteWorkspaceSessionContext`（远程工作区）、`core/src/session-context/`（History 工具与 `#sess_*` 提醒）、`isChinesePromptLanguage`、原生 `# Memory` 提示段与 `features.memory`、本地 Project Memory 文件服务（`IMemoryService`）、资源管理器的"内存"。

## 总体方案

### A. 新压缩：核心内置、配置驱动、确定性

- **位置**：核心包内纯函数模块，直接在回合循环的转换口调用。不再有外部注入的端口，子代理与工作流子运行时靠继承配置自动获得。
- **触发口径**：对**完整原始历史**做本地 token 估算 `rawTokens`（新函数 `estimateEntriesTokens`，统一口径：文本与工具输入 JSON 的字符数，中文 x2，除以 3；条目上如有服务商实测用量且该请求未经压缩，可用它校准——首版不做校准）。
- **回合推导**：把上下文前缀（system 与 meta 附件，`countContextPrefixMessages`）之后的消息按"一条真实用户消息起、到下一条真实用户消息前"切成回合；`role: "tool"` 结果归属它前面的 assistant。附件/提醒条目归属其所在位置。`queryScope: "output_token_continuation"` 的条目随其后条目处理。
- **保护区**：最近 `protectedTurns` 个回合（默认 3）原样保留。
- **第一级（裁剪工具输入输出）**，当 `rawTokens > compressThresholdTokens（= compressThreshold 按单位换算后的 token 数）`：
  - 对保护区之外的工具调用输入：逐个字符串字段超过 `fieldCapChars`（默认 1500）的替换为占位；工具名与调用 id 不变，输入保持合法 JSON 对象。
  - 对保护区之外的工具结果：`content` 超过 `fieldCapChars` 的替换为占位；`toolCallId`、`toolName`、`isError` 不变。
  - 占位文本（中文界面语言时）：`[已压缩：原内容 N 字符。需要时用 History 工具的 grep 在 /self 中检索关键词后 read 对应消息]`；英文界面语言时用对应英文。工具不可用时（见下）去掉后半句。
  - 裁剪后在请求末尾追加一条"已压缩"提示。
- **第二级（截掉最早的旧消息）**，当裁剪后估算仍 `> baselineThresholdTokens`（同上换算）：
  - 从最早的回合开始整回合移除（连同其工具结果与所属附件），直到剩余估算 `≤ baselineThresholdTokens` 或只剩保护区。
  - 不得切断工具调用与结果；不得移除上下文前缀与当前用户消息。
  - 在上下文前缀之后、剩余第一条消息之前插入"已截断"提示。
- **提示消息**：用附件条目承载，登记新的系统提醒来源 `context_compression`，放入"不参与会话中途重排"集合（即原 `magic_context` 来源占据的位置）。文本按用户给定文案：`【消息被压缩，需要调用 History 工具恢复记忆】`、`【消息被截断，更多消息请调用 History 恢复】`。
- **History 不可用时的文案**：运行时工具清单里没有可调用的 `History`（典型是工作流 actor）时，提示改为不含 History 的版本：`【消息被压缩】`、`【消息被截断，更早的消息不在上下文中】`。不改 History 的禁用边界。
- **幂等与纯度**：不改输入条目；未改动的条目保持原引用；输出不含时间戳与随机值（请求事件会持久化转换后的消息）。
- **配置**（用户级 `~/.omz/cli/config.json` 顶层新域 `contextCompression`）：

  | 字段 | 类型 | 默认 | 说明 |
  | --- | --- | --- | --- |
  | `compressThreshold` | `{ value, unit }` | `{ 65, "percent" }` | 超过则裁剪工具输入输出 |
  | `baselineThreshold` | `{ value, unit }` | `{ 40, "percent" }` | 裁剪后仍超过则截掉最早的回合 |
  | `protectedTurns` | 整数 1–20 | 3 | 最近若干回合不裁不截 |
  | `fieldCapChars` | 整数 200–20000 | 1500 | 单个工具输入字段/结果保留的字符上限 |

  - **两个阈值各带单位**：`unit` 取 `"percent"`（占模型上下文窗口的百分比）或 `"tokens"`（固定 token 数）。两个阈值的单位可以不同（例如压缩阈值填 65%、初始阈值填 80,000 tokens）。
  - 取值范围：百分比 5–95；token 数 10,000–10,000,000。超出范围的配置被拒绝、不写盘。
  - **统一换算成 token 再比较**：百分比阈值在运行时按当前会话模型的窗口换算；窗口查不到时按 200,000 算——与产品已有的模型窗口兜底一致（设置页新增模型与旧配置缺窗口时都按 200,000 写入/读取），不另立数字。内部只有一种比较口径（token），单位只是用户填写的表达方式。
  - 校验换算后的 `baseline < compress`；不满足则两个阈值整体回落默认值并记一条警告日志。
  - 界面与日志里一律显示换算后的 token 数（例如"压缩阈值 130,000 tokens（65%）"），用户用哪种单位填写都能直接和当前占用对比。
  - 新会话、新子代理、新工作流子运行时在创建运行时时读取配置；**运行中的会话不热更新**（修改后对之后新建的会话生效）。

### B. 移除 magic-context：按清单整删 + 改引用 + 机械验收

按探索报告的"整文件删除 / 需修改 / 不动"三类执行。几处需要特别说明的处理：

- **原生 `# Memory` 段恢复**：`core/src/context/builder.ts:100, 167-176` 目前在 magic-context 段在场时抑制原生记忆段。移除后恢复为直接使用 `memoryRoot` / `memoryIndexContent`，否则两套记忆提示都没了。
- **旧标签剥离保留并改名**：`packages/shared/src/text/magic-context-tag.ts` 改名为 `text/legacy-section-tag.ts`，函数改为 `stripLegacySectionTagNotation` / `stripLegacySectionTagPrefix` / `hasLegacySectionTagNotation`，行为不变，调用点同步改名。理由是旧历史的可见性。
- **轨迹面板的历史兼容保留**：`packages/ui/src/ModelTrajectoryTurns.ts`、`ModelTrajectoryWireFilter.ts` 里识别旧注入包裹与占位文本的逻辑保留（旧会话的轨迹回放仍需要），只清理注释里的 magic-context 字样。
- **旁路模型请求原语保留**：`runSidecarModelRequest` 与服务商流式实现里的 `preserveProviderStreamBoundaries` 传播（adapters 约 30 处）不动。它是上游原生能力（上游参照快照里就有，约 74 处），不是为 magic-context 引入的，不属于移除范围；只删它在 bootstrap 里的唯一调用方 historian。`core/src/index.ts:195-198` 的注释改为中性说明。
- **旧"应用记忆"开关的归零迁移**：`useRetireLegacyMemorySwitch` 现在挂在"记忆"设置分区上，分区删了它就不再触发。把它改到应用加载设置时执行一次（不看当前在哪个分区），避免旧用户配置里的 `memoryEnabled: true` 继续被送到运行时。
- **协议字段**：删除 `availability.ctx*`、`usage.magicContext`、`ctxCommand` 结果分支。桌面端与内嵌代理同批发布，不保留跨版本兼容。
- **旧用户数据不清理**：`~/.omz/cli/db/magic-context.db` 及相关目录留在原处，不再被读取。旧的 `magicContext` 配置键留在文件里，不报错。不做一次性删除，避免不可逆操作。
- **现行维护文档同步**：`UPSTREAM-SYNC.md`（去掉 magic-context 的参照快照与重放步骤）、`NOTICE.md`（去掉 magic-context 集成与 MIT 归属）、`third-party/inventory.json`（重新生成）、`knip.json`。历史文档（`docs/iterations/**`、`docs/apm/**`、`CHANGELOG.md`）保留作档案。

### C. 界面

- **设置页**：保留分区 id `context`（导航与本地存储兼容），标题改为"上下文压缩"，组件替换为 `ContextCompressionSettingsSection`：两个阈值各一个数值框加一个单位下拉（百分比 / token），另两个数值字段；读写走新的一对 RPC（`workspace/readContextCompressionConfig`、`workspace/updateContextCompressionConfig`），沿用"读取 → 表单 → 防抖保存 → 失败回滚"的形态。每个阈值旁边显示换算后的实际 token 数。"记忆"分区（`memory`）整删。
- **用量面板**：保留通用的"已用 / 窗口上限"部分；删掉 magic-context 的五行摘要；新增一行"压缩阈值 N tokens"，并在本请求发生过压缩或截断时显示对应状态。数据来自快照 `usage.contextCompression`。
- **斜杠命令**：`/ctx-status`、`/ctx-reduce`、`/ctx-expand`、`/ctx-recomp` 及其帮助文案、ACK 分发整删（界面与命令行两侧）。
- **文案**：两套 locale 同步删除 `settings.memory.*`、`settings.context.*` 旧键、`chat.contextUsage.magicContext.*`、`chat.ctx.*`、`/ctx-*` 帮助；新增键数量以 `scripts/check-i18n-parity.mjs` 通过为准。

## 最终项目结构

新增：

```
apps/zcode-cli/packages/core/src/runtime/helpers/context-compression/
  estimate.ts          # estimateEntriesTokens：统一的本地 token 估算
  rounds.ts            # 回切推导：上下文前缀边界、回合切分、保护区
  trim.ts              # 第一级：工具输入/输出超长截断与占位
  truncate.ts          # 第二级：整回合移除到初始阈值以内
  markers.ts           # 两条提示的文本与附件条目构造
  transform.ts         # applyContextCompression：纯函数入口 + runContextCompression（回合循环调用）
apps/zcode-cli/packages/core/scripts/test-context-compression.mjs
apps/zcode-cli/packages/core/scripts/test-context-compression-inheritance.mjs
apps/zcode-cli/packages/bootstrap/scripts/test-context-compression-config-rpc.mjs
apps/zcode-cli/packages/bootstrap/scripts/test-magic-context-removed.mjs   # 零残留门禁
packages/ui/src/settings/ContextCompressionSettingsSection.tsx
packages/ui/src/settings/contextCompressionSettingsForm.ts
packages/shared/src/text/legacy-section-tag.ts          # 由 magic-context-tag.ts 改名
packages/shared/src/zcode-protocol/context-compression.ts
packages/services/src/zcode-agent/context-compression-workspace-methods.ts
```

删除：`apps/zcode-cli/packages/magic-context/` 整包；探索报告"整文件删除"清单里的全部文件（bootstrap 20 个源文件 + 约 22 个脚本与基线、core 11 个源文件 + 6 个脚本、adapters 4、contracts 1、cli 2、shared 3、services 2、ui 14）。

## 变更点清单

**核心（`apps/zcode-cli/packages/core`）**

- 新增 `runtime/helpers/context-compression/*`（见上）。
- 改 `runtime/methods/turn-loop.ts:8,115-128`：把 `runMagicContextTurnTransform` 换成 `runContextCompression`。
- 改 `runtime/types.ts`：`AgentRuntimeConfig` 删 `magicContext`，加 `contextCompression: ContextCompressionConfig`；`AgentRuntimeDeps` 删三个 magic-context 端口。同步 `runtime/internal.ts`、`runtime/agent-runtime.ts`。
- 改 `runtime/methods/subagent.ts:292-298, 336-347`：子代理配置白名单加 `contextCompression`，删端口透传。
- 改 `system-reminder/source.ts:51-57, 93-98, 177-186`：删 `magic_context`，加 `context_compression`（per-request、非会话中途重排）。
- 改 `context/builder.ts`、`context/types.ts`、`subagent/context-builder.ts`、`runtime/methods/context.ts`：删 magic-context 段与互斥裁定，恢复原生记忆段。
- 删 `context/sections/magic-context.ts`、`context/magic-context-memory-vocabulary.ts`、`runtime/helpers/magic-context-{prompt-section,tool-surface,turn-transform}.ts`、`tool/handlers/ctx-{context,memory,search,tools}.ts`。
- 改 `runtime/helpers/runtime-tools.ts:19-22, 81-89`、`runtime/methods/embedded-search-branch.ts`、`tool/handlers/index.ts:59-65, 264, 317`：去掉 ctx 工具注册与描述换档，禁用名单改回直接调用 `resolveRuntimeDisallowedTools`。
- 改 `index.ts:171-198`：删 magic-context 导出；`runtime/methods/turn-model-step.ts:13,499`、`cancelled-stream-persistence.ts:2,49` 改用改名后的标签剥离函数。

**契约与适配器**

- `contracts/src/config/index.ts`：删 `FeatureMagicContext`、`MagicContext` 及对应类型与默认值；加 `ConfigKey.ContextCompression = "contextCompression"`、`RuntimeConfig.contextCompression`、补丁类型与默认值。
- `contracts/src/tools/index.ts:29-32` 删 `ctx-context` 导出，删 `contracts/src/tools/ctx-context.ts`。
- `adapters/src/config/schema.ts`：去掉对 `@zcode/magic-context` 的 import 与域，加 `contextCompression` 的 zod 校验；`adapters/src/config/index.ts` 的读取、合并、默认值；写盘逻辑放进新的 `context-compression-file-config.ts`（整域替换、幂等短路）。
- 删 `adapters/src/config/magic-context-file-config.ts`、`adapters/src/model/magic-context-message-boundaries.ts`；`adapters/src/model/anthropic-stream-compat.ts:3,21` 去掉对应调用。

**装配（`apps/zcode-cli/packages/bootstrap`）**

- `app/create-app.ts`：删 magic-context 装配、用量 sink 包装、三个端口注入、`extraRuntimeDeps` 传参；`app/runtime-config.ts` 把 `contextCompression` 投影进运行时配置；删 `app/magic-context-*.ts` 九个文件、`ctx-commands/` 三个文件、协议里的配置与记忆 RPC、v4 命令 handler、用量投影三个文件。
- `app/types.ts`、`app/session-facade.ts`、`slash-command-surface.ts`、`session-transcript.ts`、`zcode-protocol-entrypoint.ts`、`zcode-protocol/{server,command-concurrency,workspace-model-runtime}.ts`、`zcode-protocol-v4/{commands/executor,commands/handlers/index,projection-state,conversation-topic-publisher,product-projection,sessions-index-projection,v4-gateway}.ts`：按清单删引用。
- `script-workflow-child-runtime.ts`、`workflow-facade.ts`：保留中性的 `extraRuntimeDeps` 扩展位，不再传任何东西。

**命令行与打包**

- `cli/src/command-center/{create,slash-commands,slash-command-types,types}.ts`、`cli/src/{prompt-command,tui-prompt-handler}.ts`：删 `/ctx-*` 与 `processExitsAfterTurn`。
- `cli/scripts/build.mjs:14-24`、`cli/scripts/sea-tui-assets.mjs:132-167`、根 `scripts/build-desktop-agent-cli.mjs:33-36`、`packages/desktop/scripts/stage-agent-bundle.mjs:20-31`：去掉 `@zcode/magic-context` 的 external 与预构建项。
- `knip.json:31-36`、`apps/zcode-cli/.oxfmtrc.json:4-5`、`.github/workflows/release-desktop.yml:103-105`（注释）、`NOTICE.md`、`UPSTREAM-SYNC.md`、`third-party/inventory.json`、`pnpm-lock.yaml`（重新生成）。

**仓库根 `packages/*`**

- `shared`：删 `zcode-protocol/magic-context.ts`；改 `zcode-protocol/index.ts`（方法名表）、`zcode-protocol-v4/command.ts`、`zcode-protocol-v4/snapshot.ts`（删旧字段，加 `usage.contextCompression`）、`zcode-slash-command-help.ts`、`test-ids.ts`、`index.ts`；`text/magic-context-tag.ts` 改名。新增 `zcode-protocol/context-compression.ts`。
- `services`：删 `zcode-agent/magic-context-workspace-methods.ts`；改 `zcode-agent/{zcodeAgent,zcodeAgentService,protocol-method-not-found}.ts`。新增 `context-compression-workspace-methods.ts`。旧记忆开关归零迁移移到设置加载处（`setting/settingService.ts` 或对应加载入口）。
- `ui`：删 `settings/{MagicContextSettingsSection,MagicContextSettingsFields,magicContextSettingsForm,MemoryManagementSection,useRetireLegacyMemorySwitch}.tsx|ts`、`chat-input-toolbar/{MagicContextUsageSection,magicContextUsageRows}.tsx|ts`、`v4/ctxCommandDispatch.ts`；改 `SettingsPage.tsx`、`settings/settingsPageConfig.ts`、`lib/settingsNavigation.ts`、`chat-input-toolbar/contextUsage.tsx`、`v4/composer/V4ComposerToolbar.tsx`、`v4/slashCommands.ts`、`v4/SessionPane.tsx`、`v4/ConversationRowView.tsx`、`v4/conversationFindIndex.ts`、`session-transcript` 对应调用、两套 locale。

**测试**

- 整删：探索清单里的全部 magic-context 专项测试（core 6、bootstrap 约 22 个含 `test-mc-upstream-surface.mjs` 与基线、adapters 2、cli 1、ui 1、services 1）。
- 摘除部分用例、保留主体：`core/scripts/test-history-tool.mjs:38,1724-1742`、`test-subagent-cache-breakpoints.mjs:29-33,88-102`、`bootstrap/scripts/test-publisher-buffer-clamp.mjs`、`test-view-runtime-split.mjs`、`packages/shared/test/apply.test.ts:149-152`、`packages/ui/test/conversationProjectionCore.test.ts:134-137`。
- 重写：`bootstrap/scripts/test-e2e-live-all.mjs`（现有四例全依赖 magic-context 的收尾语义；改为无 magic-context 的模型切换、队列提升、子代理模型活读组合测试）。若重写代价过高则整删并在 spec 偏差里记录丢失的覆盖。
- 各 `package.json` 与根 `test:v4-perf` 同步删旧登记、加新登记。

## 详细实现步骤

分支：`beta/context-compression`（已从 `main` 切出）。动手前打回滚标签 `rollback/context-compression-start`。

- Step 1 — phase-core-compression — blocking: yes — qa: auto：实现 `context-compression/estimate.ts`、`rounds.ts`，并先写出纯函数测试（回合切分、前缀边界、估算口径）。
- Step 2 — phase-core-compression — blocking: yes — qa: auto：实现 `trim.ts`、`truncate.ts`、`markers.ts`、`transform.ts`；在 `system-reminder/source.ts` 登记 `context_compression`。
- Step 3 — phase-core-compression — blocking: yes — qa: auto：`turn-loop.ts` 接入 `runContextCompression`；`AgentRuntimeConfig.contextCompression`；`subagent.ts` 白名单加入；新增 `test-context-compression.mjs` 与 `test-context-compression-inheritance.mjs`。此步完成后 magic-context 端口与内置压缩并存于代码但**只有内置压缩生效**（端口不再被调用）。
- Step 4 — phase-config — blocking: yes — qa: auto：契约与适配器新增 `contextCompression` 配置域（类型、校验、默认值、写盘）；bootstrap `runtime-config.ts` 投影；新增读写 RPC、services 方法、协议 schema；`test-context-compression-config-rpc.mjs`。
- Step 5 — phase-remove-agent — blocking: yes — qa: auto：删除 `magic-context` 包与四包依赖；按清单删除/修改 bootstrap、core、contracts、adapters、cli 的全部引用；恢复原生记忆段；标签剥离函数改名；旧记忆开关归零迁移改到设置加载处。
- Step 6 — phase-remove-ui — blocking: yes — qa: auto：删除/修改 `packages/ui`、`shared`、`services` 的全部引用；协议字段；命令与帮助；文案；test-id。
- Step 7 — phase-settings-ui — blocking: yes — qa: auto：实现 `ContextCompressionSettingsSection` 并替换设置页分区；用量面板改造；中英文文案；界面纯函数测试。
- Step 8 — phase-build-release — blocking: yes — qa: auto：清理四处打包脚本、`knip.json`、`.oxfmtrc.json`、工作流注释；重新生成 `pnpm-lock.yaml` 与 `third-party/inventory.json`；更新 `NOTICE.md`、`UPSTREAM-SYNC.md`。
- Step 9 — phase-tests-cleanup — blocking: yes — qa: auto：删除专项测试、摘除混合测试里的 magic-context 用例、重写或删除 `test-e2e-live-all.mjs`；同步各 `package.json` 与根 `test:v4-perf`。
- Step 10 — phase-zero-residue — blocking: yes — qa: auto：新增门禁 `test-magic-context-removed.mjs`：全仓 `git grep -iE 'magic-context|magicContext|magic_context|@zcode/magic-context'`，白名单只允许 `docs/`、`CHANGELOG.md`、`NOTICE.md` 历史段、`THIRD-PARTY-NOTICES.md`、该门禁脚本自身；另断言 `ctx_search|ctx_expand|ctx_reduce|ctx_context|ctx_memory` 零命中。登记进根 `test:v4-perf`。
- Step 11 — phase-gates — blocking: yes — qa: auto：全量门禁——根类型检查、`apps/zcode-cli` 各包类型检查与构建、根 lint、格式检查、架构检查、行尾检查、`scripts/check-i18n-parity.mjs`、`test:v4-perf`、桌面 agent 包构建与暂存自检。
- Step 12 — phase-realdevice — blocking: no — qa: manual_user：桌面真机验收（合并前由我在隔离出的新建测试会话里做，不改任何设置项）：长会话触发裁剪与截断、提示消息出现、子代理与工作流子会话各自的请求里出现压缩痕迹、设置页两个阈值可读写、用量面板显示压缩阈值、旧会话里的 `§N§` 标签仍被正常剥离、旧会话的 magic-context 轨迹仍可回看。
- Step 13 — phase-release — blocking: no — qa: manual_user：用户在 beta 分支验收后决定合入 `main` 与发版；CHANGELOG 新增版本段（新增 / 移除 / 修复 / 验证）。

## 测试策略

### 测试用例

核心压缩（`test-context-compression.mjs`）：

- T-C1 — blocking: yes — 低于压缩阈值时原样返回，且返回数组与输入逐项同引用（Step 2/3）。
- T-C2 — blocking: yes — 超过压缩阈值：保护区之外的工具输入超长字段与工具结果被替换为占位，`id`/`name`/`toolCallId`/`toolName`/`isError` 不变，输入仍是合法 JSON 对象（Step 2）。
- T-C3 — blocking: yes — 保护区（最近 N 个回合）内的工具调用与结果完全不动（Step 2）。
- T-C4 — blocking: yes — 裁剪后仍超初始阈值：从最早的回合整回合移除，结果估算不超初始阈值；工具调用与其结果同进同退，没有落单（Step 2）。
- T-C5 — blocking: yes — 上下文前缀（system 与 meta 附件）与当前用户消息永不被移除（Step 2）。
- T-C6 — blocking: yes — 两条提示出现在正确位置：截断提示在前缀之后、剩余第一条消息之前；压缩提示在请求末尾；两者都不落在同一组工具结果中间（Step 2）。
- T-C7 — blocking: yes — 可调用工具清单里没有 `History` 时，提示文本不含"History"；有则含（Step 2）。
- T-C8 — blocking: yes — 幂等：对同一输入调用两次结果逐项相等；输入条目未被修改（Step 2）。
- T-C9 — blocking: yes — 回合切分：连续多条工具结果归属同一回合；附件与提醒条目归属所在位置；续写条目随其后条目（Step 1）。
- T-C10 — blocking: yes — 配置校验：百分比与 token 两种单位分别换算成 token（窗口未知按 200,000）；两个阈值单位不同时按换算结果比较，`baseline >= compress` 时整体回落默认值；超出取值范围（百分比 5–95、token 10,000–10,000,000）被拒绝且不写盘（Step 4）。
- T-C11 — blocking: yes — 触发判定基于原始历史的估算：对"上一次请求已被压缩、条目上的实测用量低于阈值"的输入，仍判定需要压缩，不抖动（Step 1/3）。

继承（`test-context-compression-inheritance.mjs`）：

- T-I1 — blocking: yes — 子代理运行时配置含 `contextCompression` 且与父会话相同（Step 3）。
- T-I2 — blocking: yes — 脚本工作流子运行时与旧版工作流子运行时同样继承该配置（Step 3）。
- T-I3 — blocking: yes — 对子运行时构造出的回合请求做一次端到端转换，确认压缩痕迹出现在子运行时自己的请求里（Step 3）。

移除与兼容：

- T-R1 — blocking: yes — 零残留门禁通过（Step 10）。
- T-R2 — blocking: yes — 原生 `# Memory` 段在系统提示词里恢复出现（Step 5）。
- T-R3 — blocking: yes — 改名后的标签剥离函数对旧样本行为不变；界面渲染、查找索引、转录导出三处调用仍在（Step 5/6）。
- T-R4 — blocking: yes — 旧用户配置样本（含 `magicContext` 与 `features.magicContext` 键）能通过配置文件校验并正常启动（Step 4/5）。
- T-R5 — blocking: yes — 旧设置里 `memoryEnabled: true` 在设置加载后被归零（Step 5）。
- T-R6 — blocking: yes — 快照与命令 schema 不再含 `ctx*`、`usage.magicContext`、`ctxCommand`；含 `usage.contextCompression`（Step 6/7）。
- T-R7 — blocking: yes — 配置 RPC 读写往返一致，非法值被拒绝且不写盘（Step 4）。
- T-R8 — blocking: yes — 界面设置表单的纯函数：表单 ↔ 配置映射（数值 + 单位）、换算后 token 数显示、非法输入不写回（Step 7）。
- T-R9 — blocking: yes — 中英文文案键集合一致（Step 7）。
- T-R10 — blocking: yes — 既有回归（History 工具、默认模型、子会话用量记账等）全部仍通过（Step 11）。

## 风险与回滚方案

1. **估算偏差**：本地估算与真实 token 有出入，可能压得偏早或偏晚。缓解：用户已接受"略超可接受"；阈值可配；用量面板显示估算占用与阈值，便于观察。偏差大时后续迭代加服务商用量校准。
2. **截断丢上下文**：被截掉的回合模型看不到，只能靠 History 找回。缓解：提示消息明确指引；保护区默认 3 回合；阈值可调。工作流 actor 没有 History，提示文案如实说明不可恢复。
3. **回合推导出错导致非法请求**：切错位置会让服务商拒绝整个请求。缓解：T-C4/C5/C6 专门锁配对与前缀；门禁里加一条"转换结果投影后通过服务商投影函数不抛错"的断言。
4. **移除面大、易漏**：三百余文件。缓解：零残留门禁（T-R1）+ 全量门禁（Step 11）+ 打包链四处脚本专门检查。
5. **子运行时没接上**（用户最担心的问题）：缓解：压缩不再靠外部注入端口，改为核心内置加配置继承；T-I1 到 T-I3 锁住三类子运行时。
6. **重写 `test-e2e-live-all.mjs` 可能丢覆盖**：记录在 spec 偏差里，必要时单独补。
7. **上游同步**：`core` 等上游包里的删改成为永久差异，`UPSTREAM-SYNC.md` 同步更新以指导后续合并。
8. **回滚**：所有工作在 `beta/context-compression`，`main` 不受影响；回滚标签 `rollback/context-compression-start` 可一键回到起点；用户目录下的旧 magic-context 数据文件全程不删，回滚后功能与数据可恢复。
9. **运行中的会话不热更新阈值**：首版接受，文档与设置页文案如实说明"对之后新建的会话生效"。
