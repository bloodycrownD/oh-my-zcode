import type { ModelToolContract } from "@zcode/contracts";
import { MicrocompactTrigger } from "@zcode/contracts";
import { CompactPhase, SessionEventType, traceContextToLogContext } from "../deps.js";
import type { SessionEvent, TraceContext } from "../deps.js";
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
import { maybeLocalMicrocompactRuntimeEntries } from "../helpers/compact.js";
import { throwIfTurnAborted } from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  filterOutputTokenContinuationEntries,
  preserveCanonicalContextPrefix,
} from "./turn-output-token-continuation.js";

type MicrocompactPayload = ReturnType<typeof maybeLocalMicrocompactRuntimeEntries>["payload"];

export interface LightCompactionStepsContext {
  runtime: AgentRuntimeInternal;
  events: SessionEvent[];
  tools: readonly ModelToolContract[];
  compression: ResolvedContextCompression;
  useMidConversationSystem: boolean | undefined;
  trigger: MicrocompactTrigger;
  phase: CompactPhase;
  traceContext: TraceContext;
  tokenCalibration: TokenEstimateCalibration | undefined;
  abortSignal?: AbortSignal;
  /** 写回运行历史后回调当前条目（自动路径用于同步 turnRequestState）。 */
  onEntriesCommitted?: (entries: readonly RuntimeMessageEntry[]) => void;
}

export interface LightCompactionStepsResult {
  entries: readonly RuntimeMessageEntry[];
  tokenCount: number;
  level1Applied: boolean;
  toolRemovalApplied: boolean;
  textTruncationApplied: boolean;
  removedToolCallCount: number;
  textTruncatedCount: number;
  payload?: MicrocompactPayload;
}

/**
 * 只改内存、不落库的轻量步骤：1 成对移除保护区外旧工具调用/结果 + 移除旧 reasoning（两者
 * 之间没有阈值门控，合并为一步）；3 截断旧文本。每步之后重算占用，达到初始阈值即停止。
 *
 * replay 用于步骤 5 重建历史之后：那条路径按冷启动流程从原始消息重新加载，这些步骤的结果会随
 * 重建恢复成原文。重跑时不发边界事件、不记逐步日志，步骤 3 也不再按初始阈值提前停止，
 * 目的是把内容恢复到步骤 5 之前的状态。
 */
export async function runLightCompactionSteps(
  context: LightCompactionStepsContext,
  input: {
    entries: readonly RuntimeMessageEntry[];
    tokenCount: number;
    /** 流水线入口处的占用，仅用于日志。 */
    preTokenCount: number;
    replay?: boolean;
  },
): Promise<LightCompactionStepsResult> {
  const { runtime, compression } = context;
  const policy = compression.policy;
  const tools = context.tools;
  const hasHistoryTool = tools.some((tool) => tool.name === "History");
  const useMidConversationSystem = context.useMidConversationSystem;
  const gated = !input.replay;
  let working = input.entries;
  let currentTokens = input.tokenCount;
  let level1Applied = false;
  let toolRemovalApplied = false;
  let textTruncationApplied = false;
  let removedToolCallCount = 0;
  let textTruncatedCount = 0;
  let payload: MicrocompactPayload;

  const estimate = (entries: readonly RuntimeMessageEntry[]) =>
    calibrateLocalTokens(
      estimateEntryTokenCounts(entries, useMidConversationSystem).reduce(
        (total, count) => total + count,
        0,
      ),
      context.tokenCalibration,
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
    context.onEntriesCommitted?.(invalidateAssistantTokenUsage(next));
    working = next;
  };

  // ── 步骤 1（成对移除）：保护区外旧工具调用/结果整对移除并留占位 ──
  // 与下面的 reasoning 移除同属步骤 1，不看初始阈值：保护区外的工具记录对后续对话已无价值，
  // 原文随时可由 History 读回，先截到字段上限再整对移除只是多绕一步。
  const removed = removeOldToolEntries({
    entries: working,
    protectedMessages: policy.protectedMessages,
    hasHistoryTool,
  });
  if (removed.changed) {
    toolRemovalApplied = true;
    removedToolCallCount = removed.removedToolCallCount;
    writeBack(removed.entries);
    if (!input.replay) {
      runtime.logger?.info("Old tool calls removed", {
        ...traceContextToLogContext(context.traceContext),
        event: "compact.tools_removed",
        module: "core.runtime",
        phase: context.phase,
        postTokenCount: estimate(working),
        preTokenCount: input.preTokenCount,
        removedEntryCount: removed.removedEntryCount,
        removedToolCallCount: removed.removedToolCallCount,
        trigger: context.trigger,
      });
    }
  }

  const step1Config: LocalMicrocompactPolicyConfig = {
    enabled: true,
    force: true,
    forcedTrigger: context.trigger,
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
    tokenCalibration: context.tokenCalibration,
  });
  if (step1.payload) {
    payload = step1.payload;
    level1Applied = true;
    writeBack(step1.entries);
    if (!input.replay) {
      const event = runtime.createEvent(
        SessionEventType.MicrocompactBoundary,
        { ...payload, traceId: context.traceContext.traceId, turnId: context.traceContext.turnId },
        context.traceContext,
      );
      await runtime.appendEvent(event, context.traceContext);
      context.events.push(event);
      runtime.logger?.info("Microcompact applied", {
        ...traceContextToLogContext(context.traceContext),
        clearedMessageCount: payload.clearedMessageCount,
        event: "compact.micro.applied",
        module: "core.runtime",
        phase: context.phase,
        postMicrocompactTokenCount: payload.postMicrocompactTokenCount,
        preMicrocompactTokenCount: payload.preMicrocompactTokenCount,
        ...(step1.removedReasoningBlocks
          ? { removedReasoningBlocks: step1.removedReasoningBlocks }
          : {}),
        tokensSaved: payload.tokensSaved,
        trigger: payload.trigger,
      });
    }
    currentTokens = estimate(working);
  } else {
    // 成对移除已经改变了占用；没有字段截断/reasoning 移除时由这里重算。
    if (toolRemovalApplied) currentTokens = estimate(working);
    if (!input.replay) {
      runtime.logger?.debug("Microcompact skipped", {
        ...traceContextToLogContext(context.traceContext),
        event: "compact.micro.skipped",
        estimatedTokenCount: step1.decision.estimatedTokenCount,
        module: "core.runtime",
        phase: context.phase,
        reason: step1.decision.reason,
        thresholdTokens: step1.decision.thresholdTokens,
        trigger: context.trigger,
      });
    }
  }

  // 闲置触发只做步骤 1，不做后续降级。
  if (!input.replay && context.trigger === MicrocompactTrigger.TimeBased) {
    return finish();
  }

  // ── 步骤 3：从最早到最新逐条截断超长可见文本，达到初始阈值即停 ──
  if (!gated || currentTokens > compression.baselineTokens) {
    const protectedFromIndex = resolveProtectedEntryStartIndex(working, policy.protectedMessages);
    const candidateIds: Array<
      NonNullable<Extract<RuntimeMessageEntry, { sourceMessageId?: unknown }>["sourceMessageId"]>
    > = [];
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
      if (gated && currentTokens <= compression.baselineTokens) break;
      throwIfTurnAborted(context.abortSignal);
      const entry = working[index]!;
      if (isRuntimeAttachmentEntry(entry)) continue;
      if (!isOriginalTextConversationEntry(entry)) continue;
      if (!isMessageTextTruncatable(entry, policy.fieldCapChars)) continue;
      const historyPath = entry.sourceMessageId ? pathMap.get(entry.sourceMessageId) : undefined;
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
        ...traceContextToLogContext(context.traceContext),
        event: "compact.text_truncated",
        module: "core.runtime",
        phase: context.phase,
        postTokenCount: currentTokens,
        preTokenCount: input.preTokenCount,
        textTruncatedCount,
        trigger: context.trigger,
      });
    }
  }

  return finish();

  function finish(): LightCompactionStepsResult {
    return {
      entries: working,
      tokenCount: currentTokens,
      level1Applied,
      toolRemovalApplied,
      textTruncationApplied,
      removedToolCallCount,
      textTruncatedCount,
      ...(payload ? { payload } : {}),
    };
  }
}
