import { createModelId, createModelProviderId } from "@zcode/contracts";
import {
  CompactPhase,
  CompactReason,
  CompactTrigger,
  SessionEventType,
  createCompactBoundaryId,
  createMessageId,
  createPartId,
  traceContextToLogContext,
} from "../deps.js";
import type {
  CompactBoundaryPayload,
  MessageId,
  Model,
  SessionEvent,
  TraceContext,
} from "../deps.js";
import {
  createRuntimeUserEntry,
  legacySyntheticRuntimeMetadata,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import { buildManualCompactBoundary } from "../../compact/manual.js";
import { resolveContextCompression } from "../../compact/context-compression-policy.js";
import {
  CONTEXT_COMPRESSION_TRUNCATED_NOTICE,
  CONTEXT_COMPRESSION_TRUNCATED_NOTICE_WITHOUT_HISTORY,
  dropOldestTurnsForRequest,
  estimateEntryTokenCounts,
  findTurnStartIndexes,
  insertTruncatedNotice,
} from "../../compact/drop-oldest-turns.js";
import { selectPersistedCompactTail } from "../helpers/compact-preservation.js";
import { preserveCanonicalContextPrefix } from "./turn-output-token-continuation.js";
import type { AgentRuntimeInternal } from "../internal.js";

export interface CompactTruncationOutcome {
  applied: boolean;
  entries: readonly RuntimeMessageEntry[];
  droppedTurnCount: number;
  droppedEntryCount: number;
  preTokenCount: number;
  postTokenCount: number;
  summaryMessageId?: MessageId;
  noticeText: string;
}

export interface CompactTruncationOptions {
  entries: readonly RuntimeMessageEntry[];
  events: SessionEvent[];
  model: Model;
  traceContext: TraceContext;
  trigger: CompactTrigger;
  phase: CompactPhase;
  compactReason: CompactReason;
  /** 不看初始阈值，把保护区之外的回合全部截掉（提示过长恢复的第二次尝试）。 */
  dropAllRemovable?: boolean;
  /** 只在传入的条目上截断并返回结果，不改运行历史与存储（没有会话存储时也会如此）。 */
  writeBack?: boolean;
}

/**
 * 第二级程序化压缩：占用超过初始阈值时，把最早的回合从运行历史里整回合拿掉，
 * 立即生效。存储里的原始消息一条不删；在会话里写一条「截断边界」（沿用上游压缩边界的
 * 持久化与冷恢复路径），冷启动后历史从边界处开始，前面只保留没被截掉的最近回合。
 */
export async function truncateOldestTurns(
  runtime: AgentRuntimeInternal,
  options: CompactTruncationOptions,
): Promise<CompactTruncationOutcome> {
  const compression = resolveContextCompression(
    runtime.config.contextCompression,
    options.model.properties.contextWindow,
  );
  const useMidConversationSystem =
    runtime.config.midConversationSystem?.mode === "force" ||
    options.model.properties.supportsMidConversationSystem;
  const drop = dropOldestTurnsForRequest({
    entries: options.entries,
    baselineTokens: compression.baselineTokens,
    protectedTurns: compression.policy.protectedTurns,
    useMidConversationSystem,
    dropAllRemovable: options.dropAllRemovable,
  });
  const hasHistoryTool = runtime.getTools(options.model).some((tool) => tool.name === "History");
  const noticeText = hasHistoryTool
    ? CONTEXT_COMPRESSION_TRUNCATED_NOTICE
    : CONTEXT_COMPRESSION_TRUNCATED_NOTICE_WITHOUT_HISTORY;
  const unchanged: CompactTruncationOutcome = {
    applied: false,
    entries: options.entries,
    droppedTurnCount: 0,
    droppedEntryCount: 0,
    preTokenCount: drop.preTokenCount,
    postTokenCount: drop.preTokenCount,
    noticeText,
  };
  if (drop.droppedTurnCount === 0) return unchanged;

  const noticeEntry = createRuntimeUserEntry(noticeText, legacySyntheticRuntimeMetadata());
  const entries = insertTruncatedNotice(drop.entries, noticeEntry);
  const outcome: CompactTruncationOutcome = {
    applied: true,
    entries,
    droppedTurnCount: drop.droppedTurnCount,
    droppedEntryCount: drop.droppedEntryCount,
    preTokenCount: drop.preTokenCount,
    postTokenCount: estimateEntryTokenCounts(entries, useMidConversationSystem).reduce(
      (total, count) => total + count,
      0,
    ),
    noticeText,
  };
  if (options.writeBack === false) return outcome;

  const summaryMessageId = createMessageId();
  outcome.summaryMessageId = summaryMessageId;
  const boundary = await buildTruncationBoundary(runtime, {
    droppedTurnCount: drop.droppedTurnCount,
    droppedEntryCount: drop.droppedEntryCount,
    model: options.model,
    options,
    postTokenCount: outcome.postTokenCount,
    preTokenCount: drop.preTokenCount,
    summaryMessageId,
    totalTurnCount: findTurnStartIndexes(options.entries).length,
  });
  await persistTruncationBoundary(runtime, {
    boundary,
    model: options.model,
    noticeText,
    summaryMessageId,
    traceContext: options.traceContext,
  });

  const boundaryEvent = runtime.createEvent(
    SessionEventType.CompactBoundary,
    boundary,
    options.traceContext,
  );
  await runtime.appendEvent(boundaryEvent, options.traceContext);
  options.events.push(boundaryEvent);
  runtime.messageHistory.replaceMessages(
    preserveCanonicalContextPrefix(runtime.messageHistory.borrowReadOnlyRuntimeEntries(), entries),
  );
  runtime.latestConversationMessageId = summaryMessageId;
  runtime.readFileState.clear();
  runtime.logger?.info("Oldest turns truncated", {
    ...traceContextToLogContext(options.traceContext),
    droppedEntryCount: outcome.droppedEntryCount,
    droppedTurnCount: outcome.droppedTurnCount,
    event: "compact.truncate.applied",
    module: "core.runtime",
    postTokenCount: outcome.postTokenCount,
    preTokenCount: outcome.preTokenCount,
    trigger: options.trigger,
  });
  return outcome;
}

async function buildTruncationBoundary(
  runtime: AgentRuntimeInternal,
  input: {
    droppedEntryCount: number;
    droppedTurnCount: number;
    model: Model;
    options: CompactTruncationOptions;
    postTokenCount: number;
    preTokenCount: number;
    summaryMessageId: MessageId;
    totalTurnCount: number;
  },
): Promise<CompactBoundaryPayload> {
  const { options } = input;
  const preservation = runtime.sessionStore
    ? await selectPersistedCompactTail({
        sessionStore: runtime.sessionStore,
        sessionId: runtime.sessionId,
        summaryMessageId: input.summaryMessageId,
        groupsPreserved: Math.max(0, input.totalTurnCount - input.droppedTurnCount),
      })
    : { keptMessageCount: 0 };
  return buildManualCompactBoundary({
    boundaryId: createCompactBoundaryId(),
    compactReason: options.compactReason,
    lastSummarizedMessageId: runtime.latestConversationMessageId,
    phase: options.phase,
    postCompactTokenCount: input.postTokenCount,
    preCompactTokenCount: input.preTokenCount,
    summarizedMessageCount: input.droppedEntryCount,
    summaryMessageId: input.summaryMessageId,
    traceContext: options.traceContext,
    trigger: options.trigger,
    truePostCompactTokenCount: input.postTokenCount,
    ...(preservation.keptMessageCount > 0
      ? { keptMessageCount: preservation.keptMessageCount }
      : {}),
    ...(preservation.preservedSegment ? { preservedSegment: preservation.preservedSegment } : {}),
  });
}

/** 与上游压缩摘要同一落库形状：一条隐藏的 user 消息 + 正文 + 带边界的 compaction part。 */
async function persistTruncationBoundary(
  runtime: AgentRuntimeInternal,
  input: {
    boundary: CompactBoundaryPayload;
    model: Model;
    noticeText: string;
    summaryMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<void> {
  if (!runtime.sessionStore) return;
  const created = Date.now();
  await runtime.persistMessage(
    {
      id: input.summaryMessageId,
      sessionID: runtime.sessionId,
      role: "user",
      time: { created },
      summary: { title: "Compact summary", body: input.noticeText, diffs: [] },
      agent: runtime.config.agentName ?? "zcode-agent",
      modelSelection: resolvePersistedModel(runtime, input.model),
      semantics: {
        origin: "agent_runtime",
        kind: "compact_summary",
        uiVisibility: "hidden",
        providerVisibility: "visible",
        transcriptVisibility: "hidden",
      },
      system: runtime.config.systemPrompt,
      tools: Object.fromEntries(runtime.getTools().map((tool) => [tool.name, true])),
    },
    input.traceContext,
  );
  await runtime.persistPart(
    {
      id: createPartId(),
      sessionID: runtime.sessionId,
      messageID: input.summaryMessageId,
      type: "text",
      text: input.noticeText,
      synthetic: true,
      time: { start: created, end: created },
    },
    input.traceContext,
  );
  await runtime.persistPart(
    {
      id: createPartId(),
      sessionID: runtime.sessionId,
      messageID: input.summaryMessageId,
      type: "compaction",
      auto: input.boundary.trigger !== CompactTrigger.Manual,
      trigger: input.boundary.trigger,
      phase: input.boundary.phase,
      compactReason: input.boundary.compactReason,
      tail_start_id: input.boundary.lastSummarizedMessageId,
      compactBoundary: input.boundary,
    },
    input.traceContext,
  );
}

function resolvePersistedModel(runtime: AgentRuntimeInternal, model: Model) {
  if (model) return { providerId: model.providerId, modelId: model.modelId };
  const selection = runtime.getSessionModelSelection();
  return selection
    ? {
        providerId: createModelProviderId(selection.providerId),
        modelId: createModelId(selection.modelId),
      }
    : undefined;
}
