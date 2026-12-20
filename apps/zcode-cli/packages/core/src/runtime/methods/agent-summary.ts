import type { MessageId, Model, ModelToolContract } from "@zcode/contracts";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import { activeSessionMessages } from "../../agent/session-history-hydrator.js";
import { isCompactPreservableSessionMessage } from "../../agent/compact-session.js";
import {
  AGENT_SUMMARY_SYSTEM_PROMPT,
  buildAgentSummaryUserContent,
  formatAgentSummaryBatchLabel,
  validateAgentSummaryResult,
} from "../../compact/agent-summary-prompt.js";
import {
  collectAgentSummaryCandidates,
  MAX_AGENT_SUMMARY_BATCHES,
  planAgentSummaryBatches,
} from "../../compact/agent-summary-plan.js";
export {
  collectAgentSummaryCandidates,
  MAX_AGENT_SUMMARY_BATCHES,
  planAgentSummaryBatches,
} from "../../compact/agent-summary-plan.js";
export type {
  AgentSummaryBatch,
  AgentSummaryCandidate,
} from "../../compact/agent-summary-plan.js";
import type { AgentSummaryCandidate } from "../../compact/agent-summary-plan.js";
import { buildManualCompactBoundary } from "../../compact/manual.js";
import { resolveHistoryMessagePaths } from "../../session-context/history-message-path.js";
import {
  createChildTraceContext,
  createCompactBoundaryId,
  createMessageId,
  traceContextToLogContext,
} from "../deps.js";
import type {
  CompactPhase,
  CompactReason,
  CompactTrigger,
  Model as ModelValue,
  SessionEvent,
  TraceContext,
} from "../deps.js";
import type { TokenEstimateCalibration } from "../../compact/usage-token-calibration.js";
import { assertContextCompressionOverheadWithinBaseline } from "./context-compression.js";
import { preservedSegmentFor } from "./compact-truncation.js";
import {
  commitAgentSummary,
  estimateEntriesWithSummary,
} from "./agent-summary-persist.js";
import { isTurnCancellationError, throwIfTurnAborted } from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { resolveModelRequestSessionTypeFromTaskType } from "./model-request-session-type.js";
import { createRuntimeModel } from "./runtime-model.js";
import { runCompactSummaryModelRequest } from "./compact-summary-model-request.js";
import { recordModelUsageFact } from "./usage-observability.js";

export const AGENT_SUMMARY_MAX_OUTPUT_TOKENS = 1024;

export interface AgentSummaryOutcome {
  status: "applied" | "skipped" | "failed";
  reason?: string;
  entries?: readonly RuntimeMessageEntry[];
  summaryMessageId?: MessageId;
  batchesPlanned: number;
  batchesProcessed: number;
  summarizedMessageCount: number;
  preTokenCount: number;
  postTokenCount: number;
}

export interface RunAgentSummaryInput {
  entries: readonly RuntimeMessageEntry[];
  events: SessionEvent[];
  model: Model;
  tools: readonly ModelToolContract[];
  useMidConversationSystem?: boolean;
  protectedMessages: number;
  baselineTokens: number;
  preTokenCount: number;
  aggregateTokens: number;
  tokenCalibration?: TokenEstimateCalibration;
  trigger: CompactTrigger;
  phase: CompactPhase;
  compactReason: CompactReason;
  traceContext: TraceContext;
  abortSignal?: AbortSignal;
  /** 仅测试注入；生产路径总是按会话选择经 createRuntimeModel 创建。 */
  summaryModel?: Model;
}

/**
 * 步骤 4：AGENT 总结（默认关闭）。按可选文本 token 贪心分批，模型逐批摘要并累计拼接；
 * 每批后重算占用，达到初始阈值立即停止并落盘；失败/超批上限时不改运行历史，由步骤 5 兜底。
 */
export async function runAgentSummary(
  runtime: AgentRuntimeInternal,
  input: RunAgentSummaryInput,
): Promise<AgentSummaryOutcome> {
  const baseOutcome = {
    batchesPlanned: 0,
    batchesProcessed: 0,
    summarizedMessageCount: 0,
    preTokenCount: input.preTokenCount,
    postTokenCount: input.preTokenCount,
  };
  try {
    throwIfTurnAborted(input.abortSignal);
    if (!runtime.sessionStore) return { status: "skipped", reason: "no_session_store", ...baseOutcome };
    const [session, rawMessages] = await Promise.all([
      runtime.sessionStore.getSession(runtime.sessionId),
      runtime.sessionStore.messages({ sessionID: runtime.sessionId }),
    ]);
    if (session?.revert) return { status: "skipped", reason: "session_reverted", ...baseOutcome };
    const active = activeSessionMessages(rawMessages ?? []).filter(
      isCompactPreservableSessionMessage,
    );
    const collectedCandidates = collectAgentSummaryCandidates(
      input.entries,
      input.protectedMessages,
      input.tokenCalibration,
    );
    if (collectedCandidates.length === 0) {
      return { status: "skipped", reason: "no_candidates", ...baseOutcome };
    }
    // 只有旧摘要、没有新的保护区外原始消息时跳过总结，避免反复重写同一份摘要。
    if (!collectedCandidates.some((candidate) => candidate.origin !== "compact_summary")) {
      return { status: "skipped", reason: "no_new_candidates", ...baseOutcome };
    }
    const messageIds = collectedCandidates
      .map((candidate) => candidate.sourceMessageId ?? candidate.messageId)
      .filter((messageId): messageId is MessageId => Boolean(messageId));
    const hasHistoryTool = input.tools.some((tool) => tool.name === "History");
    const pathMap =
      hasHistoryTool && messageIds.length > 0
        ? await resolveHistoryMessagePaths({
            sessionStore: runtime.sessionStore,
            sessionId: runtime.sessionId,
            messageIds,
          })
        : new Map();
    const candidates: AgentSummaryCandidate[] = collectedCandidates.map((candidate) => {
      const messageId = candidate.sourceMessageId ?? candidate.messageId;
      const historyPath = messageId ? pathMap.get(messageId) : undefined;
      return {
        ...candidate,
        ...(historyPath ? { historyPath } : {}),
      };
    });
    const batches = planAgentSummaryBatches(candidates, input.aggregateTokens);

    // 固定开销（系统提示词 + 工具定义）在调模型前检查；超限错误由调用方直接抛出。
    assertContextCompressionOverheadWithinBaseline({
      entries: input.entries,
      tools: input.tools,
      useMidConversationSystem: input.useMidConversationSystem,
      tokenCalibration: input.tokenCalibration,
      baselineTokens: input.baselineTokens,
    });

    let summaryModel: ModelValue;
    if (input.summaryModel) {
      summaryModel = input.summaryModel;
    } else {
      summaryModel = createRuntimeModel(runtime, {
        selection: runtime.getSessionModelSelection(),
      });
    }
    const modelRequestSessionType = resolveModelRequestSessionTypeFromTaskType(
      runtime.config.taskType,
    );

    const summarizedEntryIndexes = new Set<number>();
    const sections: string[] = [];
    let batchesProcessed = 0;
    let reachedBaseline = false;
    for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
      if (batchIndex >= MAX_AGENT_SUMMARY_BATCHES) break;
      throwIfTurnAborted(input.abortSignal);
      const batch = batches[batchIndex]!;
      const batchTraceContext = createChildTraceContext(input.traceContext, {
        attributes: { querySource: "compact", summaryBatch: batchIndex },
      });
      const startedAt = Date.now();
      const networkEventStartIndex = input.events.length;
      let result: Awaited<ReturnType<typeof runCompactSummaryModelRequest>> | undefined;
      try {
        result = await runCompactSummaryModelRequest({
          logger: runtime.logger,
          model: summaryModel,
          request: {
            abortSignal: input.abortSignal,
            maxOutputTokens: AGENT_SUMMARY_MAX_OUTPUT_TOKENS,
            messages: [
              { role: "system", content: AGENT_SUMMARY_SYSTEM_PROMPT },
              { role: "user", content: buildAgentSummaryUserContent(batch) },
            ] as Parameters<ModelValue["generateText"]>[0]["messages"],
            tools: [],
            modelRequestSessionType,
            traceContext: batchTraceContext,
          },
        });
      } catch (caught) {
        await recordModelUsageFact(runtime, {
          events: input.events,
          model: summaryModel,
          networkEventStartIndex,
          querySource: "compact",
          error: caught,
          startedAt,
          status: isTurnCancellationError(caught, input.abortSignal) ? "cancelled" : "error",
          traceContext: batchTraceContext,
        });
        if (isTurnCancellationError(caught, input.abortSignal)) throw caught;
        runtime.logger?.warn("Agent summary batch failed", {
          ...traceContextToLogContext(batchTraceContext),
          batchIndex,
          errorMessage: caught instanceof Error ? caught.message : String(caught),
          event: "compact.agent_summary.batch_failed",
          module: "core.runtime",
          status: "failed",
        });
        return {
          status: "failed",
          reason: "model_request_failed",
          ...baseOutcome,
          batchesPlanned: batches.length,
          batchesProcessed,
        };
      }
      await recordModelUsageFact(runtime, {
        events: input.events,
        model: summaryModel,
        networkEventStartIndex,
        querySource: "compact",
        result,
        startedAt,
        status: "completed",
        traceContext: batchTraceContext,
      });

      const validated = validateAgentSummaryResult(result);
      if (!validated.ok) {
        runtime.logger?.warn("Agent summary batch invalid", {
          ...traceContextToLogContext(batchTraceContext),
          batchIndex,
          event: "compact.agent_summary.invalid",
          module: "core.runtime",
          reason: validated.reason,
          status: "failed",
        });
        return {
          status: "failed",
          reason: validated.reason,
          ...baseOutcome,
          batchesPlanned: batches.length,
          batchesProcessed,
        };
      }
      batchesProcessed += 1;
      for (const candidate of batch.candidates) summarizedEntryIndexes.add(candidate.index);
      sections.push(`${formatAgentSummaryBatchLabel(batch)}\n${validated.text}`);
      const combinedSummary = sections.join("\n\n");
      const postTokenCount = estimateEntriesWithSummary({
        entries: input.entries,
        summarizedEntryIndexes,
        summaryText: combinedSummary,
        useMidConversationSystem: input.useMidConversationSystem,
        tokenCalibration: input.tokenCalibration,
      });
      if (postTokenCount <= input.baselineTokens) {
        reachedBaseline = true;
        break;
      }
    }

    const processedBatches = batches.slice(0, batchesProcessed);
    if (!reachedBaseline && batches.length > MAX_AGENT_SUMMARY_BATCHES) {
      return {
        status: "failed",
        reason: "too_many_batches",
        ...baseOutcome,
        batchesPlanned: batches.length,
        batchesProcessed,
      };
    }
    if (processedBatches.length === 0) {
      return {
        status: "failed",
        reason: "no_batches_processed",
        ...baseOutcome,
        batchesPlanned: batches.length,
      };
    }

    const processedCandidates = processedBatches.flatMap((batch) => batch.candidates);
    const activeIds = new Set(active.map((message) => message.info.id));
    const lastCandidateWithId = [...processedCandidates]
      .reverse()
      .find((candidate) => {
        const id = candidate.sourceMessageId ?? candidate.messageId;
        return Boolean(id && activeIds.has(id));
      });
    const lastSummarizedMessageId = (
      lastCandidateWithId?.sourceMessageId ?? lastCandidateWithId?.messageId
    ) as MessageId | undefined;
    const processedPriorSummary = processedCandidates.some(
      (candidate) => candidate.origin === "compact_summary",
    );
    if (!lastSummarizedMessageId && !processedPriorSummary) {
      return {
        status: "failed",
        reason: "missing_summary_cutoff",
        ...baseOutcome,
        batchesPlanned: batches.length,
        batchesProcessed,
      };
    }
    const cutIndex = lastSummarizedMessageId
      ? active.findIndex((message) => message.info.id === lastSummarizedMessageId)
      : -1;
    if (lastSummarizedMessageId && cutIndex < 0) {
      return {
        status: "failed",
        reason: "persisted_cutoff_missing",
        ...baseOutcome,
        batchesPlanned: batches.length,
        batchesProcessed,
      };
    }
    // 只处理了旧摘要时没有新的原始 cutoff，保留全部活跃原始消息；新摘要边界仍会替换旧摘要。
    const kept = cutIndex >= 0 ? active.slice(cutIndex + 1) : active;
    const summaryText = sections.join("\n\n");
    const summaryMessageId = createMessageId();
    const summarizedMessageCount = summarizedEntryIndexes.size;
    const postTokenCount = estimateEntriesWithSummary({
      entries: input.entries,
      summarizedEntryIndexes,
      summaryText,
      useMidConversationSystem: input.useMidConversationSystem,
      tokenCalibration: input.tokenCalibration,
    });
    const boundary = buildManualCompactBoundary({
      boundaryId: createCompactBoundaryId(),
      compactReason: input.compactReason,
      ...(lastSummarizedMessageId ? { lastSummarizedMessageId } : {}),
      phase: input.phase,
      postCompactTokenCount: postTokenCount,
      preCompactTokenCount: input.preTokenCount,
      summarizedMessageCount,
      summaryMessageId,
      traceContext: input.traceContext,
      trigger: input.trigger,
      truePostCompactTokenCount: postTokenCount,
      keptMessageCount: kept.length,
      ...(kept.length > 0 ? preservedSegmentFor(kept, summaryMessageId) : {}),
    });

    const committed = await commitAgentSummary({
      runtime,
      boundary,
      model: summaryModel,
      summaryText,
      summaryMessageId,
      traceContext: input.traceContext,
      abortSignal: input.abortSignal,
      events: input.events,
      batchesPlanned: batches.length,
      batchesProcessed,
      summarizedMessageCount,
      preTokenCount: input.preTokenCount,
      postTokenCount,
      keptMessageCount: kept.length,
    });
    if (!committed.ok) {
      return {
        status: "failed",
        reason: committed.reason,
        ...baseOutcome,
        batchesPlanned: batches.length,
        batchesProcessed,
      };
    }
    return {
      status: "applied",
      entries: committed.entries,
      summaryMessageId,
      batchesPlanned: batches.length,
      batchesProcessed,
      summarizedMessageCount,
      preTokenCount: input.preTokenCount,
      postTokenCount,
    };
  } catch (caught) {
    if (isTurnCancellationError(caught, input.abortSignal)) throw caught;
    // 固定开销超限等配置/模型错误不应被静默当成「总结失败」继续走步骤 5。
    if (
      caught &&
      typeof caught === "object" &&
      "context" in caught &&
      (caught as { context?: { providerCode?: string } }).context?.providerCode ===
        "context_compression_overhead_exceeded"
    ) {
      throw caught;
    }
    runtime.logger?.warn("Agent summary failed", {
      ...traceContextToLogContext(input.traceContext),
      errorMessage: caught instanceof Error ? caught.message : String(caught),
      event: "compact.agent_summary.failed",
      module: "core.runtime",
      status: "failed",
    });
    return { status: "failed", reason: "unexpected_error", ...baseOutcome };
  }
}

