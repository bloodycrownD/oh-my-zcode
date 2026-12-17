/**
 * Step 19b — bootstrap 侧的 magic-context 装配。
 *
 * ============================================================================
 * 这里是全仓唯一 import `@zcode/magic-context` 运行时值的地方，而且只在
 * `features.magicContext` 打开时才 import（`createZCodeApp` 用动态 import 调本文件
 * 的工厂）。原因见 `core/src/runtime/helpers/magic-context-turn-transform.ts` 的
 * 文件头：用户显式把 flag 关掉时，CLI 启动不应该把整棵 magic-context 模块图
 * 拉进内存。
 * ============================================================================
 *
 * 本文件负责三件事：
 *
 *   1. **投影**：ZCode `RuntimeMessageEntry[]` → magic-context `MessageLike[]`，
 *      跑 transform，再把结果**反投影**回 `RuntimeMessageEntry[]`。反投影是 ZCode
 *      侧的知识（ZCode 用 `kind:"attachment"` 与独立的 `role:"tool"` entry，而
 *      magic-context/OpenCode 把 tool 结果挂在一条 user 消息的 part 上），所以它
 *      必须写在 ZCode 侧而不是包内。
 *
 *   2. **TransformDeps 装配**（映射表见 `TRANSFORM_DEPS_MAPPING`）。
 *
 *   3. **失败分级**：完全照 B 组既有语义（上游 `plugin/messages-transform.ts` 的
 *      三档）——fail-closed 重抛 / LKG replay / fail-open 放行。本层不自创分类。
 *
 * ── TransformDeps 字段 → ZCode 能力（Step 19b 交接表）────────────────────────
 *
 *   db                              openDatabase(getMagicContextDatabasePath())
 *   tagger                          createTagger()
 *   scheduler                       createZCodeScheduler()：包内真身（S21）+ 键名映射
 *   contextUsageMap                 S24：宿主 usage recorder 的内存表（装配期 prime
 *                                   回上一轮落库读数）
 *   hostProcessLifetime             S24-fix：`"one-process-per-turn"`。ZCode CLI 一轮
 *                                   prompt 一个进程，所以包内 transform 的「首 pass
 *                                   usage 重置」必须走累积语义——不声明它，每一轮都
 *                                   会把上一轮的占用读数清成 0%（T-M2/T-M3/T-M6 的
 *                                   共同根因，见 MVP 报告 §3）。**保持硬编码不动**：
 *                                  改 per-session / 新增枚举的代价见下方 FORK 注释
 *                                   （bugfix-batch-20261011 / Step 2）
 *   settle 形态                      bugfix-batch-20261011 / Step 2：两处 settle
 *                                   （`settleInFlightHistorian` 与端口钩子
 *                                   `settleScheduledPass`）按 `processExitsAfterTurn`
 *                                   条件化——短驻（print / 未声明）前台有界等待，
 *                                   长驻（app-server / TUI）后台化，靠调度器自行
 *                                   publish + close 钩子 drain 收口。core turn-loop
 *                                   零改动
 *   clearReasoningAge               50（源 hook.ts 的 `?? 50`；clear_reasoning_age
 *                                   不在 E 组白名单）
 *   historyRefreshSessions /        装配层持有的 Set / Map（生产者 S20）
 *   pendingMaterializationSessions
 *   lastHeuristicsTurnId /
 *   commitSeenLastPass
 *   hiddenCompletionExecutor        S24：`createMagicContextHistorianHost` 造的 D-6
 *                                   sidecar executor；historian 模型三态 off（显式
 *                                   清空）或显式模型造不出来时**不装**，缺省/
 *                                   "inherit" 无条件装（见下「已知缺口」）
 *   historianRunnable               同上：有 executor 才 true
 *   historianModel /fallbackModels/ two_pass / maxTokens → 同一次装配从 E 组 schema
 *   historianTimeoutMs /                 读出并原样下发；historianModel 在 inherit
 *   getHistorianChunkTokens             模式下是**活值**（live 绑定，见 bindLiveModel）
 *   client                          不传 —— ZCode 无 PluginContext client
 *                                   （通知缝缺口 S20）
 *   hostRawMessages /               createRawMessageProvider：内存 borrow +
 *   hostMessageReconciliationSource session store 快照
 *   hostModelFallback               liveModelBySession —— ZCode 的「上次 assistant
 *                                   模型」等价物（`opencode-db-path` 不再使用）
 *   directory / projectPath         runtimeConfig.workingDirectory
 *   storeGeneration                 不传 —— ZCode 会话库既非 OpenCode v1 也非
 *                                   v2，跳过坐标 rebase
 *   cacheTtlConfig / protectedTokens / smartDrops / historyBudgetPercentage /
 *   executeThresholdPercentage / executeThresholdTokens
 *                                   config bridge 快照；**S23 起是真配置口**：
 *                                   bridge 订阅 `ConfigPort.observe(
 *                                   ConfigKey.MagicContext)`（全仓首个消费者），
 *                                   配置变更原地改写同一份 deps 对象，下一 pass 即生效
 *   liveModelBySession / getModelKey / getNotificationParams / getToolSetHash
 *                                   每 pass 用 turn-loop 传入的 model 刷新
 *
 * ── 已知缺口 ────────────────────────────────────────────────────────────────
 *   - historian executor：`createMagicContextTurnTransformOptions.createSidecarModel`
 *     缺席、`magicContext.historian.model` 显式清空（off）、或显式模型此刻造不出
 *     Model 时不装，`historianRunnable` 保持 false。缺省/`"inherit"` 则无条件装
 *     （impl-historian-inherit：折叠模型跟随会话模型，会话模型 turn 开始才绑得到）。
 *     「报错」与「装配炸掉」仍是两件事：装配期只可能是显式模型造不出来，那时记
 *     `historian_model_unavailable` 诊断后保持关闭。
 *   - 模型窗口几何（`models-dev-cache` / `window-geometry`）：包内模块级单例且没有
 *     注入缝，包外改不了（改包内是 S20 的特权）。S19b 让 transform 走自己的默认/检测
 *     回退，窗口偏小只会让阈值更保守，不会误发超大请求。
 *   - `contextUsageMap` 的生产者（S24）在宿主侧：后台 historian pass 因此能读到真实
 *     占用读数来解 protected-tail 边界（`readUsage`），不再需要 `usage:null` 的
 *     provisional-zero。真正没有读数时才回 `null`（不知道 ≠ 很空）。
 *   - 首 pass usage 重置的上游语义由 `hostProcessLifetime` 关掉（见上表）。
 *   - 配置面（D-12）已接线：写盘 `updateMagicContextInFileConfig`、内存
 *     `ConfigPort.set`、推送 `ConfigPort.observe` 三段齐备；桌面设置页的调用侧
 *     （Step 29）落地后才有用户可改的入口。
 *   - mc/BG-1（2026-10-10 调查，降级登记）：transform pass 是 turn-loop 插入点内的
 *     `await`（发 wire 前必须完成投影，设计使然），阈值命中时的大 pass（长会话全量
 *     投影）计入用户首 token 延迟。「turn 成功后后台预投影 + 下一 turn 走
 *     `lkg_replayed` 快路径」经调查**本期不落地**，四条不可行原因：①
 *     `registerLkgPersistence`（LKG durable hydration backend）生产零调用、且未出
 *     barrel 公共面——CLI「一进程一轮」下后台 pass 落的内存 slot 随进程退出消失、
 *     durable 行也无人 hydrate；② `lkg_replayed` 只是**失败分级**的 outcome
 *     （bootstrap `tryReplayLkg` 与包内 wrapper），成功 pass 没有「先试 replay」的
 *     入口；③ 在端口层 pre-replay 会让 LKG 固化（capture 只发生在 pass 内，replay
 *     后压缩永远不更新），必须新增「何时可 replay」判据，等价重写 scheduler 决策；
 *     ④ 补齐任何一块都要动 `magic-context/src/core/**` 上游逐字区主流程或扩 barrel
 *     面，违反「能不动包内就不动」的 FORK 纪律。降级收益替代：core 侧
 *     `magic_context.wire` 事件已补 `passDurationMs` 计时字段（见 core helper
 *     `runtime/helpers/magic-context-turn-transform.ts`），「pass 耗时是否计入首
 *     token 延迟」先有日志对照面；boot open 收敛（mc/OQ-1R，本文件
 *     `BOOT_OPEN_BUSY_TIMEOUT_MS`）已在同批次收口。后续若要重开：先接线
 *     hydration backend（扩 barrel：load），再评估成功路径快放的判据归属。
 */

import type {
  Logger,
  MagicContextPromptSectionResolver,
  MagicContextTurnTransform,
  MagicContextTurnTransformInput,
  MagicContextTurnTransformResult,
  RuntimeAttachmentEntry,
  RuntimeMessageEntry,
} from "@zcode/core";
import { isChinesePromptLanguage } from "@zcode/core";
import { buildMagicContextSectionZhCn } from "./magic-context-prompt-section-zh-cn.js";
import {
  getModelUsageContextTokens,
  type ModelMessageContent,
  type ModelMessageContentBlock,
  type ModelUsage,
  type SessionStorePort,
  type TraceContext,
} from "@zcode/contracts";
import { ConfigKey, type ConfigPort } from "@zcode/contracts";
import type { SessionMagicContextUsage } from "@zcode/shared/zcode-protocol-v4";
import {
  DEFAULT_MAGIC_CONTEXT_CONFIG,
  DegradedPassRefusalError,
  EmergencyFailClosedError,
  StorageBusyRefusalError,
  UnmanagedOverWindowError,
  UnresolvedHistoryBoundaryError,
  buildMagicContextSection,
  createConfigBridge,
  createPromptSurfaceRuntime,
  createRawMessageProvider,
  createScheduler as createPackageScheduler,
  createTagger,
  createTransform,
  drainHistorianSchedulerWithTimeout,
  getActiveCompartmentRun,
  getMagicContextDatabasePath,
  getMigrationOnOpenRefusal,
  getSchemaFenceRejection,
  healUnreachableCompartmentLedger,
  initializeMagicContextHost,
  isFailClosedBlockingError,
  isTransientSqliteError,
  isTransientStorageOpenError,
  loadPersistedUsage,
  MagicContextConfigSchema,
  noteEntry,
  openDatabase,
  projectRuntimeEntries,
  projectStoredMessage,
  promptSurfaceConfigIdentity,
  replayLkg,
  resolveLkgModelKeys,
  resolveModelKey,
  resolveProjectIdentityForSession,
  setMuralVisionProbe,
  setRawMessageProvider,
  snapshotRuntimeEntries,
  toolResultContentOf,
  updateSessionMeta,
  type ContextDatabase,
  type MagicContextConfig,
  type MessageLike,
  type MigrationOnOpenRefusal,
  type RawMessage,
  type Scheduler,
  type TransformDeps,
  type ZCodeRuntimeEntry,
} from "@zcode/magic-context";
import {
  createMagicContextHistorianHost,
  type CreateSidecarModel,
  type MagicContextHistorianHost,
} from "./magic-context-historian.js";
import { emitMagicContextTransformAbsent } from "./magic-context-absent-event.js";
import { readMagicContextUsageSummary } from "./magic-context-usage-summary.js";
import { inheritForkedSessionStateAtTurnStart } from "./magic-context-fork-inherit.js";

/** 包内 `createTransform` 的返回值形状（单测用桩实现替换它）。 */
export type ZCodeMagicContextTransform = (
  input: Record<string, never>,
  output: { messages: unknown[] },
) => Promise<void>;

export interface MagicContextTurnTransformOptions {
  /**
   * **冷**求值后的 effective 开关（`features.magicContext && magicContext.enabled`，
   * 见 spec 契约 8 与 `runtime-config.ts`）。false → 工厂直接返回 undefined：不开
   * bridge、不 import 模块图、不开 DB。
   *
   * 运行中切换走返回端口上的 `isEnabled()`，不是这里。
   */
  enabled: boolean;
  /**
   * FORK（S23 / D-12）：本 App 的配置口。提供时 config bridge 订阅
   * `ConfigPort.observe(ConfigKey.MagicContext)`，运行中改配置**下一 turn 即生效**，
   * 无需重启。
   *
   * 缺席时退回 S19b 的静态快照（只读 `configDomain`），保留给单测与不装配配置面的
   * embedder；生产装配（`create-app.ts`）一定传入。
   */
  configPort?: ConfigPort;
  /** `RuntimeConfig.magicContext` 参数域快照；仅在没有 `configPort` 时作为配置源。 */
  configDomain?: unknown;
  sessionId: string;
  workingDirectory: string;
  /**
   * FORK（bugfix-batch-20261011 / Step 1-2）：本进程是否「跑完一轮就退出」。
   *
   * 这是本文件两处 settle（`settleInFlightHistorian` 与端口钩子
   * `settleScheduledPass`）**唯一**的判据来源。三个入口经
   * `ZCodeAppOptions`（`app/types.ts`）把它显式透传进来：stdio 协议宿主与 TUI 是
   * 长驻进程 → `false`；`print`（`-p`）一次性进程 → `true`。取进程生命周期而不是
   * 「是不是桌面」，是因为 TUI 与 print 在 argv 上不可区分，只有入口自己知道。
   *
   * `true`（缺省）= 进程会退出，于是在这一轮交还控制权之前替 historian 等一个
   * 有界窗口（本批改动之前的逐行行为）；`false` = 进程长驻，两处 settle 都不阻塞
   * 前台——调度器契约自陈 fire-and-forget 自行 publish，优雅关闭时由
   * `registerClose` 的 drain 收口兜底（MF-05）。
   *
   * 缺省 `true` 是刻意的保守方向：不声明形态时按「进程会退出」处理，即便那是长驻
   * 进程，代价也只是一次多余的有界等待，而不是把在飞的折叠丢在半路。
   */
  processExitsAfterTurn?: boolean;
  /**
   * FORK（bugfix-batch-20261011 / Step 15，D5）：mural 的 **vision 判定源**。
   *
   * 为什么由宿主注入：包内 render-trigger 的 `modelKeyAcceptsImages` 上游读
   * `models-dev-cache` 的 apiCache，而本 fork 那条链零生产者（refresh 零调用者）——
   * 恒 false 会让整条移植的渲染路径成为死代码。判定改走**静态目录**
   * `ModelInputFormatData.supportsImage`（packages/shared/src/model-config.ts:51-59，
   * 与 contracts media-policy.ts:40 同一源），而「provider/model → properties」
   * 的解析只有持有 provider Registry 的宿主做得到，包内零包依赖碰不到共享目录。
   *
   * 契约：入参是 canonical `provider/model` 键（包内已做 pi 前缀规范化），
   * 返回 true 表示这个模型吃图。**未知即 false**（fail-closed，与上游「缺失
   * cache 条目不出图」同向）；缺席（不传）时包内同样按 false 处理——即整个
   * mural 渲染静默不触发，与 Step 15 之前的现场行为一致。
   *
   * 注入是进程级（包内 `setMuralVisionProbe`，与 `setRawMessageProvider` 同范式）：
   * 模型目录与会话无关，多会话共享同一份 Registry 视图。
   */
  muralVisionProbe?: (canonicalModelKey: string) => boolean;
  /** 读历史的第二数据源；缺席时 raw-message provider 只服务内存历史。 */
  sessionStore?: SessionStorePort;
  logger: Logger;
  /**
   * FORK（S24 / D-6）：`"provider/model"` → 一个可发请求的 `Model`。historian 的
   * sidecar 请求经它发出，缺席时 executor **不装**、`historianRunnable` 保持 false
   * （见 `createMagicContextHistorianHost`）。生产装配（`create-app.ts`）由
   * provider Registry + `modelFactory` 提供。
   */
  createSidecarModel?: CreateSidecarModel;
  /** 会话根 trace；sidecar 请求在它下面开子 span。 */
  traceContext?: TraceContext;
  /**
   * FORK（MF-05）：把本装配的**关闭钩子**交给装配层。
   *
   * 之前 `drainHistorianSchedulerWithTimeout` / `historian.shutdown` /
   * `bridge.dispose` 三件事没有任何生产调用方（config bridge 在
   * `config-bridge.ts` 里订阅 `ConfigPort` 且永不退订），于是会话/进程结束时
   * 在飞的 historian 不会被收口、订阅计数也不会归零。
   *
   * 装配层把它挂进 `session-facade.ts` 的 `close()` 链——**必须**在
   * `closeSessionResources` 之前：historian 的在飞请求要写库，而 store / execution
   * port 一旦先关，写库就落在已关闭的 store 上。
   *
   * 缺席（单测与不装 historian 的装配）= 不产生关闭钩子，行为与本 fork 之前逐行
   * 相同。
   */
  registerClose?(close: () => Promise<void>): void;
  /**
   * FORK（S24）：provider usage 的记录口。上游 OpenCode 的 plugin 在
   * `message.updated` 事件里写这张表，ZCode 没有 plugin 事件通道，于是这里由宿主
   * 从 `model_complete` 事件喂。**不接它等于永久 `percentage=0`**——scheduler 永远
   * `defer`，drop 与 historian 都不会启动（实测见 E2E 报告 T-M2 的 FAIL 记录）。
   * 缺席时退回 S19b 的空 Map，行为与那时逐行相同。
   */
  usageRecorder?: MagicContextUsageRecorder;
  /**
   * FORK（D-13）：预算摘要的出口。装配层（`create-app`）把它接到 v4 gateway 的
   * `updateMagicContextUsage`，于是 `usage.magicContext` 出现在桌面 ChatContextUsage
   * 面板上。
   *
   * **缺席 = 整条推送不存在**：CLI/TUI 前端没有 snapshot 投影层，不传它；没有它时
   * 本文件只多两个 `if (!sink) return`，DB 读写一次都不多。传 `null` 表示「读不到」，
   * 投影层据此删掉该键（面板整段收起），**不是**写一份全零。
   */
  onMagicContextUsage?: (usage: SessionMagicContextUsage | null) => void;
}

/**
 * FORK（D-13 / MF-11）：把一次预算摘要读数推给投影层，**绝不**让读失败变成静默。
 *
 * 读不出来时推 `null`——投影层据此删掉该键、面板整段收起。这不是可选的礼貌：
 * 之前的 `.catch(() => {})` 让面板停留在上一帧的读数上，用户看到的是「用量卡住
 * 了」，而真相是「这一轮没读到」。空 catch 的注释承诺与代码不一致，正是 MF-11 的
 * 全部内容。
 *
 * 不 await：UI 的用量面板必须永远不等一次 sqlite 读。`sink` 自己抛错也被就地消化
 * ——诊断面不参与这一轮的成败，更不该变成一条 unhandled rejection。
 */
export function pushMagicContextUsageSummary(
  read: () => Promise<SessionMagicContextUsage | null>,
  sink: (usage: SessionMagicContextUsage | null) => void,
): void {
  void read()
    .then(
      (usage) => {
        sink(usage);
      },
      () => {
        sink(null);
      },
    )
    .catch(() => {
      // sink 自己抛错：到这里读已经成功，吞掉即可。
    });
}

/**
 * FORK（e2e/R-2）：catalog 与 registry 都给不出 `properties.contextWindow` 时的
 * **保守默认窗口**（token）。
 *
 * 与包内 transform 的 `boundaryContextLimit` 兜底同值——那里在拿不到任何 limit
 * 时同样落到 128_000（见包内 transform 的边界解析）。方向上偏保守：窗口取小 ⇒
 * percentage 偏大 ⇒ 压缩宁可早一步；真发出去前 wire-estimate / emergency /
 * DegradedPassRefusalError 等通道仍会拦住超窗口请求，不会把裸历史发给 provider。
 *
 * 这是 e2e/R-2「二层兜底」的最后一层：第一层是模型自带的 `properties.contextWindow`
 * （catalog），第二层是装配层注入的「会话生效模型」registry 查询。三层都落空时用
 * 这里的值——percentage 从此永远算得出来，scheduler 不再因窗口缺席而恒 defer。
 */
export const MAGIC_CONTEXT_CONSERVATIVE_CONTEXT_WINDOW = 128_000;

/** e2e/R-2：保守默认窗口的 env 覆盖（诊断/实验通道，不是产品开关）。 */
export const MAGIC_CONTEXT_DEFAULT_CONTEXT_WINDOW_ENV =
  "ZCODE_MAGIC_CONTEXT_DEFAULT_CONTEXT_WINDOW";

/** 读出「可用的正数窗口」；非有限/非正数一律视为缺席（走下一层兜底）。 */
function positiveWindow(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * e2e/R-2 二层兜底：窗口的最终来源。每次求值都现读 env——测试改
 * `ZCODE_MAGIC_CONTEXT_DEFAULT_CONTEXT_WINDOW` 后下一次绑定即生效，不需要重建
 * recorder。
 */
function resolveConservativeContextWindow(env: NodeJS.ProcessEnv = process.env): number {
  return (
    positiveWindow(Number(env[MAGIC_CONTEXT_DEFAULT_CONTEXT_WINDOW_ENV])) ??
    MAGIC_CONTEXT_CONSERVATIVE_CONTEXT_WINDOW
  );
}

/** `TransformDeps.contextUsageMap` 的值形状（包内 `loadContextUsage` 读的那三个字段）。 */
export interface MagicContextUsageMapEntry {
  hasUsageTokens: boolean;
  lastResponseTime: number;
  updatedAt: number;
  usage: { inputTokens: number; percentage: number };
}

/**
 * provider usage 记录器（S24）。
 *
 * 它是 S19b 留下的 `contextUsageMap` 空表的**唯一生产者**，而且必须**两边都写**：
 *
 *   - **内存**：本进程这一轮读数。`loadContextUsage` 的快路径。
 *   - **session_meta**（`last_context_percentage` / `last_input_tokens` /
 *     `last_response_time`）：跨进程。CLI 每一轮 prompt 都是**一个新进程**，只写
 *     内存等于每轮从 0 开始——实测那样 scheduler 永远 `defer`，drop 与 historian
 *     一次都不启动。
 *
 * 跨进程那一半由 {@link MagicContextUsageRecorder.prime} 在装配期读回：CLI 每一轮
 * prompt 都是**一个新进程**，只写内存等于每轮从 0 开始——实测那样 scheduler 永远
 * `defer`，drop 与 historian 一次都不启动。读回之后本进程的第一 pass 就带着它，
 * 而 transform 的「首 pass 重置」在 `hostProcessLifetime:"one-process-per-turn"`
 * 下不再清零（S24-fix，见上面装配表的注与 MVP 报告 §3）。换模型时 transform 自己
 * 会 `contextUsageMap.delete(sessionId)`，所以这份读数不会跨模型生效。
 *
 * 落库时**同一笔**写上 `last_observed_model_key` / `last_usage_context_limit`：那是
 * 「这条读数在哪个模型、哪个窗口上量的」的凭据，transform 的换模型失效判据只看这两
 * 列（`lastObservedModelKey`）+ 那两列计出来的占比。
 *
 * 百分比的分母是**本轮真实模型的窗口**——装配期没有 turn，也就还没有这个事实，
 * 所以分母来自 `noteLiveModel`。
 *
 * ── e2e/R-2（窗口三源） ────────────────────────────────────────────────────────
 *
 * 死结原形：`record()` 的 `contextWindow === undefined` 恒 skip ⇒ percentage 恒
 * 0 ⇒ scheduler 恒 defer ⇒ 压缩一次不启动。而 `contextWindow` 的唯一来源
 * `noteLiveModel` 又只在 **pass 成功后**的 `notifyPassSucceeded` 被调用——pass 需要
 * percentage 才决定做不做事，percentage 又需要一次成功 pass 才拿得到窗口，鸡生蛋。
 * 用户实证的触发条件是「未设置历史/默认模型」：那条路径上模型的
 * `properties.contextWindow` 在 catalog/registry 里也缺席。
 *
 * R-2 的两半修法：
 *   ① 绑定提前——turn 开始（端口入口，pass 之前）即 `noteLiveModel(input.model)`，
 *      见 `createZCodeMagicContextTurnTransformPort` 的 `onTurnStart`；
 *   ② 窗口三源——模型自带 properties → 装配层兜底（会话生效模型的 registry
 *      查询，create-app 注入 `resolveFallbackContextWindow`）→ 保守默认/env
 *      （`MAGIC_CONTEXT_CONSERVATIVE_CONTEXT_WINDOW`）。
 */
export interface MagicContextUsageRecorder {
  /** 直接交给 `TransformDeps.contextUsageMap`。 */
  readonly contextUsageMap: Map<string, MagicContextUsageMapEntry>;
  /**
   * 装配期：把主会话上一次落库的读数读回内存，让本进程的第一 pass 就带着它。
   * 子代理会话没有自己的宿主 recorder，第一条 turn 的 `noteLiveModel` 会按需
   * 补读该 sessionId 的落库读数（同一个 db handle）。
   */
  prime: (db: ContextDatabase) => void;
  /**
   * 记住指定会话本轮真实模型的窗口与身份，作为百分比分母 +
   * `last_observed_model_key`。`sessionId` 缺省为主会话（保留旧调用面）。
   */
  noteLiveModel: (model: MagicContextRecorderModel, sessionId?: string) => void;
  /** 记一次指定会话的 provider usage。`contextUsed` 缺席（provider 未报）时**不写**。 */
  record: (input: { at?: number; usage: ModelUsage; sessionId?: string }) => void;
  /**
   * S24-fix：本进程当前已知的真实占用读数（内存优先，落库兜底），供后台 historian
   * pass 解 protected-tail 边界。**没有任何读数时返回 `null`**——「不知道」与「0」
   * 不是一回事，边界解算对两者的偏袒方向相反。
   */
  readUsage: (sessionId?: string) => MagicContextUsageMapEntry["usage"] | null;
  /**
   * FORK（D-13）：登记「本进程刚记下一次 provider usage」的观察者。
   *
   * 谁需要这个观察者？只有**把预算摘要推给投影层**的那条链：`last_input_tokens` /
   * `last_context_percentage` 是在 `record()` 里落库的，transform pass 结束那一刻它们
   * 还是上一轮的值。于是装配层在这里挂一个「读完就推」的回调，UI 才能在同一轮里看到
   * 新水位——挂成硬依赖反而会让 S19b 的单测（没有投影层）多出一条路径。
   *
   * 回调收到被记录的 sessionId：投影层只认主会话，子会话的读数不应覆盖主会话的
   * 用量面板。
   */
  onUsageRecorded: (listener: (sessionId: string) => void) => void;
}

/** `noteLiveModel` 只需要模型的这两处；用 Pick 免得装配层为了传值造一个 Model。 */
export interface MagicContextRecorderModel {
  providerId?: string;
  modelId?: string;
  properties?: { contextWindow?: number };
}

export function createMagicContextUsageRecorder(
  sessionId: string,
  logger?: Logger,
  options?: {
    /**
     * FORK（e2e/R-2 二层兜底）：模型自带 `properties.contextWindow` 缺席时的窗口
     * 解析。装配层（create-app）传入的闭包解析「会话生效模型」（显式选择 ?? 活默认，
     * 与 agent/C-1 的 `resolveConfiguredDefaultModelSelectionOf` 同源）并在
     * provider registry 里查它的窗口。返回 undefined 时落到保守默认/env 那一层。
     */
    resolveFallbackContextWindow?: () => number | undefined;
  },
): MagicContextUsageRecorder {
  const contextUsageMap = new Map<string, MagicContextUsageMapEntry>();
  const recordedListeners: Array<(sessionId: string) => void> = [];
  // 一个 AgentRuntime 进程服务父会话与它派生的子代理 / workflow actor；每条会话
  // 有自己的模型窗口与 modelKey，不能共用一份标量状态（否则子代理换模型会改写父
  // 会话的分母，父会话的读数也会被当成子代理的读数）。
  const sessionModel = new Map<string, { contextWindow: number; modelKey: string | null }>();
  const knownSessions = new Set<string>([sessionId]);
  const primedSessions = new Set<string>();
  let db: ContextDatabase | undefined;
  const note = (
    level: "debug" | "info",
    event: string,
    detail: Record<string, unknown>,
    targetSessionId = sessionId,
  ): void =>
    logger?.[level]("Magic context usage recorder", {
      module: "bootstrap",
      event,
      sessionId: targetSessionId,
      ...detail,
    });
  // 观察者异常不许打断记录：`record` 在事件扇出里被调用，一次读数失败已经不该
  // 让事件投递失败，监听者的失败更不该。
  const notifyRecorded = (targetSessionId: string): void => {
    for (const listener of recordedListeners) {
      try {
        listener(targetSessionId);
      } catch {
        // 纯展示面，吞掉。
      }
    }
  };
  const primeSession = (targetSessionId: string): void => {
    if (!db || primedSessions.has(targetSessionId)) return;
    primedSessions.add(targetSessionId);
    try {
      const persisted = loadPersistedUsage(db, targetSessionId);
      if (!persisted) return;
      contextUsageMap.set(targetSessionId, {
        usage: persisted.usage,
        updatedAt: persisted.updatedAt,
        lastResponseTime: persisted.updatedAt,
        // true = 这条读数带真 token（上一轮 provider 真的报过），transform 直接
        // 采信而不回表重算。见 `loadContextUsage` 的快路径。
        hasUsageTokens: true,
      });
      note("debug", "magic_context.usage_primed", { ...persisted.usage }, targetSessionId);
    } catch (error) {
      note(
        "info",
        "magic_context.usage_prime_failed",
        {
          detail: error instanceof Error ? error.message : String(error),
        },
        targetSessionId,
      );
    }
  };
  return {
    contextUsageMap,
    onUsageRecorded: (listener) => {
      recordedListeners.push(listener);
    },
    prime: (handle) => {
      db = handle;
      primedSessions.clear();
      for (const targetSessionId of knownSessions) primeSession(targetSessionId);
    },
    noteLiveModel: (model, targetSessionId = sessionId) => {
      // e2e/R-2：窗口三源——模型自带（catalog）→ 装配层兜底（会话生效模型的
      // registry 查询）→ 保守默认/env。原实现只认第一源，缺席时
      // `contextWindow` 保持 undefined，`record()` 于是恒 skip、percentage 恒 0
      // （用户实证场景：未设置历史/默认模型 ⇒ catalog 无窗口 ⇒ 压缩一次不启动）。
      // 现在三个来源都落空也有 128_000 兜底，`contextWindow` 恒为正数。
      const window =
        positiveWindow(model.properties?.contextWindow) ??
        positiveWindow(options?.resolveFallbackContextWindow?.()) ??
        resolveConservativeContextWindow();
      // S24-fix：`last_observed_model_key` 是 transform 换模型失效判据的**唯一**输入
      // （`persistedUsageBeforeResets.lastObservedModelKey`）。不写它，「换模型后用旧
      // 模型的占用去算新模型的阈值」这条路径就永远不触发。这里用包内 `resolveModelKey`
      // 而不是自己拼字符串——宿主另写一份 key 规范化迟早与包内漂移。
      const modelKey = resolveModelKey(model.providerId, model.modelId) ?? null;
      sessionModel.set(targetSessionId, { contextWindow: window, modelKey });
      knownSessions.add(targetSessionId);
      // 子会话（子代理 / workflow actor）可能带着上一次运行留下的落库读数恢复；
      // 首次为它绑模型时从同一个 db handle 补读一次。
      primeSession(targetSessionId);
    },
    record: ({ at = Date.now(), usage, sessionId: targetSessionId = sessionId }) => {
      const inputTokens = getModelUsageContextTokens(usage);
      const model = sessionModel.get(targetSessionId);
      const contextWindow = model?.contextWindow;
      const modelKey = model?.modelKey ?? null;
      // provider 没报 input（某些 sidecar/错误路径）时写 0 只会把「不知道」说成
      // 「很空」，而 0% 会让 scheduler 一直 defer——所以宁可保持上一次的读数。
      //
      // e2e/R-2：`contextWindow` 分支保留作防御（三源兜底后恒为正数，见
      // `noteLiveModel`），但不再是主跳过原因——R-2 之前它才是：未配置模型的
      // 会话每轮都在这里 skip，`usage_skipped` 的 `contextWindow: null` 与
      // `inputTokens: null` 是两道可区分的门（取证锚点见 spec）。
      if (inputTokens === undefined || contextWindow === undefined || contextWindow <= 0) {
        // 「没记上」是异常而不是常态：它意味着 transform 会一直看到 0% 并永远 defer。
        // 所以这条走 info 而不是 debug——默认日志级别下它必须看得见。
        note(
          "info",
          "magic_context.usage_skipped",
          {
            inputTokens: inputTokens ?? null,
            contextWindow: contextWindow ?? null,
          },
          targetSessionId,
        );
        return;
      }
      knownSessions.add(targetSessionId);
      const percentage = (inputTokens / contextWindow) * 100;
      note(
        "debug",
        "magic_context.usage_recorded",
        { inputTokens, contextWindow, percentage },
        targetSessionId,
      );
      contextUsageMap.set(targetSessionId, {
        usage: { inputTokens, percentage },
        updatedAt: at,
        lastResponseTime: at,
        // true = 这条读数带真 token，transform 直接采信而不回表重算
        // （`loadContextUsage` 的快路径）。
        hasUsageTokens: true,
      });
      if (!db) {
        notifyRecorded(targetSessionId);
        return;
      }
      try {
        updateSessionMeta(db, targetSessionId, {
          lastContextPercentage: percentage,
          lastInputTokens: inputTokens,
          lastResponseTime: at,
          // S24-fix：这两列与前两列必须**同一笔**落库。`last_observed_model_key` /
          // `last_usage_context_limit` 是「上一次读数是在哪个模型、哪个窗口上量的」
          // 的凭据；缺了它们，下一个进程读到这条读数时无法判断它属于自己还是上一个
          // 模型（换模型失效路径静默失效，见 MVP 报告 §6.3）。
          ...(modelKey === null ? {} : { lastObservedModelKey: modelKey }),
          lastUsageContextLimit: contextWindow,
        });
      } catch (error) {
        // 落库失败只影响下一个进程的第一 pass，本进程这一轮仍用内存读数。
        note(
          "info",
          "magic_context.usage_persist_failed",
          {
            detail: error instanceof Error ? error.message : String(error),
          },
          targetSessionId,
        );
      }
      // 落库之后才通知：观察者要读的就是刚落库的那几列。
      notifyRecorded(targetSessionId);
    },
    readUsage: (targetSessionId = sessionId) => contextUsageMap.get(targetSessionId)?.usage ?? null,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 反投影：MessageLike[] → RuntimeMessageEntry[]
// ─────────────────────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

interface ToolPart {
  type: "tool";
  callID?: unknown;
  tool?: unknown;
  providerExecuted?: unknown;
  state?: { status?: unknown; input?: unknown; output?: unknown; error?: unknown };
}

function isToolPart(part: unknown): part is ToolPart {
  return isRecord(part) && part.type === "tool";
}

/** 结果态的 tool part 过滤器——必须带类型谓词，否则 filter 只会给出 `unknown[]`。 */
function isCompletedToolPart(part: unknown): part is ToolPart {
  return isToolPart(part) && (part.state?.status === "completed" || part.state?.status === "error");
}

function isAttachment(entry: RuntimeMessageEntry): entry is RuntimeAttachmentEntry {
  return entry.kind === "attachment";
}

function textOf(parts: readonly unknown[]): string {
  return parts
    .filter(isRecord)
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => String(part.text))
    .join("\n\n");
}

/** m[0] 注入的壁画 part 形状（上游 inject-compartments.ts `prependM0M1Messages`）：
 *  `{ type: "file", mime: "image/png", url: dataUrl, synthetic: true }`。 */
function isSyntheticImageFilePart(
  part: Record<string, unknown>,
): part is Record<string, unknown> & { mime: string; url: string } {
  return (
    part.type === "file" &&
    typeof part.mime === "string" &&
    part.mime.startsWith("image/") &&
    typeof part.url === "string" &&
    part.url.length > 0
  );
}

/**
 * FORK（bugfix-batch-20261011 / Step 15，D5）：从 synthetic head 的 parts 里提取
 * **图片**块，转成 provider-neutral 的 {@link ModelImageContentBlock}。
 *
 * 为什么需要它：mural 渲染链（本批 D5）把项目记忆壁画渲染成 PNG data URL，由包内
 * `inject-compartments` 以上述 `file` part 注入 m[0] head。反投影原来只取 text
 * part，图片会被静默丢掉——「渲染了但模型永远看不到」。这里把 image part 提出来
 * 放进 attachment 的 `mediaBlocks`（core `RuntimeAttachmentEntry` 的本批新增字段），
 * 由 core 的 provider 请求投影追加进 user message content。
 *
 * 无图片 part 时返回 undefined：attachment 形状与改动前逐字节一致（可选字段缺席），
 * 所有既有比较/落盘路径零变化。
 */
function mediaBlocksOf(parts: readonly unknown[]): ModelMessageContentBlock[] | undefined {
  const blocks: ModelMessageContentBlock[] = [];
  for (const part of parts) {
    if (!isRecord(part)) continue;
    if (isSyntheticImageFilePart(part)) {
      blocks.push({ type: "image", mediaType: part.mime, dataUrl: part.url });
      continue;
    }
    // 直接的 image part（mediaType + dataUrl）同样接受：块联合是封闭的，多认一种
    // 已注册形状不改变「未知 type 惰性忽略」的透传语义。
    if (
      part.type === "image" &&
      typeof part.mediaType === "string" &&
      typeof part.dataUrl === "string" &&
      part.dataUrl.length > 0
    ) {
      blocks.push({ type: "image", mediaType: part.mediaType, dataUrl: part.dataUrl });
    }
  }
  return blocks.length > 0 ? blocks : undefined;
}

function contentBlocksOf(parts: readonly unknown[]): ModelMessageContentBlock[] {
  const blocks: ModelMessageContentBlock[] = [];
  for (const part of parts) {
    if (!isRecord(part) || part.type === "tool") continue;
    if (part.type === "text" && typeof part.text === "string") {
      blocks.push({ type: "text", text: part.text });
      continue;
    }
    if (part.type === "reasoning" && typeof part.text === "string") {
      blocks.push({
        type: "reasoning",
        text: part.text,
        ...(isRecord(part.providerOptions)
          ? { providerOptions: part.providerOptions as Record<string, unknown> }
          : {}),
      });
      continue;
    }
    // image / video / file / resource_link / 未来新增的块：正投影是 `{...block}`
    // 拷贝，这里再拷一次即回到原值。ZCode 的块联合是封闭的，所以未知 `type`
    // 必须经 `unknown` 过渡——magic-context 的透传语义（"按 type 收窄，未知即惰性"）
    // 只有这样才能表达。
    blocks.push({ ...part } as unknown as ModelMessageContentBlock);
  }
  return blocks;
}

function normalizeContent(content: ModelMessageContent): ModelMessageContentBlock[] {
  const blocks =
    typeof content === "string"
      ? content.length > 0
        ? [{ type: "text" as const, text: content }]
        : []
      : [...content];
  // 空 text block 与「没有 content」在 wire 上等价：正投影把 `""` 变成
  // `[{type:"text",text:""}]`，不归一化就会把每一条空回复误判成"被改写"。
  return blocks.filter((block) => !(block.type === "text" && block.text.length === 0));
}

function sameContent(left: ModelMessageContent, right: ModelMessageContent): boolean {
  const leftBlocks = normalizeContent(left);
  const rightBlocks = normalizeContent(right);
  if (leftBlocks.length !== rightBlocks.length) return false;
  return leftBlocks.every((block, index) => {
    const other = rightBlocks[index];
    return other !== undefined && JSON.stringify(block) === JSON.stringify(other);
  });
}

/**
 * 重建后的消息与原始 entry 等价时**复用原始 entry 对象**。
 *
 * 这是 m[0]/m[1] 与 cache 前缀稳定性的关键：transform 没碰过的消息必须以原对象
 * （连同 `metadata.source` / `tokens` / `cacheControl`）进入双投影，否则每一 pass
 * 都会因对象身份变化而抖动。
 *
 * 这里**不复用**包里的 `projectMessageUnchanged` 作为判定：它对带 toolCalls 的
 * assistant 一律返回 false（于是每 pass 都重建、丢掉 metadata 与 cacheControl 落点），
 * 又对纯文本 user 消息只看 role、不看内容（于是 §N§ 打标会被静默丢弃）。本函数是
 * `rebuildEntry` 的严格镜像：任何"重建后与原消息不同"的情形都判定为已改动。
 */
function isUnchanged(message: MessageLike, original: RuntimeMessageEntry): boolean {
  // FORK（Step 15 / D5）：attachment 的正投影是「text part + 每条 mediaBlock 一个
  // synthetic part」（包侧 projectRuntimeEntry 同款）。计数规则与包侧
  // `projectMessageUnchanged` 保持一致：1 个 text + N 个 media part 计入未改动。
  // 纯文本附件（N=0）仍是 parts.length === 1，与改动前逐字节等价。
  if (isAttachment(original)) {
    const expectedMediaCount = original.mediaBlocks?.length ?? 0;
    return (
      message.parts.length === 1 + expectedMediaCount &&
      isRecord(message.parts[0]) &&
      message.parts[0]!.type === "text" &&
      message.parts.every((part, index) => index === 0 || !isRecord(part) || part.type !== "text")
    );
  }
  const source = original.message;
  const parts = message.parts;
  const toolResults = parts.filter(isCompletedToolPart);

  // ZCode 的 tool 结果是独立 entry；正投影把它折成一条 user 消息上的 tool part。
  if (source.role === "tool") {
    if (toolResults.length !== 1 || message.info.role !== "user") return false;
    const only = toolResults[0]!;
    if ((only.state?.status === "error") !== (source.isError === true)) return false;
    if (only.callID !== source.toolCallId || only.tool !== (source.toolName ?? "")) return false;
    // FORK（magic-context-tool-media-roundtrip / Step 3）：还原的唯一实现在包的
    // `toolResultContentOf`；本函数与 `rebuildEntry` 必须同源，否则带媒体的条目每 pass
    // 都被判成「已改写」。readonly 块数组与 contracts 的闭合联合不兼容，经 unknown 过渡。
    return sameContent(toolResultContentOf(only) as unknown as ModelMessageContent, source.content);
  }

  if (message.info.role !== source.role) return false;
  if (parts.some(isToolPart) && source.role !== "assistant") return false;
  if (!sameContent(contentBlocksOf(parts), source.content)) return false;

  const calls = source.role === "assistant" ? parts.filter(isToolPart) : [];
  const expected = source.toolCalls ?? [];
  if (calls.length !== expected.length) return false;
  return calls.every((call, index) => {
    const want = expected[index];
    return (
      want !== undefined &&
      call.callID === want.id &&
      call.tool === want.name &&
      JSON.stringify(call.state?.input) === JSON.stringify(want.input)
    );
  });
}

function rebuildEntry(
  message: MessageLike,
  original: RuntimeMessageEntry | undefined,
): RuntimeMessageEntry {
  const parts = message.parts;
  const metadata = original && !isAttachment(original) ? original.metadata : undefined;
  const toolResults = parts.filter(isCompletedToolPart);
  // magic-context 把 tool 结果挂在一条 user 消息上，ZCode 建模为独立
  // `role:"tool"` entry —— 按 OpenCode 的 `toModelMessages` 规则拆回去。
  if (toolResults.length > 0 && message.info.role === "user") {
    const only = toolResults[0]!;
    const failed = only.state?.status === "error";
    return {
      message: {
        role: "tool",
        content: toolResultContentOf(only) as unknown as ModelMessageContent,
        toolCallId: typeof only.callID === "string" ? only.callID : "",
        toolName: typeof only.tool === "string" ? only.tool : "",
        ...(failed ? { isError: true } : {}),
      },
      ...(metadata ? { metadata } : {}),
    };
  }

  const content = contentBlocksOf(parts);
  const role = message.info.role === "unknown" ? "user" : (message.info.role ?? "user");
  const calls = role === "assistant" ? parts.filter(isToolPart) : [];
  return {
    message: {
      role: role as "user" | "assistant" | "system" | "tool",
      content: content.length === 0 ? "" : content,
      ...(calls.length === 0
        ? {}
        : {
            toolCalls: calls.map((call, index) => ({
              id: typeof call.callID === "string" ? call.callID : `mc_call_${index}`,
              name: typeof call.tool === "string" ? call.tool : "",
              input: call.state?.input,
              ...(call.providerExecuted === true ? { providerExecuted: true } : {}),
            })),
          }),
    },
    ...(metadata ? { metadata } : { metadata: { source: "legacy_synthetic" as const } }),
  };
}

function magicContextAttachment(message: MessageLike): RuntimeMessageEntry {
  const mediaBlocks = mediaBlocksOf(message.parts);
  return {
    kind: "attachment",
    content: textOf(message.parts),
    // FORK（Step 15 / D5）：壁画 PNG 走 mediaBlocks 上路（见 mediaBlocksOf）。
    ...(mediaBlocks === undefined ? {} : { mediaBlocks }),
    metadata: { source: "magic_context" },
  };
}

/**
 * m[0]/m[1] 的落位。
 *
 * 正投影把它们 unshift 到数组最前，而 ZCode 的 system prompt 是 `entries[0]`。
 * 照搬会让"注入上下文"排在 system 指令之前——OpenCode 里不存在这个差异（它的
 * system prompt 不在 messages 里）。所以这里把它们挪到**开头连续 system 段之后**：
 * 既保住"本轮之前"的语义，又不改 provider projection 的任何规则
 * （`reorderAttachmentLikeEntries` 见到 provider-visible 的 meta attachment 只会
 * 维持它相对前一个 bubble stop 的位置）。
 */
function hoistHeadsAfterSystemPrefix(entries: RuntimeMessageEntry[]): {
  entries: RuntimeMessageEntry[];
  headPositions: number[];
} {
  const isHead = (entry: RuntimeMessageEntry | undefined): boolean =>
    entry !== undefined && isAttachment(entry) && entry.metadata.source === "magic_context";
  if (!isHead(entries[0])) {
    return {
      entries,
      headPositions: entries.flatMap((entry, index) => (isHead(entry) ? [index] : [])),
    };
  }
  let headCount = 0;
  while (headCount < entries.length && isHead(entries[headCount])) headCount += 1;
  const heads = entries.slice(0, headCount);
  const rest = entries.slice(headCount);
  let systemCount = 0;
  while (systemCount < rest.length) {
    const candidate = rest[systemCount]!;
    if (isAttachment(candidate) || candidate.message.role !== "system") break;
    systemCount += 1;
  }
  return {
    entries: [...rest.slice(0, systemCount), ...heads, ...rest.slice(systemCount)],
    headPositions: Array.from({ length: heads.length }, (_, index) => systemCount + index),
  };
}

function projectMagicContextEntries(
  messages: readonly MessageLike[],
  originals: ReadonlyMap<string, RuntimeMessageEntry>,
): { entries: RuntimeMessageEntry[]; syntheticHeadPositions: number[] } {
  const flat: RuntimeMessageEntry[] = [];
  for (const message of messages) {
    if (message.info.syntheticHead === true) {
      flat.push(magicContextAttachment(message));
      continue;
    }
    const original =
      typeof message.info.id === "string" ? originals.get(message.info.id) : undefined;
    flat.push(
      original && isUnchanged(message, original) ? original : rebuildEntry(message, original),
    );
  }
  const { entries, headPositions } = hoistHeadsAfterSystemPrefix(flat);
  return { entries, syntheticHeadPositions: headPositions };
}

// ─────────────────────────────────────────────────────────────────────────────
// Scheduler
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 包内 `features/magic-context/scheduler.ts` 的真身（S21 落地）消费 camelCase 的
 * `SchedulerConfig`，而本文件持的是 snake_case 的 `MagicContextConfig`——这里只做
 * 键名映射，判据（brand-new session 跳过、tokens 模式换算 contextLimit 等）全部
 * 归包内权威实现。原 Step 19b 的最小版 scheduler 已随真身落地删除。
 */
function createZCodeScheduler(config: MagicContextConfig): Scheduler {
  return createPackageScheduler({
    executeThresholdPercentage: config.execute_threshold_percentage,
    ...(config.execute_threshold_tokens === undefined
      ? {}
      : { executeThresholdTokens: config.execute_threshold_tokens }),
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// RawMessageProvider 的持久历史半边
// ─────────────────────────────────────────────────────────────────────────────

interface StoredRow {
  raw: RawMessage;
  timeCreated: number;
  id: string;
  /** 1-based 的存储序（ordinal）。 */
  ordinal: number;
}

function toStoredRows(
  messages: readonly {
    info: {
      id: string;
      role: string;
      time?: { created?: number; completed?: number };
      summary?: unknown;
      finish?: string;
    };
    parts: readonly unknown[];
  }[],
  sessionId: string,
): StoredRow[] {
  return messages.map((message, index) => {
    const created =
      typeof message.info.time?.created === "number" ? message.info.time.created : index;
    return {
      raw: projectStoredMessage({
        id: message.info.id,
        role: message.info.role,
        parts: message.parts,
        sessionId,
        createdAt: created,
        completedAt: message.info.time?.completed,
        summary: message.info.summary !== undefined,
        ...(message.info.finish === undefined ? {} : { finish: message.info.finish }),
      }) as unknown as RawMessage,
      timeCreated: created,
      id: message.info.id,
      ordinal: index + 1,
    };
  });
}

/**
 * 按 ordinal 切一页。ordinal 是 1-based 的存储序（ZCode 的
 * `sequence is null, sequence, time_created, rowid`），与 `SessionStorePort.messages()`
 * 的顺序一致，因此 ordinal 在两侧是同一个位置。
 */
function pageFromRows(
  rows: readonly StoredRow[],
  afterOrdinal: number,
  limit: number,
  finalWatermark: number,
): RawMessage[] {
  const page = rows.filter((row) => row.ordinal > afterOrdinal && row.ordinal <= finalWatermark);
  return page.slice(0, Math.max(0, Math.floor(limit))).map(withOrdinal);
}

/** `projectStoredMessage` 产出的 `MessageLike` 补上 ordinal 即成 `RawMessage`。 */
function withOrdinal(row: StoredRow): RawMessage {
  return { ...row.raw, ordinal: row.ordinal } as RawMessage;
}

// ─────────────────────────────────────────────────────────────────────────────
// 装配
// ─────────────────────────────────────────────────────────────────────────────

/**
 * ⑤-5a 结构化事件面：transform **缺席**（不是「跑了但没做事」）时发一条
 * `magic_context.transform_absent`（logger.warn 级），带机器可判的 `reason`。
 *
 * 为什么需要它：⑤ 的本机取证显示桌面 app-server 进程开库成功、但 transform 从未
 * 创建/从未执行，且该缺席**完全静默**——0 条 transform pass、0 条失败日志、0 条
 * storage 事件，用户完全看不出「压缩已停机」。三条缺席路径全部发事件后，桌面
 * 日志/事件面第一次能回答「为什么没有压缩」（细分词表见 leaf 模块的文件头）。
 *
 * mc/A-1 / mc/C-orch-1：发射点收敛到零依赖 leaf
 * `magic-context-absent-event.ts`——本模块在 flag 关时**不被加载**（装配门的
 * 成本纪律），disabled 事件不可能由它发出，而 create-app 侧另写一条同形状的
 * logger.warn 会让事件名/reason 词表分裂成两处无类型约束的字面量。leaf 零依赖，
 * 装配层静态 import 它没有启动成本。工厂内只保留直构/测试路径的发射：
 *
 *   - `disabled`       ：**生产由 create-app 侧发射**（见那里的 enabled gate
 *                        else 分支）；本分支保留给直构/测试
 *   - `db_null:<细分>` ：本工厂的 openDatabase 返回 null 路径（细分见
 *                        `describeStorageUnavailability`）
 *   - `import_failed`  ：装配层（create-app.ts）动态 import 本模块失败（5b）
 *
 * 语义边界（fail-closed 契约不受影响，事件只是可观测性）：
 *   - import_failed：发事件后**照旧 throw**（保留 fail-closed 性状）；
 *   - disabled / db_null：发事件后照旧 return undefined 降级；db_null 且
 *     `fail_closed_blocking=true` 时同样**先发事件、再 throw**。
 */
// （发射实现见 ./magic-context-absent-event.ts 的 emitMagicContextTransformAbsent）

/**
 * 把 `openDatabase` 的 null 归到可行动的细分上（供 `db_null:<细分>` 的 reason）。
 *
 * 优先级与包内一致（migration_guard → schema_fence → storage_failure），守卫见
 * 包内 `storage-unavailable-reason.ts:24`：**migration 且确有阻塞进程（或不可读
 * 文件）** 才判 migration_guard——只有一条 migration 记录但零 blockers 时不误判
 * （unreadable+空 pids 两处结论必须相同，mc/C-1）。刻意**不在 bootstrap 侧 import
 * 那个 helper：它未出包公共面，为本文件一个 reason 字符串去扩公共面不划算；这里用
 * 已导出的 `getMigrationOnOpenRefusal` / `getSchemaFenceRejection` 两个 accessor
 * 现拼（模块级状态由最近一次 open 写入，每次 open 前都会被清空，因此拿到 null 时
 * 它们就是权威细分）。
 *
 * busy/瞬时类不在此列：那是 openDatabase 的 **throw** 路径（cause 链分类见
 * `isTransientStorageOpenError`），由上面的有界重试负责，不会以 null 形态到达
 * 本函数。
 *
 * `refusal` 参数是测试缝（仅测试缝，不扩运行时面）：缺省读模块级状态（与生产零参
 * 调用逐行等价），表驱动用例可直接注入夹具，免去为一条细分去伪造整个 open 场景。
 */
export function describeStorageUnavailability(
  refusal: MigrationOnOpenRefusal | null = getMigrationOnOpenRefusal(),
): {
  reason: "db_null:migration_guard" | "db_null:fence" | "db_null:pending_or_unclassified";
  detail: string;
} {
  // 与包内 storage-unavailable-reason.ts:24 同形守卫：migration 记录在场但毫无
  // 阻塞证据（serverPids/blockingProcesses 皆空且没有 unreadableFile）时不判
  // migration_guard——包内只在「挡着迁移的活进程确定存在」时给这个 kind。
  if (
    refusal &&
    ((refusal.blockingProcesses?.length ?? refusal.serverPids.length) > 0 || refusal.unreadableFile)
  ) {
    return {
      reason: "db_null:migration_guard",
      detail: `magic-context.db migration on open refused: database v${refusal.persistedVersion} blocked by ${refusal.serverPids.length} live server process(es) on an older build`,
    };
  }
  const fence = getSchemaFenceRejection();
  if (fence) {
    return {
      reason: "db_null:fence",
      detail: `magic-context.db schema fence rejected: database v${fence.persistedVersion} is newer than this build supports (v${fence.supportedVersion})`,
    };
  }
  return {
    reason: "db_null:pending_or_unclassified",
    detail:
      "magic-context.db could not be opened (pending async open competing for the same path, or an unclassified refusal)",
  };
}

/**
 * ⑤-5a：boot 开库的退避序列（毫秒）。
 *
 * 值与包内 `migrations.ts` 的 `MIGRATION_LOCK_RETRY_DELAYS_MS`
 * （[1s,2s,4s,8s,15s]）的**前 4 档**一致；那个常量是模块私有符号、未出包公共面，
 * 不为一次 import 去扩公共面，因此这里按同一序列复制前 4 档并在本注释登记出处
 * （若包内序列调整，两处需同步）。上界语义同样对齐包内
 * `runMigrationsWithRetry`：delays.length + 1 次尝试。
 */
const MAGIC_CONTEXT_BOOT_OPEN_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;

/**
 * OQ-1R：**重试档** open 的单次尝试 `busy_timeout` 上界（ms）。
 *
 * 两档语义（与 spec r4 澄清一致）：
 *   - **重试档**（boot 装配，本文件唯一使用者）：每次尝试 1s 就让出，配合退避
 *     序列 [1s,2s,4s,8s]，最坏链长 ~15s（=4×1s + 4 档退避），收敛进 boot 预算。
 *     改前每尝试各叠包内默认 `BOOT_SQLITE_BUSY_TIMEOUT_MS=5s`，最坏 ~40s——
 *     远超 15s boot 预算，且 boot 装配期 `await` 工厂整段阻塞前台。
 *   - **非重试档**（`run-ctx-command.ts` / `ctx-context.ts` / `host/ctx-status.ts`
 *     的生产 open）：**不传该参**，天然保持包内默认 5s——用户主动敲 `/ctx-*`
 *     命令时容忍一次更长的等待。
 *
 * 1000 经包内 `resolveBootBusyTimeoutMs`（storage-db.ts:256-260）被
 * `BOOT_SQLITE_BUSY_TIMEOUT_MS=5000` 钳制时原样通过（< 上界），语义即「1s」。
 */
const BOOT_OPEN_BUSY_TIMEOUT_MS = 1_000;

/**
 * ⑤-5a：boot 开库的**有界** busy 重试。
 *
 * 只对 busy/瞬时类失败重试：5e 之后 `openDatabase` 的 catch 以 `{ cause }` 保留了
 * 底层错误，`isTransientStorageOpenError` 在 cause 链上按类型与 code 判定
 * （`SqliteAcquisitionBusyError` / `MigrationLockBusyError` / `isTransientSqliteError`），
 * **不靠 message 文本猜**。schema fence、ABI 不匹配、路径不可写、迁移体失败等
 * 确定性失败立即重抛，由装配点按 `fail_closed_blocking` 契约处理——重试绝不把
 * fail-closed 偷换成静默降级。
 *
 * fence / migration guard / pending 竞争是 openDatabase 的**确定性 null**（不抛），
 * 天然不进本函数，装配点照旧走 `db_null` 降级路径。
 *
 * 工厂本身是 async，直接 `await` sleep，不冻宿主、也不必改走 `openDatabaseAsync`。
 *
 * `delaysMs` / `sleep` 是测试缝（与 `runMigrationsWithRetry` 的同名选项同一手法）：
 * 生产装配只传 logger，用上面的生产序列。
 *
 * OQ-1R：`open` thunk 收一个**单次尝试 busy_timeout**（ms）参数。helper 不自己调
 * `openDatabase`——thunk 由调用方提供，参数让「重试档 1s / 非重试档默认 5s」的
 * 两档语义留在调用点（工厂传 {@link BOOT_OPEN_BUSY_TIMEOUT_MS}，测试可注入任意值
 * 或直接断言收到的值）。`openBusyTimeoutMs` 缺省即重试档生产值 1s。
 */
export async function openMagicContextStorageWithBusyRetry(
  open: (busyTimeoutMs: number) => ContextDatabase | null,
  options: {
    logger: Logger;
    delaysMs?: readonly number[];
    sleep?: (delayMs: number) => Promise<void>;
    /** OQ-1R：递给 `open` 的单次尝试 busy_timeout（ms）；缺省 = 重试档 1s。 */
    openBusyTimeoutMs?: number;
  },
): Promise<ContextDatabase | null> {
  const delaysMs = options.delaysMs ?? MAGIC_CONTEXT_BOOT_OPEN_RETRY_DELAYS_MS;
  const openBusyTimeoutMs = options.openBusyTimeoutMs ?? BOOT_OPEN_BUSY_TIMEOUT_MS;
  const sleep =
    options.sleep ?? ((delayMs: number) => new Promise<void>((r) => setTimeout(r, delayMs)));
  const totalAttempts = delaysMs.length + 1;
  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    try {
      return open(openBusyTimeoutMs);
    } catch (error) {
      // 不是 busy/瞬时（fence 之外的确定性失败）⇒ 原样上抛，fail-closed 语义不变。
      if (!isTransientStorageOpenError(error)) throw error;
      const delayMs = delaysMs[attempt - 1];
      // 序列耗尽：上界到顶，维持「重试后仍失败就抛」的 fail-closed 终态。
      if (delayMs === undefined) throw error;
      options.logger.warn("Magic context storage open is busy; retrying with backoff", {
        module: "bootstrap",
        event: "magic_context.storage_open_retry",
        reason: "storage_busy_retry",
        attempt,
        totalAttempts,
        retryInMs: delayMs,
        detail: error instanceof Error ? error.message : String(error),
      });
      await sleep(delayMs);
    }
  }
  // 不可达：循环内每条路径都 return/throw。给 TypeScript 一个确定的收尾。
  throw new Error("[magic_context] storage open retry exhausted without a verdict");
}

/**
 * FORK（bugfix-batch-20261011 / Step 13，D1 的宿主侧装配层）：
 * `## Magic Context` 段的 resolver。
 *
 * 这个模块是 bootstrap 里**唯一** import magic-context 包的地方（`features.magicContext`
 * 关时它整棵都不被动态 import），所以 11 参装配只能落在这里——core 的 context builder
 * 是同步的且不许 import 包，端口形状见 core
 * `runtime/helpers/magic-context-prompt-section.ts`。
 *
 * 三个装配决定，逐条给出依据：
 *
 * ① **每次调用现读配置**（而不是闭包缓存一份）。调用点是 core 的
 *    `createContextBuilderFromSnapshot`，它在每次 context 前缀重算时重建，因此参数对象
 *    不可能过期；缓存配置域反而会让设置页改 preset/memory 开关后要等一个额外的失效点。
 *
 * ② **dreamer / temporal / caveman 三臂恒 false**，各自有裁定出处：dreamer=N3（ZCode
 *    agent 进程无 cron 宿主）；temporal 与 caveman 在 fork 里没有任何 `deps.
 *    experimentalTemporalAwareness` / `deps.cavemanTextCompression` 供给（transform 的
 *    这两个字段 bootstrap 从不填，恒 undefined），开着就是在提示词里描述不存在的管道。
 *    三个都是 `buildMagicContextSection` 的默认值，这里显式传 false 是为了让「不传」与
 *    「传 false」在代码里不可区分地成立——注释即裁定。
 *
 * ③ **guidance/preset 每次现解**，不做 epoch 缓存：端口签名没有 sessionId（core 不该
 *    为了一个缓存键把会话身份递给 prompt 装配），而 context 前缀重算本来就不是热路径。
 *    上游的 epoch 缓存服务的是「system hook 与 Rust adapter 在同一 epoch 内看到同一份
 *    字节」——fork 没有 Rust adapter，这条理由不存在；guidance 文件的用户编辑因此直接热读
 *    （重复告警由 prompt-surface runtime 自己的去重集合收口，不会刷日志）。
 */
export function createMagicContextPromptSectionResolver(options: {
  configPort?: ConfigPort;
  /** 无配置口时的静态域（S19b 遗留路径，生产路径恒有 configPort）。 */
  configDomain?: unknown;
  logger?: Logger;
}): MagicContextPromptSectionResolver {
  const logger = options.logger;
  const warn = (message: string): void => {
    logger?.warn("Magic context prompt surface warning", {
      module: "bootstrap",
      event: "magic_context.prompt_surface_warning",
      reason: message,
    });
  };
  const promptSurfaceRuntime = createPromptSurfaceRuntime({ warn });
  let lastConfigNotice: string | null = null;

  const readConfig = (): MagicContextConfig => {
    const raw = options.configPort
      ? options.configPort.get(ConfigKey.MagicContext)
      : options.configDomain;
    const parsed = MagicContextConfigSchema.safeParse(raw ?? {});
    if (parsed.success) return parsed.data;
    // 坏域按 schema 缺省走，并在**同一条坏因**上只记一次：context 前缀每次重算都会
    // 走到这里，逐次 warn 会把日志刷成噪声。
    const reason = parsed.error.issues.map((issue) => issue.message).join("; ");
    if (lastConfigNotice !== reason) {
      lastConfigNotice = reason;
      logger?.warn("Magic context config rejected; prompt surface uses schema defaults", {
        module: "bootstrap",
        event: "magic_context.prompt_surface_config_defaulted",
        detail: reason,
      });
    }
    return DEFAULT_MAGIC_CONTEXT_CONFIG;
  };

  return (input) => {
    const config = readConfig();
    // guidance/preset 每次现解：guidance 覆盖文件按用户编辑热读（epoch 缓存的等价物是
    // prompt-surface runtime 自己的告警去重），context 前缀重算本来就不是热路径。
    const selection = promptSurfaceRuntime.resolveGuidance(config.prompt_surface, input.modelKey);

    // FORK（用户裁定 2026-10-11）：中文语言走 fork 侧 zh 孪生（结构与上游逐分支镜像，
    // 见 magic-context-prompt-section-zh-cn.ts 头注维护契约）；其余值/缺席走上游英文
    // 逐字实现，字节不变。preset/override 的解析两条路径共享（selection 不分语言）。
    const sectionBuilder = isChinesePromptLanguage(input.language)
      ? buildMagicContextSectionZhCn
      : buildMagicContextSection;

    return sectionBuilder(
      null,
      0,
      input.ctxReduceCallable,
      // ② 三臂恒 false（N3 + 无供给），见文件头。
      false,
      false,
      false,
      input.subagentMode,
      input.language,
      // `memory.enabled`（Step 11 白名单 / 上游默认 on）的**运行期消费点**：false 时段
      // 落 MEMORY_GUIDANCE 与 MEMORY_GUIDANCE_LIGHT。core 不持这一位，本行是它唯一的
      // 读者；`<project-memory>` 那半边由包内 transform 的 `deps.memoryConfig` 消费。
      config.memory.enabled,
      selection.preset,
      selection.primaryOverride,
    );
  };
}

/**
 * FORK（bugfix-batch-20261011 / Step 14）：prompt-surface 的 preset 分档描述求值器。
 *
 * `prompt_surface.default` / `prompt_surface.models` 在这之前**没有任何运行期消费者**：
 * 设置页写下去、schema 校验通过、ConfigPort 广播到位，然后什么都不会发生——模型看到的
 * 永远是 full 档工具描述。本函数把配置接到 core 的工具注册链（`registerBuiltInTools` 的
 * `magicContextToolDescription` 选项），light 档时四个 ctx_* 工具的描述换成紧凑文案。
 *
 * 为什么用求值器而不是把描述表传进去：light 文案的唯一权威是包侧
 * `tools/light-descriptions.ts`（宿主不得自抄），而「用户 `tool_descriptions` 覆盖 >
 * light 目录 > full 原文」这套优先级已经在包侧 `resolveRegistration().descriptionFor`
 * 里排好。本函数只做两件事：现读配置域、把 modelKey 递进去。
 *
 * 每次调用现读配置（与 prompt-section resolver 同一条理由）：调用点是工具注册（runtime
 * 构造与 embedded-search 分支刷新各一次），不是热路径；而预热缓存会让「刚改的 preset
 * 下一次注册才生效」这件事失去可解释性。
 */
export function createMagicContextToolDescriptionResolver(options: {
  configPort?: ConfigPort;
  /** 无配置口时的静态域（S19b 遗留路径，生产路径恒有 configPort）。 */
  configDomain?: unknown;
  logger?: Logger;
}): (input: { toolId: string; fullDescription: string; modelKey?: string }) => string {
  const logger = options.logger;
  const warn = (message: string): void => {
    logger?.warn("Magic context prompt surface warning", {
      module: "bootstrap",
      event: "magic_context.prompt_surface_warning",
      reason: message,
    });
  };
  const promptSurfaceRuntime = createPromptSurfaceRuntime({ warn });
  let lastConfigNotice: string | null = null;

  const readConfig = (): MagicContextConfig => {
    const raw = options.configPort
      ? options.configPort.get(ConfigKey.MagicContext)
      : options.configDomain;
    const parsed = MagicContextConfigSchema.safeParse(raw ?? {});
    if (parsed.success) return parsed.data;
    const reason = parsed.error.issues.map((issue) => issue.message).join("; ");
    if (lastConfigNotice !== reason) {
      lastConfigNotice = reason;
      logger?.warn("Magic context config rejected; prompt surface uses schema defaults", {
        module: "bootstrap",
        event: "magic_context.prompt_surface_config_defaulted",
        detail: reason,
      });
    }
    return DEFAULT_MAGIC_CONTEXT_CONFIG;
  };

  return (input) => {
    const config = readConfig();
    const registration = promptSurfaceRuntime.resolveRegistration(
      config.prompt_surface,
      input.modelKey,
    );
    return registration.descriptionFor(input.toolId, input.fullDescription);
  };
}

export async function createMagicContextTurnTransform(
  options: MagicContextTurnTransformOptions,
): Promise<MagicContextTurnTransform | undefined> {
  // T-M8（Step 19a/23）：门控是**装配层**的判断，且必须是第一句——关着时既不建
  // bridge、也不 import magic-context 模块图、更不开 DB。这一行之下的一切都与
  // Phase 1 基线无关，所以关着时行为逐行等价。
  //
  // ⑤-5a：关着也是一种「缺席」，必须留下可观测痕迹——桌面日志/事件面据此能回答
  // 「为什么没有压缩」，而不是像取证时那样 0 条 transform pass 且 0 条告警。
  // 语义照旧：发事件后 return undefined，不建 bridge、不开 DB。
  //
  // mc/A-1：**生产由 create-app 侧发射 disabled**（flag 关时本模块根本不加载，
  // 只有那边发得出事件）；本分支保留给直构/测试（如 test-boot-busy-retry T4
  // 绕开装配门直调工厂的场景）。
  if (!options.enabled) {
    emitMagicContextTransformAbsent(
      options.logger,
      "disabled",
      "features.magicContext / magicContext.enabled is false; no bridge, no database, no transform",
    );
    return undefined;
  }

  // S15 遗留 #6：`initializeMagicContextHost()` 必须在任何 DB 写之前。装配层把本
  // 工厂放在 flag 判定之后，是因为 flag off 时整条链路（含本文件的动态 import）
  // 都不该发生——那时不存在任何 magic-context DB 写，契约因此自动成立。
  initializeMagicContextHost();

  // FORK（bugfix-batch-20261011 / Step 15，D5）：mural vision 判定源注入。必须在
  // 任何 transform pass 之前——pass 内的 m0 物化会同步调 `resolveMuralWire`。
  // 每次调用工厂都整份设置（含 undefined 清空）：多会话/重入场景下 probe 的归属
  // 必须是「本次装配的宿主能力」，而不是第一个装配过的会话残留。
  setMuralVisionProbe(options.muralVisionProbe);

  const bridge = createConfigBridge(createConfigSource(options), {
    // 写入了一个通不过 schema 的域值时，bridge 保留 last-known-good 并把原因交给
    // 这里——降级方向是「这次改动没生效」，而不是「功能被关掉」。
    onReloadFailure: (failure) =>
      options.logger.warn("Magic context config reload rejected; keeping last known good", {
        module: "bootstrap",
        event: "magic_context.config_reload_failed",
        detail: failure.error,
      }),
  });
  const config = bridge.getSnapshot().effective ?? DEFAULT_MAGIC_CONTEXT_CONFIG;

  // FORK（MF-05）：bridge 一旦建立就持有 `ConfigPort` 的订阅，退订与否必须有
  // 主人。下面三条提前 return 都要走同一个 dispose。
  const disposeBridge = (): void => bridge.dispose();

  // ⑤-5a：busy/瞬时失败经 `openMagicContextStorageWithBusyRetry` 有界重试
  // （退避序列 = 包内 MIGRATION_LOCK_RETRY_DELAYS_MS 前 4 档），上界后仍失败照旧
  // 抛给下面的 fail-closed 契约；确定性失败（fence/guard 之外的 ABI、不可写等）
  // 不重试、原样上抛。fence / migration guard / pending 竞争是确定性 **null**，
  // 走下面的 db_null 分支，与重试无关。
  //
  // OQ-1R：open 显式传**重试档**单次尝试上界 1s——退避序列与内建 busy_timeout
  // 此前叠加成最坏 ~40s（4 次尝试 × 5s），远超 15s boot 预算；1s 档把最坏链长压到
  // ~15s。非重试路径的 open（/ctx-* 命令）不传该参，保持包内默认 5s。
  const db = await openMagicContextStorageWithBusyRetry(
    (busyTimeoutMs) =>
      openDatabase({
        dbPath: getMagicContextDatabasePath(),
        busyTimeoutMs,
      }),
    { logger: options.logger, openBusyTimeoutMs: BOOT_OPEN_BUSY_TIMEOUT_MS },
  );
  if (!db) {
    // 细分 fence / migration_guard / pending_or_unclassified：同一个「库没开出来」，
    // 运维动作完全不同，reason 必须是机器可判的。
    const unavailability = describeStorageUnavailability();
    // ⑤-5a：db_null 缺席**先发事件**再决定降级还是抛错——默认
    // fail_closed_blocking=true 时 :816-818 先 throw，事件不能因此缺席
    // （「带着原因响亮地失败」正是可观测性的落点）。
    emitMagicContextTransformAbsent(options.logger, unavailability.reason, unavailability.detail);
    if (config.fail_closed_blocking !== false) {
      throw new Error(`[magic_context] ${unavailability.detail} (fail_closed_blocking=true)`);
    }
    // 旧名 storage_unavailable → storage_unavailability，与 transform_absent
    // 成对（absent=为什么没有 transform，unavailability=库为什么开不出来）；
    // 已检索零消费者，改名不影响任何消费面。
    options.logger.warn("Magic context storage unavailable; transform stays inert", {
      module: "bootstrap",
      event: "magic_context.storage_unavailability",
      detail: unavailability.detail,
    });
    // DB 开不出来时没有 historian、没有调度器，但 bridge 的 ConfigPort 订阅已
    // 建立——不 dispose 就等于给一个永不会生效的订阅留个尾巴。
    disposeBridge();
    return undefined;
  }

  // deps 必须是**同一个活对象**：包内 transform 每个 pass 都重新读
  // `deps.cacheTtlConfig` / `deps.executeThresholdPercentage` 等字段，所以这里把
  // 配置字段挂在一个稳定引用上，热生效时原地改写即可；重建 deps 反而会让已经
  // 持有的 transform 继续看旧闭包。
  //
  // historian 装配（S24 / D-6）在这里发生一次：executor + `historianRunnable`
  // 一起进 deps。后台调度器与 `/ctx-recomp` runner 的注册也发生在同一个工厂里
  // ——它们必须在任何一条 `/ctx-*` 命令与任何一次 turn 之前就位。
  const historian = createMagicContextHistorianHost(config, {
    logger: options.logger,
    db,
    sessionId: options.sessionId,
    workingDirectory: options.workingDirectory,
    // S24-fix：后台 pass 的 protected-tail 边界改用真实读数（recorder 记的那一份，
    // 装配期 prime 时是上一轮落库的值）。没有 recorder 时保持 `undefined` → 边界解
    // 拿 `null`，与 S24 的 provisional-zero 行为逐字相同。
    ...(options.usageRecorder === undefined
      ? {}
      : {
          readLiveUsage: (sessionId: string) => options.usageRecorder?.readUsage(sessionId) ?? null,
        }),
    ...(options.createSidecarModel === undefined
      ? {}
      : { createSidecarModel: options.createSidecarModel }),
    ...(options.traceContext === undefined ? {} : { traceContext: options.traceContext }),
  });

  // 装配期把上一次落库的读数读回内存。CLI 一轮 prompt 一个进程，所以这一行是
  // 「第二轮起 transform 才看得见压力」的全部原因（见 recorder 的文件注释）。
  options.usageRecorder?.prime(db);

  // FORK（D-13）：预算摘要的两个推送时机。这里**不做** await——UI 的用量面板必须
  // 永远不等一次 sqlite 读；推的是 side state，晚一帧只影响面板的新鲜度。
  //
  //   ① pass 成功：compartments / dropped / 上下文缓存命中都在这一轮落定。
  //   ② provider usage 落库：usedTokens / usedPercent 的新水位在这一刻才写进
  //      `session_meta`，pass 结束那一刻读到的还是上一轮的数。
  const publishUsageSummary = (): void => {
    const sink = options.onMagicContextUsage;
    if (!sink) return;
    pushMagicContextUsageSummary(
      async () => (await readMagicContextUsageSummary(db, options.sessionId)).usage,
      sink,
    );
  };
  // 投影层的 usage 回调只认识本 App 的主会话（`workspace-model-runtime.ts` 闭包固定
  // 用主 sessionId 调 `updateMagicContextUsage`）；子代理 / workflow actor 的读数仍
  // 落各自的 session_meta 并驱动自己的 transform，但不能覆盖主会话面板。
  options.usageRecorder?.onUsageRecorded((recordedSessionId) => {
    if (recordedSessionId === options.sessionId) publishUsageSummary();
  });

  const deps = buildTransformDeps(config, db, options, historian);
  // ③ 热生效（D-12 第三段）：bridge 订阅 ConfigPort，配置变更即 bump
  // generation/digest 并把新域原地写进 deps。下一个 turn 的第一次 pass 就读到新值
  // ——这就是 spec Step 16 的验收判据（不重启）。
  bridge.onChange((event) => {
    applyConfigToDeps(deps, event.snapshot.effective);
    options.logger.info("Magic context config reloaded", {
      module: "bootstrap",
      event: "magic_context.config_reloaded",
      generation: event.snapshot.generation,
      changedKeys: event.changedKeys,
    });
  });

  const transform = createTransform(deps);

  // FORK（用户裁定 2026-10-11「首发消息卡顿优化」）：首轮 pass 预热。
  //
  // 实测（diag-first-send-latency.mjs + t1 窗口 CPU profile，隔离临时库）：首轮 pass
  // ~1.4s、热路径 13-19ms。差值两块——
  //   ① 93%：ai-tokenizer 的 claude encoding（2.3MB CJS）首个非空 estimateTokens 时
  //      同步加载/编译（~850ms，read-session-formatting.ts 上游刻意懒加载）；memory/
  //      preset 配置二分不影响它，配置无关节。
  //   ② 余量：`resolveProjectIdentityForSession` 的同步 git 子进程（git-dir / verify
  //      HEAD / 根提交 rev-list）与冷文件探测，每目录每进程一次（无 git 目录的临时
  //      库上为 0，真实仓库上数百 ms）。
  // 两者原本都发生在「会话第一条消息」的 model step 前置段，直接计入首 token 延迟。
  //
  // 这里在工厂建完后异步预热 git/目录身份：把成本搬进 app 启动窗口（desktop 长驻
  // 进程在用户建会话/输入前有充裕空闲）。用 setImmediate 而非 queueMicrotask：让已
  // 排队的宏任务（如恰在启动尾已提交的首条消息）先走，预热不插队。不 await——boot
  // 15s 预算不为预热加码；失败不抛（identity 本就是非抛出语义），未预热成功时首轮
  // pass 按既有懒加载语义照旧，只是退回原行为。
  //
  // FORK（冷开优化，回移自 1.1.x `30803e4f`）：这里原本还 `preloadTokenizer()`。
  // 那是 2.2MB 的 claude 词表，V8 同步编译实测 1579.7ms（本机 1.0.32 实测；上游
  // 记录 1586~1807ms），编译期间占住主线程，把同窗口到达的 host RPC 全部压在队列
  // 里——正是"打开会话后一段时间没反应"的直接来源。删掉后 tokenizer 退回既有懒
  // 加载语义：首个真正需要计数的 pass 才编译，冷开窗口内不再付这笔钱。
  setImmediate(() => {
    try {
      resolveProjectIdentityForSession(options.workingDirectory);
    } catch {
      // 非抛出语义下的双保险：任何意外都不许影响启动路径。
    }
  });

  /**
   * FORK（e2e/R-2）：把本轮实际执行模型绑给两个消费者——后台 protected-tail 边界
   * 的输入，以及 usage recorder 的百分比分母（缺了分母，占比就永远算不出来）。
   *
   * 绑定时机有两处，缺一不可：
   *   - **turn 开始**（`onTurnStart`，pass 之前）：这是 R-2 的核心。原实现只在
   *     pass 成功后绑定，形成鸡生蛋死结——pass 的 scheduler 决策要读 percentage，
   *     percentage 的分母又只在 pass 成功后才有；第一轮/失败轮永远算不出占比，
   *     scheduler 恒 defer（用户实证：未设置历史/默认模型时不压缩）。
   *   - **pass 成功后**（`notifyPassSucceeded`，保留）：turn 中途换模型的场景仍能
   *     在当轮末尾刷新。提前绑定只会让这两处更准，不会互相覆盖出错——同一个
   *     `input.model`，幂等。
   */
  const bindLiveModel = (
    model: MagicContextTurnTransformInput["model"],
    sessionId: string = options.sessionId,
  ): void => {
    historian.noteLiveModel(model, sessionId);
    // FORK（impl-historian-inherit）：inherit 模式下折叠模型 = 会话模型，而包内
    // transform 每个 pass 从 `deps.historianModel` 现读（包内 transform.ts:1771
    // `historianRun?.model ?? deps.historianModel`）。deps 是本工厂持有的活对象
    // （与 `applyConfigToDeps` 同一套原地改写纪律），所以 live 绑定刷新必须落到
    // 同一处，否则 transform 只会看到装配期的空值。输出上限同理：它按 live 模型
    // 声明的 maxOutputTokens 夹紧（historian host 的 getter 给活值）。
    if (historian.historianModelMode === "inherit") {
      const resolved = historian.getHistorianModel(sessionId);
      if (resolved === undefined) {
        delete deps.historianModel;
      } else {
        deps.historianModel = resolved;
      }
      const maxOutputTokens = historian.getHistorianMaxOutputTokens(sessionId);
      if (maxOutputTokens === undefined) {
        delete deps.historianMaxOutputTokens;
      } else {
        deps.historianMaxOutputTokens = maxOutputTokens;
      }
    }
    options.usageRecorder?.noteLiveModel(model, sessionId);
  };
  const notifyPassSucceeded = (
    model: MagicContextTurnTransformInput["model"],
    sessionId: string = options.sessionId,
  ): void => {
    bindLiveModel(model, sessionId);
    // fire-and-forget：本行绝不 await。调度器自己合并同会话的连续触发、自己 drain、
    // 自己 abort——让 UI 等一个可能跑几十秒的 historian 是错的。
    // 这里必须用**本次 transform 的 sessionId**：子代理与 workflow actor 每一轮都是
    // 独立会话，通知成主会话只会给父会话排一次空 pass，子会话自己的账本永远不动。
    historian.historianScheduler?.notifyTurnSuccess({ sessionId });
    // D-13 ①：这一 pass 刚改过主会话的 compartments / dropped / 缓存块时才推面板。
    if (sessionId === options.sessionId) publishUsageSummary();
  };
  // FORK（MF-05）：会话/进程关闭时按 **drain → shutdown → dispose** 的顺序收口。
  //
  //   ① drain（有界）：在飞的那次后台 pass 先跑完，让它的 publish 与 drain 预留真正
  //      落库——「一进程 = 一轮」下这一步不做就等于把尾账留给下一个进程。
  //   ② shutdown：停调度 + abort 在飞的 sidecar 请求（MF-03 补上 signal 之后它才
  //      真的停得下来）。
  //   ③ dispose：退掉 bridge 对 `ConfigPort` 的订阅，订阅计数归零。
  //
  // 三步都必须在 `closeSessionResources` **之前**：historian 要写库，而那时 store /
  // execution port 还开着。
  options.registerClose?.(async () => {
    if (historian.historianScheduler !== undefined) {
      await drainHistorianSchedulerWithTimeout(
        historian.historianScheduler,
        HISTORIAN_SETTLE_TIMEOUT_MS,
      );
    }
    historian.shutdown();
    disposeBridge();
  });

  const port = createZCodeMagicContextTurnTransformPort(transform, {
    getConfig: () => bridge.getSnapshot().effective ?? DEFAULT_MAGIC_CONTEXT_CONFIG,
    options,
    db,
    // e2e/R-2：**turn 开始即绑定**实际执行模型（pass 之前）。门控与
    // `onPassSucceeded` 同源：两个消费者（historian 边界 + usage recorder）
    // 任一在场就挂。historian 的 `noteLiveModel` 只记一个数，runnable=false 时盲记
    // 无害；recorder 缺席时 `bindLiveModel` 内部自动跳过那一半。
    ...(historian.historianScheduler === undefined && options.usageRecorder === undefined
      ? {}
      : { onTurnStart: bindLiveModel }),
    // 两个消费者都不在时**不挂**回调：Step 19b 的单测走的就是这条路径，它必须与
    // S19b 逐行相同。
    ...(historian.historianScheduler === undefined && options.usageRecorder === undefined
      ? {}
      : { onPassSucceeded: notifyPassSucceeded }),
    // FORK（MF-04）：调度器那一次 pass 也需要有界 settle。`notifyTurnSuccess` 本身
    // 仍是 fire-and-forget（不该让 UI 等一次可能几十秒的 historian），但**进程会
    // 退出**——于是在这一轮交还控制权之前，替它等一个有界的窗口。
    //
    // FORK（bugfix-batch-20261011 / Step 2）：钩子**无条件装配**，「要不要等」由
    // 端口按 `processExitsAfterTurn` 决定（见 `settleScheduledPass` 的形参注释与
    // 端口入口）。之所以不在这里按形态「不装配」：判据两处各写一次就会在将来只改
    // 一处的午后静默分叉；端口是唯一的阻塞决策点，装配只负责把 drain 那个动作递
    // 过去。长驻形态下这个闭包不被调用，本身零成本。
    //
    // `notifyTurnSuccess` 的 `in_flight` no-fire 在长驻形态是**预期行为**而不是
    // 故障：端口不再前台等这一次 pass，于是下一轮 turn 成功时上一轮可能还在飞，
    // 包内调度器按 coalescing 语义记 `in_flight` 后丢弃同一个 raw head 的重复请求
    // （`historian-scheduler.ts` 的 `process()`）。`getLastNoFireCause` 会稳定显示
    // `in_flight`——运维据此判断「折叠在进行中」，不得当故障修；真的要等它在飞的
    // 那一次，走 close 钩子的 drain（MF-05）。
    ...(historian.historianScheduler === undefined
      ? {}
      : {
          settleScheduledPass: () =>
            drainHistorianSchedulerWithTimeout(
              historian.historianScheduler as NonNullable<typeof historian.historianScheduler>,
              HISTORIAN_SETTLE_TIMEOUT_MS,
            ),
        }),
  });
  // FORK（MF-01）：端口上的活值开关。core 每个 turn 现读它，于是设置页把
  // `magicContext.enabled` 关掉后**下一个 turn**就不再插桩，而不必重启进程。
  //
  // 数据源刻意是 bridge 自己的快照而不是 `runtimeConfig`：那份 config 是装配期的
  // 冻结副本，而这里的快照被 `ConfigPort` 订阅持续更新，正是「活值」的那一半。
  // `enabled` 缺席按 schema 缺省 true 处理。
  const isEnabled = (): boolean =>
    (bridge.getSnapshot().effective ?? DEFAULT_MAGIC_CONTEXT_CONFIG).enabled !== false;
  return Object.assign(port, { isEnabled });
}

/**
 * D-12 第二段与第三段之间的桥：`ConfigPort` → 包内 `MagicContextConfigSource`。
 *
 * 签名对齐的两处细节（实测 `adapters/src/config/index.ts`）：
 *   - `ConfigPort.observe()` 不接受 key，它返回 `ConfigObserver`，key 在
 *     `.subscribe(key, handler)` 上。因此这里每次 `read()` 取一次 observer 再订阅，
 *     而不是 `observe(key, cb)`。
 *   - `subscribe` 的 handler 是 `(value, prev) => void`，包的 source 只要
 *     `() => void`（它自己会重新 `read()`），所以用 `() => void` 包一层，
 *     **不**把回调参数透传过去——那会让 bridge 拿到上一次的快照当新值。
 *   - `ConfigPort.set` 传的是整域值，`get(key)` 原样返回（无校验），所以
 *     `read()` 不需要自己拼装 `{}`；域校验是 bridge 的活（失败即保留 last-known-good）。
 */
function createConfigSource(options: MagicContextTurnTransformOptions): {
  read: () => unknown;
  subscribe: (listener: () => void) => () => void;
} {
  const configPort = options.configPort;
  if (!configPort) {
    // S19b 遗留的静态源：没有配置口时读一次快照，永不推送。
    return {
      read: () => options.configDomain ?? {},
      subscribe: () => () => {},
    };
  }
  return {
    read: () => configPort.get(ConfigKey.MagicContext),
    subscribe: (listener) =>
      configPort.observe().subscribe(ConfigKey.MagicContext, () => listener()),
  };
}

/**
 * 把一份已校验的配置原地写进 TransformDeps 的配置派生字段。
 *
 * 只覆盖包内声明为「配置来源」的那些字段；`db` / `tagger` / `contextUsageMap` 等
 * 运行期状态不动。`scheduler` 是唯一例外——它在装配时按当时配置闭包捕获了阈值，
 * 所以换成每 pass 现读配置的版本（见 `createZCodeScheduler`）。
 *
 * historian 字段**故意不在这里**（含 `historianModel`）：executor 与模型三态是
 * 装配期一次性决定的（`createMagicContextHistorianHost`），改 `historian.model`
 * 的热更新要重建 executor，属于装配层而非 deps 层的事——与本次改动之前一致，
 * 下一个进程生效。inherit 模型的**每 turn live 刷新**走 `bindLiveModel`，与本
 * 函数的热更新是两条互不干扰的路。
 */
function applyConfigToDeps(deps: TransformDeps, config: MagicContextConfig): void {
  deps.cacheTtlConfig = config.cache_ttl;
  if (config.protected_tokens === undefined) {
    delete deps.protectedTokens;
  } else {
    deps.protectedTokens = config.protected_tokens;
  }
  deps.smartDrops = config.smart_drops;
  deps.historyBudgetPercentage = config.history_budget_percentage;
  deps.executeThresholdPercentage = config.execute_threshold_percentage;
  if (config.execute_threshold_tokens === undefined) {
    delete deps.executeThresholdTokens;
  } else {
    deps.executeThresholdTokens = config.execute_threshold_tokens;
  }
  deps.scheduler = createZCodeScheduler(config);
  // FORK（bugfix-batch-20261011 / Step 12）：prompt-surface 域进 deps。包内 transform 每
  // pass 现读 `deps.promptSurface`（与 cacheTtlConfig 同一套「活对象原地改写」纪律），
  // 所以设置页改 preset / models / tool_descriptions / guidance_override_path 都在下一
  // 个 pass 生效，不需要重建 transform。
  deps.promptSurface = config.prompt_surface;
  // FORK（bugfix-batch-20261011 / Step 13）：`memory.enabled` 的 transform 侧消费点。
  // 包内 transform 用它决定 `<project-memory>` 注不注入（`memoryEnabled: deps.memoryConfig?.enabled`，
  // 见包内 transform.ts 的 m0/m1 装配）以及 historian 分舱的 Issue #44 自动提升门。
  // 此前该字段从未被填过 → 恒 undefined → 记忆注入面在运行期是**关**的，这正是本批缺陷④
  // 「只接了压缩半边」的现场症状之一。另两个字段（injectionBudgetTokens / autoPromote）
  // 上游缺省 4000 / true，本 fork 的白名单不登记它们（Step 11 已裁定：只落有消费者的
  // 字段），因此按上游缺省直填并在此登记，不开新的配置入口。
  deps.memoryConfig = {
    enabled: config.memory.enabled,
    injectionBudgetTokens: MEMORY_INJECTION_BUDGET_TOKENS_DEFAULT,
    autoPromote: MEMORY_AUTO_PROMOTE_DEFAULT,
  };
  // FORK（bugfix-batch-20261011 / Step 15，D5）：`mural.enabled` 的 transform 侧
  // 消费点。包内 transform 把它带进 m0/m1 装配（`muralEnabled: deps.muralEnabled`，
  // 见包内 transform.ts 的 materializeM0  pack options）；inject-compartments 的
  // `resolveMuralForM0` 再以 `options.muralEnabled` 为门。Step 11 起
  // `config.mural.enabled` 已能写进 config.json，但本字段此前从未被填过 → 恒
  // undefined → 壁画在运行期是**关**的（OQ-CTX 登记的透传缺口，本步闭合）。
  // 渲染真触发还需 vision 判定为真（宿主注入的 supportsImage probe，见
  // `muralVisionProbe` 选项）；两者皆真的自然折叠上才会渲染 PNG。
  deps.muralEnabled = config.mural.enabled;
}

function buildTransformDeps(
  config: MagicContextConfig,
  db: ContextDatabase,
  options: MagicContextTurnTransformOptions,
  historian: MagicContextHistorianHost,
): TransformDeps {
  const liveModelBySession = new Map<string, { providerID: string; modelID: string }>();
  const liveModels = liveModelBySession;
  // FORK（impl-historian-inherit）：喂包侧的 historian 模型一律经过
  // `getHistorianModel()`（三态解析后的具体 key）。装配期只能看到显式配置值；
  // inherit 模式的 live 绑定要等 turn 开始，由 `bindLiveModel` 原地改写这一位
  // （deps 是本工厂持有的活对象，包内 transform 每个 pass 现读它）。
  const historianModel = historian.getHistorianModel();
  // MF-PS-1：显式标注 TransformDeps（`satisfies` 不改变推断类型，构造后赋值
  // getToolSetHash 需要字段在类型面上可选可见）。
  const deps: TransformDeps = {
    db,
    tagger: createTagger(),
    scheduler: createZCodeScheduler(config),
    // S19b 留的空表；S24 由宿主侧的 usage recorder 供给（见选项说明）。
    contextUsageMap: options.usageRecorder?.contextUsageMap ?? new Map(),
    // S24-fix：声明 ZCode CLI 的进程模型，让包内 transform 的「首 pass usage 重置」
    // 走累积语义而不是上游的清零语义。**这是 T-M2/T-M3/T-M6 三项能跑起来的前提**：
    // 不声明时每一轮 prompt 的首 pass 都会把上一轮落库的占用读数清成 0%，scheduler
    // 于是永远 defer，drop 与 historian 一次都不启动（现场见 MVP 报告 §3）。
    //
    // FORK（bugfix-batch-20261011 / Step 2）：这一位**保持硬编码
    // `"one-process-per-turn"` 不动**，本批只条件化 settle，不碰 usage 累积语义。
    // 两条理由登记在案（不是没想过，是各自都有不可接受的代价）：
    //   ① 改成 per-session 会让长驻进程 resume 新 session 时按 per-session 语义重置
    //      首 pass 读数，重引入 usage 全灭回归（T-M2/T-M3/T-M6 的共同根因，见上）；
    //   ② 新增第三个枚举值落在包内 transform.ts 的 S20 特权区——改包内逐字区是
    //      本 fork 的纪律禁区，宿主侧不越权。
    // 进程形态（长驻/短驻）与这一位正交：`processExitsAfterTurn` 在**端口层**决定
    // 「等不等 historian」，这里决定「首 pass 是否重置 usage 读数」，互不影响。
    hostProcessLifetime: "one-process-per-turn",
    clearReasoningAge: 50,
    historyRefreshSessions: new Set<string>(),
    pendingMaterializationSessions: new Set<string>(),
    lastHeuristicsTurnId: new Map<string, string>(),
    commitSeenLastPass: new Map<string, boolean>(),
    // C 组缝（S24 接）：sidecar executor 在场时 transform 的 compartment phase
    // 才可能 startCompartmentAgent；两者任一缺席都走「诚实关闭」那条分支
    // （清 `compartmentInProgress`、不起 agent），而不是每 pass 报错。
    ...(historian.hiddenCompletionExecutor === undefined
      ? {}
      : { hiddenCompletionExecutor: historian.hiddenCompletionExecutor }),
    historianRunnable: historian.historianRunnable,
    ...(historianModel === undefined ? {} : { historianModel }),
    ...(historian.fallbackModels.length === 0 ? {} : { fallbackModels: historian.fallbackModels }),
    historianTwoPass: historian.historianTwoPass,
    historianTimeoutMs: historian.historianTimeoutMs,
    getHistorianChunkTokens: historian.getHistorianChunkTokens,
    ...(historian.historianMaxOutputTokens === undefined
      ? {}
      : { historianMaxOutputTokens: historian.historianMaxOutputTokens }),
    cacheTtlConfig: config.cache_ttl,
    ...(config.protected_tokens === undefined ? {} : { protectedTokens: config.protected_tokens }),
    // FORK（bugfix-batch-20261011 / Step 13）：记忆半边运行期开关。`applyConfigToDeps`
    // 会在每次配置变更时原地改写这三个字段；这里给装配期的初值。三个字段的语义与缺省
    // 依据见 applyConfigToDeps 处的登记。
    memoryConfig: {
      enabled: config.memory.enabled,
      injectionBudgetTokens: MEMORY_INJECTION_BUDGET_TOKENS_DEFAULT,
      autoPromote: MEMORY_AUTO_PROMOTE_DEFAULT,
    },
    // FORK（bugfix-batch-20261011 / Step 15，D5）：mural 总开关（`mural.enabled`，
    // Step 11 白名单字段，默认 off）。与 memoryConfig 同一套「活对象原地改写」纪律：
    // `applyConfigToDeps` 在配置变更时刷新它，下一个 pass 即生效。
    muralEnabled: config.mural.enabled,
    smartDrops: config.smart_drops,
    historyBudgetPercentage: config.history_budget_percentage,
    executeThresholdPercentage: config.execute_threshold_percentage,
    executeThresholdTokens: config.execute_threshold_tokens,
    directory: options.workingDirectory,
    projectPath: options.workingDirectory,
    transformMode: "ts",
    liveModelBySession: liveModels,
    getModelKey: (sessionId: string) => {
      const live = liveModels.get(sessionId);
      return live ? `${live.providerID}/${live.modelID}` : undefined;
    },
    getNotificationParams: () => ({}),
    // FORK（bugfix-batch-20261011 / Step 12）：prompt-surface 配置身份进 telemetry 指纹。
    //
    // 包内语义（inject-compartments.ts 的 M0HardSignals 注）：toolSetHash 是
    // **attribution-only** 信号——「tool-set 变化永不触发 m[0] 折叠」（它的
    // process-global 作用域会在无关会话上制造假折叠），只在决策审计里留下 prev/new 两个
    // 操作数。因此这里折进配置身份是安全的，且必须折：
    // preset 从 full 翻到 light 时 ctx_* 四个工具的描述整段换掉，providers 侧的
    // `tools` 数组字节随之改变，m[0] 的 baseline 与它记录的指纹必须能在审计里对上；
    // 继续回空串等于「本条路径的 tool-set 恒不变」的谎言（Step 11 之前这还算诚实——
    // `deps.promptSurface` 是 undefined、包内也不读它；Step 12 起它真的进 deps 了）。
    //
    // FORK（bugfix-batch-20261011 / MF-PS-1，CR fix）：指纹闭包**现读
    // `deps.promptSurface`**，不捕获装配期的 `config`。`applyConfigToDeps` 每次
    // 配置刷新都换 `deps.promptSurface` 引用（config-bridge 每次 refresh 产新对象），
    // 而闭包捕获的是当初构造时那个 config 对象——长驻进程（桌面/app-server/TUI）在
    // 设置页翻转 preset 后，指纹会恒为装配期旧值，transform_decisions /
    // cached_m0_tool_set_hash 的 prev==new 恒等，「预设翻转必须留得下审计操作数」
    // 就此落空（CLI 一进程一轮无此问题，长驻才有）。字段在 TransformDeps 上是可选
    // 的，构造后赋值过类型检查；「活对象 + 构造后赋值」与同文件 historianModel 的
    // live 绑定同一范式。
    promptSurface: config.prompt_surface,
  } satisfies TransformDeps;
  // MF-PS-1：构造后赋值（字段可选，过类型检查）——见上方 getToolSetHash 注释块。
  deps.getToolSetHash = () => promptSurfaceConfigIdentity(deps.promptSurface);
  return deps;
}

/**
 * FORK（S24-fix2 + bugfix-batch-20261011 / Step 2）：让本 pass 起的 historian 跑完
 * 再交还控制权——**只用于短驻形态**（`processExitsAfterTurn !== false`，即 CLI `-p`
 * 一次性进程与所有未声明形态）。长驻形态（app-server / TUI）由
 * {@link settleInFlightHistorianInBackground} 记账后放行，不阻塞前台。
 *
 * 上游（OpenCode）是长驻进程：compartment agent 是 fire-and-forget 的，但**进程
 * 不会退出**，所以它跑完的 publish 与 drain 预留一定落地。
 *
 * ZCode 的短驻形态是「一进程 = 一轮 prompt」：transform 一返回，这一轮就结束了，
 * historian 还在飞的那几秒会随进程一起消失——drain 预留泄漏（下一轮报
 * `historian skip: internal drain budget spent`）、compartment 不落库。
 *
 * 所以短驻形态这里有界地等这一轮 historian 落定（失败/拒绝都被吞掉——它本来就不该
 * 影响这一轮请求）。代价是这一轮的请求会晚发出几秒；这是「进程会退出」这件事在本
 * fork 里必须付的钱。长驻形态不付这笔钱（进程不会退出），支付方式见后台变体。
 *
 * provider 的注册范围问题见下面 `ensureProviderRegistered` 的注释。
 */
const HISTORIAN_SETTLE_TIMEOUT_MS = 60_000;

/**
 * FORK（bugfix-batch-20261011 / Step 13）：`memory.injection_budget_tokens` 的缺省。
 *
 * 上游 `config/schema/magic-context.ts` 的 memory 子树上这个字段缺省 4000（min 500,
 * max 20000）；本 fork 的 E 组白名单不登记它（Step 11 裁定：只落有消费者的字段——本批
 * 没有任何配置入口要调它），因此按上游缺省直填。若将来要开放这个旋钮，改这里 +
 * `MemoryConfigSchema` 两处，且必须同步这里的注释说明「为什么是同一个数」。
 */
const MEMORY_INJECTION_BUDGET_TOKENS_DEFAULT = 4000;

/**
 * FORK（bugfix-batch-20261011 / Step 13）：`memory.auto_promote` 的缺省。
 *
 * 上游缺省 true（Issue #44：没有它 memories 表永远是空的）。Step 8 已恢复 fork 的
 * `promoteSessionFactsDurable` 写入链，因此这里必须是 true 而不是「先关着省事」。
 */
const MEMORY_AUTO_PROMOTE_DEFAULT = true;

async function settleInFlightHistorian(sessionId: string): Promise<void> {
  const active = getActiveCompartmentRun(sessionId);
  if (!active) return;
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, HISTORIAN_SETTLE_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    await Promise.race([
      active.promise.then(
        () => undefined,
        () => undefined,
      ),
      expired,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * FORK（bugfix-batch-20261011 / Step 2）：{@link settleInFlightHistorian} 的后台变体
 * ——长驻形态专用。
 *
 * 这一路**绝不 await**（调用点就用 `void` 丢出去）：app-server / TUI 的进程不会随
 * 一轮退出，让首 token 或排队消息的 idle-only 提升等一次最长 60s 的 historian 是
 * 错的（spec bugfix-batch-20261011 缺陷①）。收起工作交给两件既有的事：
 *   ① 调度器契约自陈 fire-and-forget 自行 publish（historian-scheduler.ts 文件头）；
 *   ② 优雅关闭（app.close() / disposeAllAndWait 的 graceful 段）由 `registerClose`
 *      的 drain 收口兜底（MF-05）。
 * 强杀（force-kill）下与 CLI 一进程一轮同损——既有风险，非本批新增。
 *
 * 保留 `settleInFlightHistorian` 内部的 60s 上界与 `timer.unref()`：后台 promise
 * 因此既不会无限期挂在进程里，也不会拖住进程退出（unref 计时器不保持事件循环）。
 * 本函数只做**记账**：有一条在飞的 run 时，落定后记一条 debug，异常路径记一条 warn
 * ——`settleInFlightHistorian` 自己吞掉了 run 的拒绝，这里的 warn 只可能来自它自身
 * 的编程错误，属于「可恢复异常」而不是崩溃。
 */
function settleInFlightHistorianInBackground(
  sessionId: string,
  logger: MagicContextTurnTransformOptions["logger"],
): void {
  // 本来就没有在飞的 run 时连日志都不多一条：settle 是每个 model step 前的常规路径，
  // 而「没有 historian 在飞」才是常态。
  if (getActiveCompartmentRun(sessionId) === undefined) return;
  void settleInFlightHistorian(sessionId).then(
    () => {
      logger.debug("Magic context historian settled in the background", {
        module: "bootstrap",
        event: "magic_context.settle_background_settled",
        sessionId,
      });
    },
    (error: unknown) => {
      logger.warn("Magic context historian background settle failed", {
        module: "bootstrap",
        event: "magic_context.settle_background_failed",
        sessionId,
        errorName: error instanceof Error ? error.name : typeof error,
      });
    },
  );
}

/**
 * 端口工厂。导出是因为 Step 19b 的单测要能用一个**桩 transform**驱动整条
 * 投影 → transform → 反投影链路（真实 `createTransform` 需要 magic-context.db 与
 * historian，属 S20/S24 的实跑范围）。
 *
 * FORK（S23 / D-12）：配置改为**每次失败分级时现读**（`getConfig`）而不是构造时
 * 冻结。`fail_closed_blocking` 正是用户在设置页最常改的开关：冻结副本会让用户
 * 刚点下的「不阻塞」在下一次失败里失效，而那次失败的处理方式恰恰由它决定。
 */
export function createZCodeMagicContextTurnTransformPort(
  transform: ZCodeMagicContextTransform,
  port: {
    getConfig: () => MagicContextConfig;
    /**
     * FORK（bugfix-batch-20261011 / Step 2）：端口拿到的装配层选项。
     *
     * `processExitsAfterTurn` 是本文件两处 settle（`settleInFlightHistorian` 与
     * `settleScheduledPass`）的唯一判据，必须在端口构造时拿得到；其余按需 Pick。
     */
    options: Pick<
      MagicContextTurnTransformOptions,
      "sessionId" | "sessionStore" | "logger" | "processExitsAfterTurn"
    >;
    /**
     * FORK（e2e/R-2）：**turn 开始**（pass 之前）的本轮模型绑定。
     *
     * 为什么需要第三个时机：`onPassSucceeded` 在 pass **成功后**才跑，而 pass 的
     * scheduler 决策要读 usage percentage，percentage 的分母（模型窗口）又是
     * `onPassSucceeded` 才绑的——第一轮/失败轮永远 defer（鸡生蛋死结，用户实证
     * 「未设置历史/默认模型 ⇒ 不压缩」）。本钩子由工厂在端口入口前调用，先于任何
     * pass 决策拿到分母。同样**刻意不在 core 的 turn-loop 上挂点**——那是本 fork
     * 的纪律禁区；端口入口就是「这一轮的插入点」，语义等价。
     *
     * 缺席（Step 19b 的单测走的就是这条）时端口行为与 R-2 之前逐行相同。
     */
    onTurnStart?: (model: MagicContextTurnTransformInput["model"], sessionId: string) => void;
    /**
     * FORK（S24 / D-6）：每 pass 成功后的 historian 后台驱动。**刻意不在 core 的
     * turn-loop 上挂点**——那要求改 turn-loop 语义（本 fork 的纪律禁区）。本端口
     * 是装配层自己的回调：一次 transform 成功就意味着这一轮请求已被接受，此时让
     * historian 去折叠后台历史正是它该做的。
     *
     * 缺席（Step 19b 的单测走的就是这条）时端口行为与 S19b 逐行相同。
     */
    onPassSucceeded?: (model: MagicContextTurnTransformInput["model"], sessionId: string) => void;
    /**
     * FORK（MF-04）：`onPassSucceeded` 之后**有界**地等调度器那一次后台 pass 落定。
     *
     * 缺席 = 只保留 S24-fix2 的 `settleInFlightHistorian`（它只护 transform **内部**
     * 那条触发路径）。有了本钩子，「一进程 = 一轮」下的调度器 pass 也不再随进程
     * 退出被截断——否则 drain 预留泄漏、compartment 不落库（`:970` 注释自陈的
     * 那条风险）。
     *
     * FORK（bugfix-batch-20261011 / Step 2）：本钩子按 `options.
     * processExitsAfterTurn` **条件化**——长驻形态（`false`）下装配层即使递了钩子
     * 过来，端口也不 await 它（`notifyTurnSuccess` 已 fire-and-forget，调度器自行
     * publish，优雅关闭走 `registerClose` 的 drain）。判据只在端口这一处生效：装配
     * 层保持单一形态，将来不会出现「装配说不等、端口还在等」的分叉。
     */
    settleScheduledPass?: () => Promise<void>;
    /**
     * FORK（MC 跨会话污染修复）：magic-context 的库句柄。端口用它做一次入口自愈——
     * compartments 的边界 ordinal 超出会话自身消息数时清掉账本（可证明不自洽，
     * 见 `healUnreachableCompartmentLedger`）。缺席（Step 19b 的纯桩路径）时跳过。
     */
    db?: ContextDatabase;
  },
): MagicContextTurnTransform {
  const { options } = port;
  // FORK（bugfix-batch-20261011 / Step 2）：settle 形态判据，一次求值、全程只用这一份。
  // `true`（缺省 / `print`）= 进程会随本轮退出：两处 settle 都在这一轮交还控制权
  // 之前有界地等完（本批改动之前的逐行行为）。`false`（stdio 协议宿主 / TUI）=
  // 长驻进程：两处都不等，见下方调用点与 `settleInFlightHistorianInBackground`。
  const settlesInForeground = port.options.processExitsAfterTurn !== false;
  // 持久历史快照的缓存键：同一会话内 live entries 长度不变，因此整个 turn 只读一次
  // session store；跨 turn 长度增长时自然失效。按 sessionId 分开存——一个进程会服务
  // 多个会话（见下面 provider 的说明）。
  const cachedRowsBySession = new Map<string, { liveLength: number; rows: StoredRow[] }>();

  async function resolveStoredRows(sessionId: string, liveLength: number): Promise<StoredRow[]> {
    const cached = cachedRowsBySession.get(sessionId);
    if (cached?.liveLength === liveLength) return cached.rows;
    let rows: StoredRow[] = [];
    if (options.sessionStore) {
      try {
        const persisted = await options.sessionStore.messages({
          sessionID: sessionId as never,
        });
        rows = toStoredRows(persisted, sessionId);
      } catch {
        // 读不到持久历史不是致命错误：provider 会回落到内存 borrow。
        rows = [];
      }
    }
    cachedRowsBySession.set(sessionId, { liveLength, rows });
    return rows;
  }

  // FORK（MC 跨会话污染修复）：provider 的生命周期是**整个进程**，而一个
  // AgentRuntime 进程既服务父会话，也服务它派生的每个子代理会话——`input.sessionId`
  // 逐轮不同。历史上这里只有一份 `currentSnapshot` / `currentRows` 和一个
  // `providerRegistered` 布尔，于是：
  //
  //   ① 子代理的 transform 会覆盖父会话的快照。historian 的 pass 是异步触发的，
  //      父会话那一次 pass 读到的是子代理的 entries（子代理历史 = 父历史 + 子代理
  //      新增，必然更长），据此把 `mc<N>` 边界写进父会话的 compartments。父会话
  //      自己的消息数远小于 N，边界再也解析不到 → 前缀裁剪 `refused` → 未裁剪请求
  //      超过窗口时抛 MC-H04（请求未发出）。实测：父会话 445 条消息、compartments
  //      压到 end_message=1246，且那些 publish 时刻父会话根本没有 turn。
  //   ② provider 只给第一个 sessionId 注册，其余会话永远读不到原始历史（子代理
  //      compartments 恒为 0）。
  //
  // 现在按 sessionId 各自保存快照/持久行，并各自注册一次 provider；进程退出即失效。
  const sessionSnapshots = new Map<string, readonly ZCodeRuntimeEntry[]>();
  const sessionRows = new Map<string, StoredRow[]>();
  const registeredSessions = new Set<string>();
  // FORK（magic-context-fork-inherit）：每个会话在本进程内被观测到的最大 live 条目数，
  // 供 turn 入口的 heal 当「全量原始消息数」用（见调用处的说明）。
  const maxLiveEntriesBySession = new Map<string, number>();
  const rowsOf = (sessionId: string): StoredRow[] => sessionRows.get(sessionId) ?? [];

  function ensureProviderRegistered(sessionId: string): void {
    if (registeredSessions.has(sessionId)) return;
    setRawMessageProvider(
      sessionId,
      createRawMessageProvider({
        sessionId,
        borrowRuntimeEntries: () => sessionSnapshots.get(sessionId) ?? [],
        readStoredMessagePage: ({ afterOrdinal, limit, finalWatermark }) => {
          const rows = rowsOf(sessionId);
          return {
            messages: pageFromRows(rows, afterOrdinal, limit, finalWatermark),
            storedCount: rows.length,
          };
        },
        getStoredMessageCount: () => rowsOf(sessionId).length,
        readStoredMessageById: (messageId) => {
          const row = rowsOf(sessionId).find((candidate) => candidate.id === messageId);
          return row ? withOrdinal(row) : null;
        },
        readStoredOrdinalPage: (after, limit) =>
          rowsOf(sessionId)
            .filter(
              (row) =>
                after === null ||
                row.timeCreated > after.timeCreated ||
                (row.timeCreated === after.timeCreated && row.id > after.id),
            )
            .slice(0, Math.max(1, Math.floor(limit)))
            .map((row) => ({
              id: row.id,
              timeCreated: row.timeCreated,
              contributesOrdinal: true,
              hasValidInfo: true,
            })),
      }),
    );
    registeredSessions.add(sessionId);
  }

  return async (
    input: MagicContextTurnTransformInput,
  ): Promise<MagicContextTurnTransformResult> => {
    // e2e/R-2：turn 开始即绑定本轮实际执行模型——先于投影与任何 pass 决策，
    // 让 usage recorder 的百分比分母在这一轮的第一pass 之前就位（破除「pass 成功
    // 才绑窗口」的鸡生蛋死结）。失败路径（fail-open / LKG replay）也不例外地已绑：
    // 它们同样会产生 model_complete，读数一样要落得下。
    if (port.onTurnStart !== undefined) port.onTurnStart(input.model, input.sessionId);
    // 数组浅快照：`borrowReadOnlyRuntimeEntries` 的契约要求跨 await 前做数组快照，
    // 且 transform 只允许就地改这份投影。
    const snapshot = snapshotRuntimeEntries(input.entries as readonly ZCodeRuntimeEntry[]);
    const sessionId = input.sessionId;
    const projected = projectRuntimeEntries(snapshot, { sessionId, createdAt: Date.now() });
    const originals = new Map<string, RuntimeMessageEntry>();
    projected.forEach((message, index) => {
      const id = message.info.id;
      const original = input.entries[index];
      if (typeof id === "string" && original) originals.set(id, original);
    });

    sessionSnapshots.set(sessionId, snapshot);
    // FORK（MC 跨会话污染修复）：持久行按会话分别补，但**不阻塞本轮 pass**。
    // resume / 冷启会话的 store 查询原先只发生在「首个会话注册」那一刻，改成每个
    // 会话都 await 会把 store 的延迟（乃至桥接端不响应）带进 turn 的关键路径，
    // 表现为这一轮永远不结束、composer 停在不可发送。provider 读取时按需取表，
    // 补齐前返回空列表即可——子代理会话本来就没有持久行。
    if (!sessionRows.has(sessionId)) {
      void resolveStoredRows(sessionId, snapshot.length)
        .then((rows) => {
          sessionRows.set(sessionId, rows);
        })
        .catch((error: unknown) => {
          sessionRows.set(sessionId, []);
          options.logger.warn("Magic context stored rows unavailable for session", {
            sessionId,
            detail: error instanceof Error ? error.message : String(error),
          });
        });
    }
    ensureProviderRegistered(sessionId);
    // FORK（magic-context-fork-inherit）：fork 子会话首轮——在 transform 给全部历史打上
    // active 的 tag 之前，把父会话的折叠状态与摘要继承过来。必须在 heal 之前：heal
    // 随后校验的就是最终状态，实现若写出越界数值，heal 正好充当安全网。没有 fork
    // 登记（非 fork 会话、子代理会话、已继承过）时这是一次纯查表，零副作用。
    if (port.db !== undefined) {
      await inheritForkedSessionStateAtTurnStart({
        db: port.db,
        sessionId,
        childMessages: projected,
        sessionStore: options.sessionStore,
        logger: options.logger,
      });
    }
    // FORK（MC 跨会话污染修复 / 数据自愈）：compactions 的边界 ordinal 若超出该会话
    // 自己的消息数，说明这份账本是在另一套 ordinal 空间里写下的（旧版本跨会话快照
    // 污染），既不能注入也不能裁剪，`/ctx-recomp` 的增量 pass 也只会返回 0 条。
    // 这类账本可证明不自洽，直接重建；原始消息不受影响。
    if (port.db !== undefined) {
      // FORK（magic-context-fork-inherit）：heal 的判据是「边界 > 全量原始消息数」，而
      // 交给这里的 `snapshot.length` 只是**这一次调用**看到的条目数。同一轮里 transform
      // 可能被再次调用，拿到的已经是上一次折叠之后的请求条目（续写、重试路径），
      // 长会话会从近万条缩到几百条——拿它当「全量」就会把一份完全自洽的账本清掉
      // （实测：fork 子会话首轮 8890 → 3787 条，1175 个 compartment 被清空）。
      // canonical 历史在一个进程内只增不减，所以取本进程内观测到的最大值：它才是
      // 「全量」的可靠下界，折叠后的短数组不会再触发误清账。
      const previousMax = maxLiveEntriesBySession.get(sessionId) ?? 0;
      const liveMessagesForHeal = Math.max(previousMax, snapshot.length);
      maxLiveEntriesBySession.set(sessionId, liveMessagesForHeal);
      const healEndOrdinal = healUnreachableCompartmentLedger(
        port.db,
        sessionId,
        liveMessagesForHeal,
      );
      if (healEndOrdinal !== null) {
        options.logger.warn("Magic context compartment ledger reset: boundary beyond history", {
          sessionId,
          endOrdinal: healEndOrdinal,
          liveMessages: liveMessagesForHeal,
        });
      }
    }

    try {
      await transform({}, { messages: projected });
      // FORK（S24-fix2）：见 settleInFlightHistorian 的注释——historian 必须跑完，
      // 否则「一进程 = 一轮」会让它在 publish 之前随进程一起消失（drain 预留泄漏、
      // compartment 不落库）。
      //
      // FORK（bugfix-batch-20261011 / Step 2）：同一判据条件化。短驻形态照旧有界
      // 地等；长驻形态（app-server / TUI）不阻塞前台——historian 继续在后台跑，
      // 由 `settleInFlightHistorianInBackground` 记账、由 close 钩子 drain 收口。
      if (settlesInForeground) {
        await settleInFlightHistorian(sessionId);
      } else {
        settleInFlightHistorianInBackground(sessionId, options.logger);
      }
    } catch (error) {
      return handleTransformFailure(
        error,
        projected,
        originals,
        sessionId,
        port.getConfig(),
        options,
      );
    }

    const { entries, syntheticHeadPositions } = projectMagicContextEntries(projected, originals);
    const unchanged =
      entries.length === input.entries.length &&
      entries.every((entry, index) => entry === input.entries[index]);
    // historian 后台驱动：**只在 transform 成功时**触发。`fail_open` 那条路径
    // 意味着这一 pass 什么都没做（放行了未改写的请求），此时驱动 historian 是
    // 在替一次已经失败的折叠再调度一次——所以严格排除。
    if (port.onPassSucceeded !== undefined) port.onPassSucceeded(input.model, input.sessionId);
    // FORK（MF-04）：调度器新起的那次 pass 也要有界 settle，理由同
    // `settleInFlightHistorian`——进程会退出。失败/拒绝由钩子自己吞掉：它本来就不该
    // 影响这一轮请求（上面那次 settle 也是同样的处置）。
    //
    // FORK（bugfix-batch-20261011 / Step 2）：同判据条件化——长驻形态不 await。
    // `notifyTurnSuccess`（上面的 `onPassSucceeded`）本身就是 fire-and-forget，包内
    // 调度器契约自陈自行 publish；这一轮之后它继续在后台跑，优雅关闭由
    // `registerClose` 的 drain 收口（MF-05），强杀与 CLI 一进程一轮同损（既有风险）。
    if (settlesInForeground && port.settleScheduledPass !== undefined) {
      // 失败/拒绝在这里被吞掉：settle 只是替这一轮多等一个窗口，它本身绝不该改变
      // 这一轮请求的成败（与上面 `settleInFlightHistorian` 同一处置）。
      await port.settleScheduledPass().catch(() => undefined);
    }
    return { entries, outcome: unchanged ? "unchanged" : "applied", syntheticHeadPositions };
  };
}

/**
 * B 组三档分级（上游 `plugin/messages-transform.ts` 的 TypeScript 车道）。
 * 只有第一档会把错误抛回 core；其余两档在这里就地消化成一次放行。
 */
function handleTransformFailure(
  error: unknown,
  projected: readonly MessageLike[],
  originals: ReadonlyMap<string, RuntimeMessageEntry>,
  sessionId: string,
  config: MagicContextConfig,
  options: Pick<MagicContextTurnTransformOptions, "logger">,
): MagicContextTurnTransformResult {
  const name = (error as { name?: unknown } | null)?.name;
  const code = (error as { code?: unknown } | null)?.code;

  // ① fail-closed：确定性不可用。blocking 配置默认 true = 重抛，让用户看到 loud 错误。
  if (error instanceof EmergencyFailClosedError || isFailClosedBlockingError(error)) {
    if (config.fail_closed_blocking !== false) throw error;
    options.logger.warn("Magic context fail-closed is inert; passing the request through", {
      module: "bootstrap",
      event: "magic_context.fail_closed_inert",
      errorName: typeof name === "string" ? name : undefined,
    });
    return passthrough(projected, originals);
  }

  // ② LKG replay：先试上一次成功 pass 的字节。
  const replayed = tryReplayLkg(projected, sessionId, options);
  if (replayed) return replayed;

  // ③ 产不出可安全发送的请求 → 拒发，而不是把更大的裸历史交给 provider。
  if (
    error instanceof DegradedPassRefusalError ||
    error instanceof UnmanagedOverWindowError ||
    error instanceof UnresolvedHistoryBoundaryError
  ) {
    throw error;
  }

  // ④ transient sqlite：重试由包的 writer acquisition 负责，这里只做分类。
  if (isTransientSqliteError(error) && !(error instanceof StorageBusyRefusalError)) {
    throw new StorageBusyRefusalError(error, "zcode-turn-loop");
  }
  if (error instanceof StorageBusyRefusalError) throw error;

  // ⑤ 其余（schema 损坏、编程错误）：fail-open 放行输入，只记一条诊断。
  options.logger.warn("Magic context transform failed; serving the unmodified request", {
    module: "bootstrap",
    event: "magic_context.fail_open",
    errorName: typeof name === "string" ? name : undefined,
    errorCode: typeof code === "string" ? code : undefined,
  });
  return passthrough(projected, originals);
}

function passthrough(
  projected: readonly MessageLike[],
  originals: ReadonlyMap<string, RuntimeMessageEntry>,
): MagicContextTurnTransformResult {
  const { entries, syntheticHeadPositions } = projectMagicContextEntries(projected, originals);
  return { entries, outcome: "fail_open", syntheticHeadPositions };
}

function tryReplayLkg(
  projected: readonly MessageLike[],
  sessionId: string,
  options: Pick<MagicContextTurnTransformOptions, "logger">,
): MagicContextTurnTransformResult | undefined {
  try {
    const keys = resolveLkgModelKeys(projected as MessageLike[]);
    const entry = noteEntry(sessionId, projected as MessageLike[]);
    if (!entry) return undefined;
    const replay = replayLkg({
      sessionId,
      messages: projected as MessageLike[],
      modelKey: keys.modelKey,
      providerKey: keys.providerKey,
      entry,
    });
    if (!replay.ok) {
      options.logger.warn("Magic context LKG replay declined", {
        module: "bootstrap",
        event: "magic_context.lkg_replay_declined",
        reason: replay.reason,
      });
      return undefined;
    }
    // 重放出来的是模块输出（MessageLike），没有 ZCode entry 可复用，全部重建。
    const { entries, syntheticHeadPositions } = projectMagicContextEntries(
      replay.messages,
      new Map(),
    );
    return { entries, outcome: "lkg_replayed", syntheticHeadPositions };
  } catch (replayError) {
    options.logger.warn("Magic context LKG replay unavailable", {
      module: "bootstrap",
      event: "magic_context.lkg_replay_unavailable",
      detail: replayError instanceof Error ? replayError.message : String(replayError),
    });
    return undefined;
  }
}
