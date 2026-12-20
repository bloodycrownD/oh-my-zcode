import type {
  CompactBoundaryPayload,
  MessageId,
  Model,
  SessionEvent,
  TraceContext,
} from "@zcode/contracts";
import { SessionEventType, traceContextToLogContext } from "../deps.js";
import {
  compactSummaryRuntimeMetadata,
  createRuntimeUserEntry,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import { estimateEntryTokenCounts } from "../../compact/drop-oldest-turns.js";
import {
  calibrateLocalTokens,
  type TokenEstimateCalibration,
} from "../../compact/usage-token-calibration.js";
import { isTurnCancellationError } from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  persistCompactSummaryBoundary,
  rebuildRuntimeHistoryAfterCompactBoundary,
} from "./compact-truncation.js";

export function estimateEntriesWithSummary(input: {
  entries: readonly RuntimeMessageEntry[];
  summarizedEntryIndexes: ReadonlySet<number>;
  summaryText: string;
  useMidConversationSystem?: boolean;
  tokenCalibration?: TokenEstimateCalibration;
}): number {
  const kept = input.entries.filter((_, index) => !input.summarizedEntryIndexes.has(index));
  const summaryEntry = createRuntimeUserEntry(
    input.summaryText,
    compactSummaryRuntimeMetadata(),
  );
  const local = estimateEntryTokenCounts(
    [...kept, summaryEntry],
    input.useMidConversationSystem,
  ).reduce((total, count) => total + count, 0);
  return calibrateLocalTokens(local, input.tokenCalibration);
}

export interface CommitAgentSummaryInput {
  runtime: AgentRuntimeInternal;
  boundary: CompactBoundaryPayload;
  model: Model;
  summaryText: string;
  summaryMessageId: MessageId;
  traceContext: TraceContext;
  abortSignal?: AbortSignal;
  events: SessionEvent[];
  batchesPlanned: number;
  batchesProcessed: number;
  summarizedMessageCount: number;
  preTokenCount: number;
  postTokenCount: number;
  keptMessageCount: number;
}

export type CommitAgentSummaryResult =
  | { ok: true; entries: readonly RuntimeMessageEntry[] }
  | { ok: false; reason: "persist_failed" };

/** 落摘要消息与边界、按冷恢复路径重建运行历史并追加边界事件；失败时尽量回滚到摘要前。 */
export async function commitAgentSummary(
  input: CommitAgentSummaryInput,
): Promise<CommitAgentSummaryResult> {
  const { runtime } = input;
  const previousEntries = runtime.messageHistory.borrowReadOnlyRuntimeEntries();
  const previousLatestConversationMessageId = runtime.latestConversationMessageId;
  let messagePersisted = false;
  let boundaryEventAppended = false;
  try {
    await persistCompactSummaryBoundary(runtime, {
      boundary: input.boundary,
      model: input.model,
      summaryText: input.summaryText,
      summaryMessageId: input.summaryMessageId,
      traceContext: input.traceContext,
    });
    messagePersisted = true;
    // 先按冷恢复路径重建运行历史，成功后再写边界事件；失败时运行历史与事件都保持原样。
    await rebuildRuntimeHistoryAfterCompactBoundary(runtime, input.summaryMessageId);
    const boundaryEvent = runtime.createEvent(
      SessionEventType.CompactBoundary,
      input.boundary,
      input.traceContext,
    );
    await runtime.appendEvent(boundaryEvent, input.traceContext);
    input.events.push(boundaryEvent);
    boundaryEventAppended = true;
  } catch (caught) {
    if (messagePersisted) {
      try {
        await runtime.sessionStore?.removeMessage({
          sessionID: runtime.sessionId,
          messageID: input.summaryMessageId,
        });
      } catch {
        // 清理失败不覆盖原始错误。
      }
    }
    try {
      runtime.messageHistory.replaceMessages(previousEntries);
      runtime.latestConversationMessageId = previousLatestConversationMessageId;
    } catch {
      // 恢复内存历史失败不覆盖原始错误。
    }
    if (isTurnCancellationError(caught, input.abortSignal)) throw caught;
    runtime.logger?.warn("Agent summary persist failed", {
      ...traceContextToLogContext(input.traceContext),
      boundaryEventAppended,
      errorMessage: caught instanceof Error ? caught.message : String(caught),
      event: "compact.agent_summary.persist_failed",
      module: "core.runtime",
      status: "failed",
    });
    return { ok: false, reason: "persist_failed" };
  }

  const entries = runtime.messageHistory.borrowReadOnlyRuntimeEntries();
  runtime.logger?.info("Agent summary applied", {
    ...traceContextToLogContext(input.traceContext),
    batchesPlanned: input.batchesPlanned,
    batchesProcessed: input.batchesProcessed,
    event: "compact.agent_summary.applied",
    keptMessageCount: input.keptMessageCount,
    module: "core.runtime",
    postTokenCount: input.postTokenCount,
    preTokenCount: input.preTokenCount,
    summarizedMessageCount: input.summarizedMessageCount,
  });
  return { ok: true, entries };
}
