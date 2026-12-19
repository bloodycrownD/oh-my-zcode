---
date: 2026-12-19
updated: 2026-12-19
---

# 程序化上下文压缩（取代 magic-context）技术规格（SPEC）

## 需求来源与设计目标

- 需求来源：用户口述（2026-12-19 对话，记录于 `docs/apm/memory/20261219-context-compression.md`）。无独立 `prd.md`。
- 目标：移除 magic-context 及其全部附属功能，**恢复上游 ZCode 的原生压缩**，并在其之上改造为纯程序化压缩。**单一策略，不并存**；在 `beta/context-compression` 分支完成，`main` 不动，用户验收后再合入。
- 用户已拍板：
  - 两个阈值：压缩阈值、初始阈值；各带单位（百分比或固定 token 数）；略超可接受。
  - 超过压缩阈值：裁剪工具调用的输入与输出（超长截断 + 占位）。
  - 裁剪后仍超过初始阈值：截掉最早的旧消息（按完整回合），使剩余内容低于初始阈值。
  - 在相应位置插入提示「消息被压缩，需要调用 History 工具恢复记忆」「消息被截断，更多消息请调用 History 恢复」。
  - 保护最近若干轮不裁。
  - `ctx_memory` 连同 magic-context 全部移除；**上游的记忆功能不恢复**（有了 History 之后价值不大，且会后台消耗模型调用）。
  - 子代理、动态工作流子运行时必须同样生效。
  - **先与上游对齐，再做压缩改造**（2026-12-19 修正）。对齐时，凡改动理由只是 magic-context 的补丁，一律取回上游版本。
- 非目标：不做多策略开关；不做摘要、不调用模型；不自动删除用户目录下的旧 magic-context 数据文件；不改 History 工具的权限边界；不恢复上游记忆功能。

## 关键事实（2026-12-19 核实，纠正了初版的错误前提）

1. **上游有完整的原生压缩**，初版 spec 写的"核心里没有原生压缩"是错的——当时只查了本分支。上游参照 `.reference/ZCode`（快照 2026-10-20）里：`core/src/compact/{microcompact,manual,policy,prompt,rounds,index}.ts`、`core/src/runtime/methods/compact-{active,active-helpers,persistence,summary-model-request,log-context}.ts`、`methods/microcompact.ts`、`runtime/helpers/compact*.ts`、`agent/compact-session.ts`，核心部分约 3,700 行；另有契约（压缩事件与编解码）、装配（`/compact` 命令、投影）、界面（压缩分隔行）与一批端到端测试。
   - **微压缩**：纯程序化。占用超过窗口的 90% 时清掉较早的工具结果，保留最近 5 条。
   - **自动压缩**：超过阈值时让模型把较早对话写成摘要。
   - **超长恢复**：服务商报"提示过长"时自动压缩后重试。
   - **`/compact` 命令**：手动触发。
2. **本仓库在引入 magic-context 时删掉了它**：git 历史里一串"压缩移除"提交（s26 到 s28，2026-10-05 起），首个提交删 49 个文件、5,000 多行。因此 magic-context 是本仓库唯一有过的压缩；上周拆掉后分支上**没有任何压缩**。
3. **上游压缩代码可以直接拿回**：它共有 67 处内部文件引用，指向的文件在本分支里一个都不缺。风险不在引擎本身，而在接入点——删除之后分支已独立演进两个半月（History 工具、默认模型等）。
4. **上游另有原生记忆功能**（设置分区 + 后台提炼 + 注入上下文，默认关闭）。它与 magic-context 的记忆板共用 `memoryEnabled` 开关。本分支当前状态：核心的原生记忆代码在，但 `packages/services/src/setting/settingService.ts:160` 把开关强制归零、设置分区已删——即对用户是关闭的。这与"不恢复记忆"的决定一致，但要写成正式约定而不是看似漏删的残留。
5. **magic-context 时代的补丁仍在改上游行为**。更新日志里一批"修复"修的是 magic-context 自己造成的问题：图片/视频透传（1.0.40）、裁前缀别裁掉系统提示词（1.0.38/1.0.39）、给回复剥 `§N§` 标签（1.0.27/1.0.30）、别从工具调用与结果中间切开（1.0.38）、分叉会话没选中模型（1.0.37）等。
6. **不带 magic-context 名字的残留**（对照上游发现）：
   - `core/src/runtime/methods/sidecar-model-request.ts`（436 行）与 `scripts/test-sidecar-model-request.mjs`（367 行）：当初为归档器而写，现在只剩一行导出、无调用方，上游没有。
   - `adapters/scripts/test-feature-flag.mjs` 的 T-M10 两个用例：断言配置里的压缩开关必须被剥掉——与恢复上游压缩直接冲突。
   - 记忆开关归零（见第 4 条）。
7. **必须保留的数据兼容**：用户会话库里有大量旧回复以 `§N§` 标签开头，`packages/shared/src/text/legacy-section-tag.ts` 的剥离函数要保留（界面渲染、查找索引、转录导出三处调用）。

## 阶段一：移除 magic-context（已完成）

提交 `bc406248`（删除 474 个文件、约 12.1 万行）、`cee49ee8`（零残留门禁与收口）、`b3613ad5`/`e7a6edb2`（记录）。门禁结果：根类型检查与代理侧五个包类型检查通过；lint 0 错误；架构检查 0 违规；格式与行尾干净；中英文案各 5,854 键一致；零残留门禁 `apps/zcode-cli/packages/bootstrap/scripts/test-legacy-context-tool-removed.mjs` 通过（全仓搜不到 magic-context 标识与 `ctx_*` 工具名）。运行时验证：代理进程协议冒烟通过；数据目录隔离的桌面实例走完首次引导、设置页 12 个分区可渲染、`/ctx` 无匹配命令、用 glm-5.4 跑通一次对话，日志零错误。

本阶段留下、由阶段二处理的事项：原生压缩未恢复（第 2 条）；第 6 条的三处残留；第 5 条的补丁。

## 阶段二：与上游对齐（先做）

目标：让分支回到"上游 ZCode + 本项目的优化迭代"的干净状态，作为压缩改造的基线。

### 2.1 恢复上游原生压缩

- **来源**：`.reference/ZCode` 快照。**地图**：本仓库的"压缩移除"系列提交反向即为恢复清单（协议解析与编解码 → 核心引擎 → 装配与命令 → 界面 → 类型与耦合消费点 → 全量回归通过），按相反顺序恢复。
- **原样拿回**：压缩引擎本体——`core/src/compact/*`、`runtime/methods/compact-*` 与 `microcompact.ts`、`runtime/helpers/compact*`、`agent/compact-session.ts`、契约里的压缩事件与编解码。
- **手工接回**：回合循环里的触发点、会话恢复与冷启动、回退与压缩的交互、`/compact` 命令链路、界面压缩分隔行、协议投影。这些所在文件在删除之后有改动，逐个对位。
- **会话库兼容**：压缩标记的存储是增量（迁移只加表/列，不改旧含义）。验证不带压缩标记的旧会话照常读取、回退、导出。
- **撤销冲突断言**：`adapters/scripts/test-feature-flag.mjs` 的 T-M10 两例改为断言压缩开关按上游语义生效。

### 2.2 取回被 magic-context 补丁改掉的上游代码

- 逐个比对第 5 条列出的那批修复所碰过的文件：**改动理由只是 magic-context 的，取回上游版本**；理由与本仓库其他优化相关的保留。
- `§N§` 剥离函数保留为数据兼容垫片，只保留显示所需的最小调用面；为 magic-context 新增的提示词规则、轨迹面板里识别注入包裹的逻辑一并撤掉。
- 每取回一处，在提交说明里写明对应的原修复版本号。

### 2.3 清理残留

- 删除 `sidecar-model-request.ts` 与其测试，以及 `core/src/index.ts` 的导出。服务商流式实现里上游原生的调用级上下文（`ModelInvocationContext`、`preserveProviderStreamBoundaries`）不动——上游本来就有。
- 记忆：不恢复上游记忆设置分区；把 `settingService.ts` 里的归零逻辑改写成带明确注释的正式约定（"本项目不启用上游记忆功能：读到开启值即关闭并落盘"），保留 `services/test/legacyMemorySwitchRetirement.test.ts`。
- 更新零残留门禁：在现有断言上追加"仓库里不存在 `sidecar-model-request`"。

### 2.4 验证与停机点

- 门禁：全量类型检查、lint、格式、架构检查、行尾、文案一致性、零残留门禁、桌面代理包构建与暂存自检。
- 上游自带的压缩端到端测试随恢复一并回来，必须通过。
- 隔离桌面实例：跑一次会话，确认压缩分隔行、`/compact`、超长恢复正常。
- **停机点**：若接入点冲突严重、需要为接回压缩而大改现有优化代码，停下来向用户提交冲突清单再决定，不硬接。

阶段二完成时的行为：与上游默认一致（含摘要式自动压缩）。这只存在于 beta 分支，不发布；摘要式自动压缩在阶段三关闭。

## 阶段三：在原生压缩上做程序化改造

原则：**复用上游原生压缩的程序化骨架，只移除其中调模型写摘要的部分，并替换"压缩做什么"。** 骨架包括：微压缩的触发位置（每个模型步请求前）、本地 token 估算、策略与配置管线、会话事件与日志、提示过长恢复挂钩、`/compact` 命令链路与界面分隔行、子运行时的配置继承。

### 3.1 已确定

- **移除摘要式压缩**：`compact-active`、摘要模型请求等"调模型写摘要"的整条路径删除，不保留为可选项。任何情况下都不为压缩发起模型请求。上游的 `features.compact` 保留为总开关（关闭则完全不做压缩）。
- **第一级（裁工具的输入输出）= 上游微压缩的扩展**：(a) 超长内容截断到 `fieldCapChars` 并带占位，而不是整条清空；(b) 覆盖工具调用的输入字段，不只是结果；(c) 阈值用 `compressThreshold`；(d) 保护方式用 `protectedTurns`（最近若干回合不动），取代上游"只留最近 5 条结果"。
- **第二级（截掉最早的回合）**：第一级之后估算仍超过 `baselineThreshold` 时，从最早的回合开始整回合移除，直到降到初始阈值以内或只剩保护区。工具调用与结果同进同退；上下文前缀与当前用户消息不动。
- **两级是否写回（2026-12-19 二次修订）**：两级都**立即写回**运行中的消息历史，与上游压缩一致。第二级写回时在会话里写一条「截断边界」（沿用上游压缩边界的持久化与冷恢复路径，边界正文是「消息被截断…」提示），冷启动后历史从边界处开始、只保留没被截掉的最近回合；回退到被截掉的位置之前按上游语义提示不可用。存储里的原始消息两级都不删，History 工具读到的始终是原文。**触发规则**：压缩阈值是"何时开始压缩"，初始阈值是"一次压缩停到哪里"。第二级只在本次确实因占用触发（或手动、提示过长恢复）时执行；闲置触发与未触发都不做第二级，请求侧也只在提示过长恢复升级（`dropAllRemovableTurns`）时才截回合。此前"任何请求超过初始阈值就截"是 2026-12-19 真机验收发现的错误（会话贴着初始阈值反复截断），已修正。此前"第二级不写回、下次请求才生效"的设计是主代理的保守选择，无技术必要，已废弃。
- **触发口径（随写回方式修正）**：基于**当前运行历史的本地 token 估算**。第一级写回后读数即反映截断后的体量，下一轮判定为"不需要压缩"，结果稳定、不抖动。估算口径统一，窗口未知按 200,000。
- **空闲触发（上游原生，保留）**：会话闲置满 `idleMinutes` 就触发第一级，不看占用；用户认可的理由是闲置后缓存已失效，此时截断不损失缓存。时长可配置，设为 0 即关闭。
- **`/compact`（已定稿）**：保留，改成**手动触发源**——走与自动触发同一套压缩流程，但不看压缩阈值强制执行第一级；第二级仍按初始阈值判断（第一级后已低于初始阈值时不白白截掉回合）。界面显示一条「上下文已压缩」分隔行（沿用上游样式），不带摘要正文。自动触发不插分隔行。
- **提示过长恢复**：服务商报"提示过长"时走同一套流程后重试：先强制第一级，再按初始阈值做第二级；仍超则继续截到只剩保护区再试；仍失败则本轮报错。
- **固定开销超限（新增）**：系统提示词加全部工具定义（主要是 MCP 工具描述）的估算之和已经超过初始阈值时，在发请求前拦下，本轮失败并提示「初始阈值过小 或 MCP 工具配置过多」，不发送残缺请求。不含对话部分。
- **两条提示**：第一级生效时在请求末尾加「消息被压缩，需要调用 History 工具恢复记忆」；第二级生效时在剩余第一条消息之前加「消息被截断，更多消息请调用 History 恢复」。可调用工具里没有 `History` 时（工作流 actor）改为「消息被压缩」「消息被截断，更早的消息不在上下文中」。不改 History 的禁用边界。
- **确定性**：同一份运行历史每次算出同一结果。
- **子代理与工作流子运行时**：靠核心内置配置继承生效，不靠外部注入端口。
- **配置**（用户级 `~/.omz/cli/config.json` 顶层域 `contextCompression`）：

  | 字段 | 类型 | 默认 | 说明 |
  | --- | --- | --- | --- |
  | `compressThreshold` | `{ value, unit }` | `{ 65, "percent" }` | 超过则裁工具输入输出 |
  | `baselineThreshold` | `{ value, unit }` | `{ 30, "percent" }` | 裁剪后仍超过则截掉最早的回合；也是固定开销的上限 |
  | `protectedTurns` | 整数 1–20 | 5 | 最近若干回合不裁不截 |
  | `fieldCapChars` | 整数 200–20000 | 1500 | 单个工具输入字段/结果保留的字符上限 |
  | `idleMinutes` | 整数 0–1440 | 60 | 闲置多久触发第一级；0 为关闭 |

  - `unit` 取 `"percent"`（占模型窗口的百分比）或 `"tokens"`；两个阈值的单位可以不同。
  - 取值范围：百分比 5–95；token 数 10,000–10,000,000；越界拒绝、不写盘。
  - 内部统一换算成 token 再比较；百分比按当前会话模型的窗口换算，窗口未知按 200,000（与产品已有的模型窗口兜底一致）。
  - 校验换算后 `baseline < compress`，不满足则整体回落默认值并记警告日志。
  - 界面与日志一律显示换算后的 token 数。
  - 运行中的会话不热更新（修改后对之后新建的会话生效）。
- **与上游配置键的关系**：`features.compact` 为总开关；上游的自动压缩策略键（`autoCompactThresholdTokens` 等）随摘要路径一并退场，界面用量里原来显示的"自动压缩阈值"改为显示本方案的两个阈值。

### 3.2 定稿记录（2026-12-19，用户逐条拍板）

- 持久化：第一级写回运行历史、第二级不写回；存储不改。
- `/compact`：保留，改为手动触发源。
- 空闲触发：保留，时长可配置。
- 初始阈值默认 30%；保护区回合数可在设置页调整。
- 固定开销超限报错。
- 保护区加当前消息本身仍超初始阈值时照常发送、接受略超，不裁刚发的内容。

### 3.3 实现偏差记录（2026-12-19）

- **配置来源**：`contextCompression` 存在桌面设置（`~/.omz/v2/setting.json`），经会话创建时的运行时偏好传给代理，子会话继承父会话；没有在 `~/.omz/cli/config.json` 里新增该域（上游配置文件走逐键存储，放嵌套对象需要新增六个键并改合并逻辑）。
- **用量面板**：显示两个阈值的换算结果（界面按当前模型窗口换算），没有显示「本次请求是否压缩/截断」的状态（需要代理侧再推一个状态字段）。
- **截断范围**：对所有工具生效，不沿用上游的"只清理 Read/Bash 等白名单工具"；因为只截短不清空，对任意工具都安全。
- **回合起点**：只认真实用户消息（`metadata.source` 为空或 `real_user`），系统提醒等合成用户消息不算回合。
- **会话事件**：第一级生效时沿用上游的 `microcompact_boundary` 事件并扩展了策略枚举与被截断调用 id；手动 `/compact` 只写上游的压缩时间线事件（`completed` 或 `skipped`），不写摘要。
- **真机未触发**：占用触发的自动压缩、第二级、闲置触发、提示过长恢复，均只有自动化测试覆盖。

## 最终项目结构（阶段二与阶段三合计）

恢复（来自 `.reference/ZCode`）：

```
apps/zcode-cli/packages/core/src/compact/                       # 上游压缩引擎
apps/zcode-cli/packages/core/src/runtime/methods/compact-*.ts   # 上游：触发、持久化、摘要请求
apps/zcode-cli/packages/core/src/runtime/methods/microcompact.ts
apps/zcode-cli/packages/core/src/runtime/helpers/compact*.ts
apps/zcode-cli/packages/core/src/agent/compact-session.ts
apps/zcode-cli/packages/contracts/src/compact/                  # 上游：压缩事件与编解码
（装配的 /compact 命令链路、投影，界面的压缩分隔行，随恢复清单确定）
```

新增（阶段三）：

```
apps/zcode-cli/packages/core/src/compact/programmatic/   # 程序化压缩：估算、回合切分、截断、尾部移除、提示
apps/zcode-cli/packages/contracts/src/config/…            # contextCompression 配置域
packages/ui/src/settings/ContextCompressionSettingsSection.tsx
```

删除：`core/src/runtime/methods/sidecar-model-request.ts` 与其测试；阶段二里被上游版本替换掉的 magic-context 补丁。

## 详细实现步骤

分支：`beta/context-compression`（已从 `main` 切出）。回滚标签 `rollback/context-compression-start`（阶段一起点）；阶段二开始前再打 `rollback/before-upstream-align`。

**阶段一（已完成）**：移除 magic-context 并收口。

**阶段二：与上游对齐**

- Step 1 — phase-align — blocking: yes — qa: auto：按"压缩移除"系列提交的反向生成恢复清单（文件、接入点、测试、文案），区分"原样拿回"与"手工接回"两类，写成清单文档。
- Step 2 — phase-align — blocking: yes — qa: auto：恢复压缩引擎与契约（原样拿回）；撤销 T-M10 断言。
- Step 3 — phase-align — blocking: yes — qa: auto：手工接回接入点（回合循环、恢复与冷启动、回退交互、`/compact` 链路、投影、界面分隔行）。遇到停机点即停。
- Step 4 — phase-align — blocking: yes — qa: auto：取回被 magic-context 补丁改掉的上游代码（图片透传等）；`§N§` 剥离收敛为最小数据兼容垫片。
- Step 5 — phase-align — blocking: yes — qa: auto：删除旁路模型请求及其测试；记忆开关归零改写为正式约定；零残留门禁追加断言。
- Step 6 — phase-align — blocking: yes — qa: auto：全量门禁 + 上游压缩端到端测试 + 隔离桌面实例验证（分隔行、`/compact`、超长恢复）。

**阶段三：程序化压缩改造**（Step 6 已于 2026-12-19 通过：隔离桌面实例验证通过，`release-clean` 分支已推送）

- Step 7 — phase-design — blocking: yes — qa: user：补全 3.2 待定项并更新本 spec。（已完成，见 3.2 定稿记录）
- Step 8 — phase-core — blocking: yes — qa: auto：读透上游微压缩、提示过长恢复、`/compact` 三条链路；在微压缩上实现第一级（截断到上限、覆盖输入、按回合保护）与第二级（请求侧截掉最早回合）；两条提示；固定开销超限报错；移除摘要式压缩路径；`/compact` 与超长恢复改走程序化路径；空闲触发时长可配。
- Step 9 — phase-config — blocking: yes — qa: auto：`contextCompression` 配置域（类型、校验、默认值、写盘）；读写 RPC、services 方法、协议 schema。
- Step 10 — phase-ui — blocking: yes — qa: auto：设置页分区（两个阈值各一个数值框加单位下拉；保护区回合数、单字段字符上限、闲置分钟数三个数值字段）；用量面板显示两个阈值与本次请求的压缩/截断状态；中英文文案。
- Step 11 — phase-gates — blocking: yes — qa: auto：全量门禁；改写受行为变更影响的上游测试。
- Step 12 — phase-realdevice — blocking: no — qa: manual_user：隔离桌面实例验收：长会话触发两级压缩与提示、`/compact`、超长恢复、子代理与工作流子会话的请求里出现压缩痕迹、设置页读写、旧会话的 `§N§` 仍被正常剥离。
- Step 13 — phase-release — blocking: no — qa: manual_user：用户验收后决定合入 `main` 与发版。

## 测试策略

### 阶段二

- T-A1 — blocking: yes — 恢复清单里的文件全部到位，与上游参照逐文件一致或差异均有书面理由（Step 1/2/3）。
- T-A2 — blocking: yes — 上游压缩端到端测试（自动压缩、`/compact`、流式回退、冷恢复）全部通过（Step 6）。
- T-A3 — blocking: yes — 不带压缩标记的旧会话样本：读取、恢复、回退、导出均正常（Step 3）。
- T-A4 — blocking: yes — T-M10 改为断言压缩开关按上游语义生效（Step 2）。
- T-A5 — blocking: yes — 仓库里不存在 `sidecar-model-request`；零残留门禁通过（Step 5）。
- T-A6 — blocking: yes — 记忆开关：设置为开启时读出为关闭并落盘；系统提示词里不出现记忆段（Step 5）。
- T-A7 — blocking: yes — 图片与视频经 Read 读取后进入模型请求，与上游行为一致（Step 4）。
- T-A8 — blocking: yes — 旧回复的 `§N§` 标签在界面、查找索引、转录导出三处仍被剥离（Step 4）。
- T-A9 — blocking: yes — 既有回归（History 工具、默认模型、消息折叠、MCP 稳定性等优化迭代）全部仍通过（Step 6）。

### 阶段三（延续初版，编号不变）

- T-C1 — blocking: yes — 低于压缩阈值时原样返回，且返回数组与输入逐项同引用。
- T-C2 — blocking: yes — 超过压缩阈值：保护区之外的工具输入超长字段与工具结果被截断为占位，`id`/`name`/`toolCallId`/`toolName`/`isError` 不变，输入仍是合法 JSON 对象。
- T-C3 — blocking: yes — 保护区内的工具调用与结果完全不动。
- T-C4 — blocking: yes — 裁剪后仍超初始阈值：从最早的回合整回合移除，结果估算不超初始阈值；工具调用与其结果同进同退。
- T-C5 — blocking: yes — 上下文前缀与当前用户消息永不被移除。
- T-C6 — blocking: yes — 两条提示出现在正确位置，且不落在同一组工具结果中间。
- T-C7 — blocking: yes — 可调用工具清单里没有 `History` 时，提示文本不含"History"。
- T-C8 — blocking: yes — 幂等：同一输入两次结果逐项相等；输入条目未被修改。
- T-C9 — blocking: yes — 回合切分：连续多条工具结果归属同一回合；附件与提醒条目归属所在位置。
- T-C10 — blocking: yes — 配置校验：两种单位换算、混用比较、越界拒绝。
- T-C11 — blocking: yes — 触发判定基于当前运行历史的本地估算；第一级写回后下一轮判定为不触发，不抖动。
- T-C12 — blocking: yes — 摘要式压缩不存在：任何情况下都没有为压缩而发起的模型请求。
- T-C13 — blocking: yes — 空闲触发：闲置满 `idleMinutes` 触发第一级；`idleMinutes = 0` 时只有占用能触发。
- T-C14 — blocking: yes — 手动触发：`/compact` 不看压缩阈值执行第一级并产生分隔行事件；第一级后低于初始阈值时不执行第二级。
- T-C15 — blocking: yes — 固定开销超限：系统提示词加工具定义超过初始阈值时本轮失败并给出「初始阈值过小 或 MCP 工具配置过多」，不发起模型请求。
- T-C16 — blocking: yes — 提示过长恢复：报错后先第一级、再第二级、再截到只剩保护区逐级重试；全部失败才报错。
- T-C17 — blocking: yes — 写回边界：第一级后运行历史已截断；第二级后运行历史条数不变；会话库里的原始条目两级后都不变。
- T-I1 — blocking: yes — 子代理运行时配置含 `contextCompression` 且与父会话相同。
- T-I2 — blocking: yes — 脚本工作流子运行时与旧版工作流子运行时同样继承。
- T-I3 — blocking: yes — 对子运行时构造出的请求做端到端转换，压缩痕迹出现在子运行时自己的请求里。
- T-R3 — blocking: yes — `§N§` 剥离函数对旧样本行为不变（延续 T-A8）。
- T-R5 — blocking: yes — 旧设置里 `memoryEnabled: true` 在设置加载后被归零。
- T-R6 — blocking: yes — 快照与命令 schema 不含 `ctx*`、`usage.magicContext`；含压缩状态字段。
- T-R7 — blocking: yes — 配置 RPC 读写往返一致，非法值被拒绝且不写盘。
- T-R8 — blocking: yes — 界面设置表单纯函数：表单与配置映射、换算后 token 数显示、非法输入不写回。
- T-R9 — blocking: yes — 中英文文案键集合一致。

## 风险与回滚方案

1. **接入点冲突**（阶段二最大风险）：删除后分支独立演进两个半月。缓解：分"原样拿回/手工接回"两类；设停机点；两个回滚标签。
2. **取回上游版本时误伤本项目的优化**：缓解：逐文件判断改动理由，提交说明写明原修复版本号；T-A9 锁住既有回归。
3. **上游参照快照（10-20）与本分支基线有时间差**：恢复时以本仓库"压缩移除"提交的反向为准，快照用于核对；差异逐条记录。
4. **阶段二结束时分支会做摘要式自动压缩**：与用户意图不符，但不发布；阶段三关闭。若阶段三迟迟不做，beta 分支不可当日常版本。
5. **估算偏差**：略超可接受；阈值可配；用量面板显示估算占用与阈值。
6. **截断丢上下文**：提示消息指引用 History 找回；保护区默认 5 回合（用户 2026-12-19 改定）。工作流 actor 没有 History，文案如实说明不可恢复。
7. **两级都写回运行历史**：第一级截短的工具内容在本次进程内不再恢复，重启后按边界重建；第二级靠截断边界让冷启动与回退有据可依。History 始终能读到原文。
8. **上游同步**：恢复原生压缩后，上游包里的永久差异显著减少；剩余差异（History、默认模型等）照旧由 `UPSTREAM-SYNC.md` 指导。
9. **回滚**：所有工作在 `beta/context-compression`，`main` 不受影响；用户目录下的旧 magic-context 数据文件全程不删。
10. **运行中的会话不热更新阈值**：首版接受，设置页文案如实说明。
