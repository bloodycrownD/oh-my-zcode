import type { ModelToolContract } from "@zcode/contracts";
import { MicrocompactTrigger } from "@zcode/contracts";
import {
  CompactPhase,
  CompactReason,
  CompactTrigger,
  SessionEventType,
  traceContextToLogContext,
} from "../deps.js";
import type { Model, SessionEvent, TraceContext } from "../deps.js";
import {
  invalidateAssistantTokenUsage,
  isRuntimeAttachmentEntry,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import {
  DEFAULT_MICROCOMPACT_RESULT_TRUNCATE_NOTICE_WITHOUT_HISTORY,
  type LocalMicrocompactPolicyConfig,
} from "../../compact/microcompact.js";
import type { ResolvedContextCompression } from "../../compact/context-compression-policy.js";
import { estimateEntryTokenCounts } from "../../compact/drop-oldest-turns.js";
import {
  calibrateLocalTokens,
  type TokenEstimateCalibration,
} from "../../compact/usage-token-calibration.js";
import { resolveProtectedEntryStartIndex } from "../../compact/protected-zone.js";
import { removeOldToolEntries } from "../../compact/remove-old-tools.js";
import {
  isMessageTextTruncatable,
  isOriginalTextConversationEntry,
  truncateMessageText,
} from "../../compact/truncate-old-text.js";
import { resolveHistoryMessagePaths } from "../../session-context/history-message-path.js";
import { runAgentSummary } from "./agent-summary.js";
import { resolveInitialCalibration } from "./compaction-trigger.js";
export { evaluateAutoCompressionTrigger } from "./compaction-trigger.js";
import { truncateOldestTurns, type CompactTruncationOutcome } from "./compact-truncation.js";
import { maybeLocalMicrocompactRuntimeEntries } from "../helpers/compact.js";
import { throwIfTurnAborted } from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  filterOutputTokenContinuationEntries,
  preserveCanonicalContextPrefix,
} from "./turn-output-token-continuation.js";

export interface CompactionPipelineInput {
  runtime: AgentRuntimeInternal;
  entries: readonly RuntimeMessageEntry[];
  events: SessionEvent[];
  model: Model;
  traceContext: TraceContext;
  tools: readonly ModelToolContract[];
  compression: ResolvedContextCompression;
  useMidConversationSystem?: boolean;
  /** 已解析的触发源；闲置触发（time_based）只做步骤 1。 */
  trigger: MicrocompactTrigger;
  phase: CompactPhase;
  compactReason: CompactReason;
  /** 入口处已算好的校准；省略时按当前条目与工具定义现算。 */
  tokenCalibration?: TokenEstimateCalibration;
  abortSignal?: AbortSignal;
  /** 步骤 5 是否把保护区之外能截的全部截掉（提示过长恢复第二次尝试）。 */
  dropAllRemovable?: boolean;
  /** 强制跳过 AGENT 总结（测试/降级场景）；默认按策略决定。 */
  skipAgentSummary?: boolean;
  /** 步骤 1/2/3 写回运行历史后回调当前条目（自动路径用于同步 turnRequestState）。 */
  onEntriesCommitted?: (entries: readonly RuntimeMessageEntry[]) => void;
  /** 仅测试注入的 AGENT 总结模型；生产路径按会话选择创建。 */
  agentSummaryModel?: Model;
}

export interface CompactionPipelineResult {
  entries: readonly RuntimeMessageEntry[];
  changed: boolean;
  level1Applied: boolean;
  toolRemovalApplied: boolean;
  textTruncationApplied: boolean;
  summaryApplied: boolean;
  truncationApplied: boolean;
  payload?: ReturnType<typeof maybeLocalMicrocompactRuntimeEntries>["payload"];
  removedToolCallCount: number;
  textTruncatedCount: number;
  truncation?: CompactTruncationOutcome;
  summary?: {
    batchesPlanned: number;
    batchesProcessed: number;
    summarizedMessageCount: number;
  };
  preTokenCount: number;
  postTokenCount: number;
  tokenCalibration?: TokenEstimateCalibration;
}

/**
 * 自动/手动/恢复三条入口共用的五级上下文压缩流水线：
 * 1 移除旧 reasoning + 截断工具入参/结果；2 成对移除旧工具记录；3 截断旧文本；
 * 4 AGENT 总结（默认关闭）；5 无条件兜底截断回合（仅在步骤 4 未成功执行时）。
 * 每级结束后重算占用，达到初始阈值即停止。
 */
export async function runCompactionPipeline(
  input: CompactionPipelineInput,
): Promise<CompactionPipelineResult> {
  const { runtime, compression } = input;
  const policy = compression.policy;
  const tools = input.tools;
  const hasHistoryTool = tools.some((tool) => tool.name === "History");
  const boundaryTrigger =
    input.trigger === MicrocompactTrigger.Manual
      ? CompactTrigger.Manual
      : input.trigger === MicrocompactTrigger.Reactive
        ? CompactTrigger.Reactive
        : CompactTrigger.Auto;
  const useMidConversationSystem = input.useMidConversationSystem;
  throwIfTurnAborted(input.abortSignal);

  const initial = resolveInitialCalibration(input.entries, useMidConversationSystem, tools);
  const tokenCalibration = input.tokenCalibration ?? initial.calibration;
  const initialLocal = initial.tokenCounts.reduce((total, count) => total + count, 0);
  const preTokenCount = calibrateLocalTokens(initialLocal, tokenCalibration);
  const unchanged: CompactionPipelineResult = {
    entries: input.entries,
    changed: false,
    level1Applied: false,
    toolRemovalApplied: false,
    textTruncationApplied: false,
    summaryApplied: false,
    truncationApplied: false,
    removedToolCallCount: 0,
    textTruncatedCount: 0,
    preTokenCount,
    postTokenCount: preTokenCount,
    tokenCalibration,
  };
  if (runtime.config.compact?.enabled === false || !policy.enabled) return unchanged;

  let working = input.entries;
  let currentTokens = preTokenCount;
  let level1Applied = false;
  let toolRemovalApplied = false;
  let textTruncationApplied = false;
  let summaryApplied = false;
  let truncationApplied = false;
  let payload: CompactionPipelineResult["payload"];
  let removedToolCallCount = 0;
  let textTruncatedCount = 0;
  let truncation: CompactTruncationOutcome | undefined;
  let summaryStats: CompactionPipelineResult["summary"];

  const estimate = (entries: readonly RuntimeMessageEntry[]) =>
    calibrateLocalTokens(
      estimateEntryTokenCounts(entries, useMidConversationSystem).reduce(
        (total, count) => total + count,
        0,
      ),
      tokenCalibration,
    );
  const writeBack = (next: readonly RuntimeMessageEntry[]) => {
    const recordableEntries = invalidateAssistantTokenUsage(
      filterOutputTokenContinuationEntries(next),
    );
    runtime.messageHistory.replaceMessages(
      preserveCanonicalContextPrefix(
        runtime.messageHistory.borrowReadOnlyRuntimeEntries(),
        recordableEntries,
      ),
    );
    input.onEntriesCommitted?.(invalidateAssistantTokenUsage(next));
    working = next;
  };

  // ── 步骤 1：工具入参/结果截断 + 旧 reasoning 移除 ──
  const step1Config: LocalMicrocompactPolicyConfig = {
    enabled: true,
    force: true,
    forcedTrigger: input.trigger,
    thresholdTokens: compression.compressTokens,
    idleThresholdMinutes: policy.idleMinutes,
    protectedMessages: policy.protectedMessages,
    fieldCapChars: policy.fieldCapChars,
    resultTruncateNotice: hasHistoryTool
      ? undefined
      : DEFAULT_MICROCOMPACT_RESULT_TRUNCATE_NOTICE_WITHOUT_HISTORY,
  };
  const step1 = maybeLocalMicrocompactRuntimeEntries({
    config: step1Config,
    entries: working,
    useMidConversationSystem,
    tools,
    tokenCalibration,
  });
  if (step1.payload) {
    payload = step1.payload;
    level1Applied = true;
    writeBack(step1.entries);
    const event = runtime.createEvent(
      SessionEventType.MicrocompactBoundary,
      { ...payload, traceId: input.traceContext.traceId, turnId: input.traceContext.turnId },
      input.traceContext,
    );
    await runtime.appendEvent(event, input.traceContext);
    input.events.push(event);
    runtime.logger?.info("Microcompact applied", {
      ...traceContextToLogContext(input.traceContext),
      clearedMessageCount: payload.clearedMessageCount,
      event: "compact.micro.applied",
      module: "core.runtime",
      phase: input.phase,
      postMicrocompactTokenCount: payload.postMicrocompactTokenCount,
      preMicrocompactTokenCount: payload.preMicrocompactTokenCount,
      ...(step1.removedReasoningBlocks
        ? { removedReasoningBlocks: step1.removedReasoningBlocks }
        : {}),
      tokensSaved: payload.tokensSaved,
      trigger: payload.trigger,
    });
    currentTokens = estimate(working);
  } else {
    runtime.logger?.debug("Microcompact skipped", {
      ...traceContextToLogContext(input.traceContext),
      event: "compact.micro.skipped",
      estimatedTokenCount: step1.decision.estimatedTokenCount,
      module: "core.runtime",
      phase: input.phase,
      reason: step1.decision.reason,
      thresholdTokens: step1.decision.thresholdTokens,
      trigger: input.trigger,
    });
  }

  // 闲置触发只做步骤 1，不做后续降级。
  if (input.trigger === MicrocompactTrigger.TimeBased) {
    return {
      entries: working,
      changed: level1Applied,
      level1Applied,
      toolRemovalApplied: false,
      textTruncationApplied: false,
      summaryApplied: false,
      truncationApplied: false,
      ...(payload ? { payload } : {}),
      removedToolCallCount: 0,
      textTruncatedCount: 0,
      preTokenCount,
      postTokenCount: currentTokens,
      tokenCalibration,
    };
  }

  // ── 步骤 2：成对移除保护区外旧工具调用/结果 ──
  if (currentTokens > compression.baselineTokens) {
    const removed = removeOldToolEntries({
      entries: working,
      protectedMessages: policy.protectedMessages,
      hasHistoryTool,
    });
    if (removed.changed) {
      toolRemovalApplied = true;
      removedToolCallCount = removed.removedToolCallCount;
      writeBack(removed.entries);
      currentTokens = estimate(working);
      runtime.logger?.info("Old tool calls removed", {
        ...traceContextToLogContext(input.traceContext),
        event: "compact.tools_removed",
        module: "core.runtime",
        phase: input.phase,
        postTokenCount: currentTokens,
        preTokenCount,
        removedEntryCount: removed.removedEntryCount,
        removedToolCallCount,
        trigger: input.trigger,
      });
    }
  }

  // ── 步骤 3：从最早到最新逐条截断超长可见文本，达到初始阈值即停 ──
  if (currentTokens > compression.baselineTokens) {
    const protectedFromIndex = resolveProtectedEntryStartIndex(
      working,
      policy.protectedMessages,
    );
    const candidateIds: Array<NonNullable<Extract<RuntimeMessageEntry, { sourceMessageId?: unknown }>["sourceMessageId"]>> = [];
    if (hasHistoryTool && runtime.sessionStore) {
      for (let index = 0; index < protectedFromIndex; index += 1) {
        const entry = working[index]!;
        if (isRuntimeAttachmentEntry(entry) || !isOriginalTextConversationEntry(entry)) continue;
        if (entry.sourceMessageId) candidateIds.push(entry.sourceMessageId);
      }
    }
    const pathMap =
      candidateIds.length > 0 && runtime.sessionStore
        ? await resolveHistoryMessagePaths({
            sessionStore: runtime.sessionStore,
            sessionId: runtime.sessionId,
            messageIds: candidateIds,
          })
        : new Map();
    for (let index = 0; index < protectedFromIndex; index += 1) {
      if (currentTokens <= compression.baselineTokens) break;
      throwIfTurnAborted(input.abortSignal);
      const entry = working[index]!;
      if (isRuntimeAttachmentEntry(entry)) continue;
      if (!isOriginalTextConversationEntry(entry)) continue;
      if (!isMessageTextTruncatable(entry, policy.fieldCapChars)) continue;
      const historyPath = entry.sourceMessageId
        ? pathMap.get(entry.sourceMessageId)
        : undefined;
      const truncated = truncateMessageText({
        entry,
        capChars: policy.fieldCapChars,
        hasHistoryTool,
        ...(historyPath ? { historyPath } : {}),
      });
      if (!truncated.changed) continue;
      const next = [...working];
      next[index] = truncated.entry;
      writeBack(next);
      textTruncatedCount += 1;
      currentTokens = estimate(working);
    }
    if (textTruncatedCount > 0) {
      textTruncationApplied = true;
      runtime.logger?.info("Old message text truncated", {
        ...traceContextToLogContext(input.traceContext),
        event: "compact.text_truncated",
        module: "core.runtime",
        phase: input.phase,
        postTokenCount: currentTokens,
        preTokenCount,
        textTruncatedCount,
        trigger: input.trigger,
      });
    }
  }

  // ── 步骤 4：AGENT 总结（默认关闭）──
  if (
    !input.skipAgentSummary &&
    policy.agentSummaryEnabled &&
    currentTokens > compression.baselineTokens
  ) {
    const summary = await runAgentSummary(runtime, {
      entries: working,
      events: input.events,
      model: input.model,
      tools,
      useMidConversationSystem,
      protectedMessages: policy.protectedMessages,
      baselineTokens: compression.baselineTokens,
      preTokenCount: currentTokens,
      aggregateTokens: policy.agentSummaryAggregateTokens,
      tokenCalibration,
      trigger: boundaryTrigger,
      phase: input.phase,
      compactReason: input.compactReason,
      traceContext: input.traceContext,
      abortSignal: input.abortSignal,
      ...(input.agentSummaryModel ? { summaryModel: input.agentSummaryModel } : {}),
    });
    if (summary.status === "applied") {
      summaryApplied = true;
      summaryStats = {
        batchesPlanned: summary.batchesPlanned,
        batchesProcessed: summary.batchesProcessed,
        summarizedMessageCount: summary.summarizedMessageCount,
      };
      working = summary.entries ?? working;
      currentTokens = summary.postTokenCount;
      input.onEntriesCommitted?.(invalidateAssistantTokenUsage(working));
    } else {
      runtime.logger?.debug("Agent summary did not apply; falling through to fallback", {
        ...traceContextToLogContext(input.traceContext),
        event: "compact.agent_summary.skipped",
        module: "core.runtime",
        phase: input.phase,
        reason: summary.reason,
        trigger: input.trigger,
      });
    }
  }

  // ── 步骤 5：未执行成功的步骤 4 时，仍超初始阈值则无条件兜底截断回合 ──
  if (!summaryApplied && currentTokens > compression.baselineTokens) {
    throwIfTurnAborted(input.abortSignal);
    truncation = await truncateOldestTurns(runtime, {
      entries: working,
      events: input.events,
      model: input.model,
      traceContext: input.traceContext,
      tokenCalibration,
      trigger: boundaryTrigger,
      phase: input.phase,
      compactReason: input.compactReason,
      dropAllRemovable: input.dropAllRemovable,
    });
    if (truncation.applied) {
      truncationApplied = true;
      working = truncation.entries;
      currentTokens = truncation.postTokenCount;
      input.onEntriesCommitted?.(invalidateAssistantTokenUsage(working));
    }
  }

  const changed =
    level1Applied ||
    toolRemovalApplied ||
    textTruncationApplied ||
    summaryApplied ||
    truncationApplied;
  return {
    entries: working,
    changed,
    level1Applied,
    toolRemovalApplied,
    textTruncationApplied,
    summaryApplied,
    truncationApplied,
    ...(payload ? { payload } : {}),
    removedToolCallCount,
    textTruncatedCount,
    ...(truncation ? { truncation } : {}),
    ...(summaryStats ? { summary: summaryStats } : {}),
    preTokenCount,
    postTokenCount: currentTokens,
    tokenCalibration,
  };
}

