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
  MessageWithParts,
  Model,
  SessionEvent,
  TraceContext,
} from "../deps.js";
import { hydrateMessageHistoryFromSession } from "../../agent/session-history-hydrator.js";
import {
  createRuntimeUserEntry,
  invalidateAssistantTokenUsage,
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
  estimateEntryTokenCountsWithUsage,
  insertTruncatedNotice,
} from "../../compact/drop-oldest-turns.js";
import {
  calibrateLocalTokens,
  estimateToolDefinitionTokens,
  type TokenEstimateCalibration,
} from "../../compact/usage-token-calibration.js";
import { estimateTokens } from "../../context/utils.js";
import { isCompactPreservableSessionMessage } from "../../agent/compact-session.js";
import { activeSessionMessages } from "../../agent/session-history-hydrator.js";
import { rebuildContextPrefix } from "./context-refresh.js";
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
  /** 走了持久化路径：边界已落库，entries 是按冷启动流程从原始消息重建的，不是入参裁剪后的结果。 */
  rebuiltFromStore?: boolean;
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
  /** 只在传入的条目上截断并返回结果，不改运行历史与存储。 */
  writeBack?: boolean;
  /** 调用方在改写前按最近 provider usage 算好的比例；不传时在本次条目上现算。 */
  tokenCalibration?: TokenEstimateCalibration;
}

/**
 * 第二级程序化压缩：占用超过初始阈值时，把最早的回合整回合拿掉，立即生效。
 *
 * 以持久化的会话消息为准决定留哪些：先在会话里写一条「截断边界」（沿用上游压缩边界的
 * 持久化与冷恢复路径，正文是「消息被截断…」提示），再按冷恢复同样的方式从会话库重建
 * 运行历史。这样重启前后模型看到的历史一致——此前按运行时条目截、边界却按持久化消息
 * 选保留段，两边对不上，重启后保留的上下文比压缩时少得多。
 * 存储里的原始消息一条不删，History 工具读到的始终是原文。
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
  const tools = runtime.getTools(options.model);
  const hasHistoryTool = tools.some((tool) => tool.name === "History");
  const noticeText = hasHistoryTool
    ? CONTEXT_COMPRESSION_TRUNCATED_NOTICE
    : CONTEXT_COMPRESSION_TRUNCATED_NOTICE_WITHOUT_HISTORY;
  const toolDefinitionLocalTokens = estimateToolDefinitionTokens(tools);
  const sourceEstimate = estimateEntryTokenCountsWithUsage(
    options.entries,
    useMidConversationSystem,
    toolDefinitionLocalTokens,
  );
  const tokenCalibration = options.tokenCalibration ?? sourceEstimate.calibration;
  const systemPromptLocalTokens = options.entries.reduce(
    (total, entry, index) =>
      "message" in entry && entry.message.role === "system"
        ? total + (sourceEstimate.tokenCounts[index] ?? 0)
        : total,
    0,
  );
  const requestDrop = dropOldestTurnsForRequest({
    entries: options.entries,
    baselineTokens: compression.baselineTokens,
    protectedMessages: compression.policy.protectedMessages,
    useMidConversationSystem,
    dropAllRemovable: options.dropAllRemovable,
    tokenCalibration,
  });
  const preTokenCount = requestDrop.preTokenCount;
  const estimate = (entries: readonly RuntimeMessageEntry[]) =>
    calibrateLocalTokens(
      estimateEntryTokenCounts(entries, useMidConversationSystem).reduce(
        (total, count) => total + count,
        0,
      ),
      tokenCalibration,
    );

  const persisted =
    options.writeBack === false
      ? undefined
      : await loadPersistedCut(runtime, {
          baselineTokens: compression.baselineTokens,
          minMessages: compression.policy.protectedMessages,
          dropAll: options.dropAllRemovable === true,
          tokenScale: tokenCalibration?.scale,
          // provider input 含系统提示词与工具定义；持久化消息只有对话正文，选择保留段时要补上。
          extraLocalTokens: tokenCalibration
            ? systemPromptLocalTokens + tokenCalibration.fixedLocalTokens
            : 0,
        });
  if (!persisted) {
    // 没有会话存储（或会话带分支回退记录）时退回只动运行时条目：本次进程内生效，不落边界。
    if (requestDrop.droppedTurnCount === 0)
      return notApplied(options.entries, preTokenCount, noticeText);
    const entries = invalidateAssistantTokenUsage(
      insertTruncatedNotice(
        requestDrop.entries,
        createRuntimeUserEntry(noticeText, legacySyntheticRuntimeMetadata()),
      ),
    );
    if (options.writeBack !== false) {
      runtime.messageHistory.replaceMessages(
        preserveCanonicalContextPrefix(
          runtime.messageHistory.borrowReadOnlyRuntimeEntries(),
          entries,
        ),
      );
      runtime.readFileState.clear();
    }
    return {
      applied: true,
      entries,
      droppedTurnCount: requestDrop.droppedTurnCount,
      droppedEntryCount: requestDrop.droppedEntryCount,
      preTokenCount,
      postTokenCount: estimate(entries),
      noticeText,
    };
  }
  // 砍到保护区边缘仍超过初始阈值：照常发送、接受略超，不报错。
  if (persisted.kept.length === 0 || persisted.droppedMessageCount === 0) {
    return notApplied(options.entries, preTokenCount, noticeText);
  }

  const summaryMessageId = createMessageId();
  const keptHeadIndex = persisted.active.indexOf(persisted.kept[0]!);
  const boundary = buildManualCompactBoundary({
    boundaryId: createCompactBoundaryId(),
    compactReason: options.compactReason,
    lastSummarizedMessageId: persisted.active[keptHeadIndex - 1]?.info.id,
    phase: options.phase,
    postCompactTokenCount: 0,
    preCompactTokenCount: preTokenCount,
    summarizedMessageCount: persisted.droppedMessageCount,
    summaryMessageId,
    traceContext: options.traceContext,
    trigger: options.trigger,
    ...preservedSegmentFor(persisted.kept, summaryMessageId),
  });
  await persistCompactSummaryBoundary(runtime, {
    boundary,
    model: options.model,
    summaryText: noticeText,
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

  // 与冷恢复同一条路径重建：边界提示 + 保留段 + 之后的消息。
  await rebuildRuntimeHistoryAfterCompactBoundary(runtime, summaryMessageId);
  const entries = invalidateAssistantTokenUsage(
    runtime.messageHistory.borrowReadOnlyRuntimeEntries(),
  );
  runtime.messageHistory.replaceMessages(entries);
  const postTokenCount = estimate(entries);
  runtime.logger?.info("Oldest turns truncated", {
    ...traceContextToLogContext(options.traceContext),
    droppedMessageCount: persisted.droppedMessageCount,
    event: "compact.truncate.applied",
    keptMessageCount: persisted.kept.length,
    module: "core.runtime",
    postTokenCount,
    preTokenCount,
    trigger: options.trigger,
  });
  return {
    applied: true,
    entries,
    droppedTurnCount: Math.max(1, requestDrop.droppedTurnCount),
    droppedEntryCount: persisted.droppedMessageCount,
    preTokenCount,
    postTokenCount,
    summaryMessageId,
    noticeText,
    rebuiltFromStore: true,
  };
}

function notApplied(
  entries: readonly RuntimeMessageEntry[],
  preTokenCount: number,
  noticeText: string,
): CompactTruncationOutcome {
  return {
    applied: false,
    entries,
    droppedTurnCount: 0,
    droppedEntryCount: 0,
    preTokenCount,
    postTokenCount: preTokenCount,
    noticeText,
  };
}

interface PersistedCut {
  active: MessageWithParts[];
  kept: MessageWithParts[];
  /** 保留段的估算 token 数。 */
  keptTokens: number;
  droppedMessageCount: number;
}

/**
 * 在持久化的活跃消息里，从最新的消息往前收，直到再加一条就会超过初始阈值；至少留 minMessages
 * 条（保护区）。按消息粒度保留连续后缀，工具调用与结果在同一持久化消息内不拆对。
 * dropAll 时只留保护区。返回 undefined 表示这次不能按持久化消息截。
 */
async function loadPersistedCut(
  runtime: AgentRuntimeInternal,
  limits: {
    baselineTokens: number;
    minMessages: number;
    dropAll: boolean;
    tokenScale?: number;
    extraLocalTokens?: number;
  },
): Promise<PersistedCut | undefined> {
  if (!runtime.sessionStore) return undefined;
  const [session, messages] = await Promise.all([
    runtime.sessionStore.getSession(runtime.sessionId),
    runtime.sessionStore.messages({ sessionID: runtime.sessionId }),
  ]);
  // 带分支回退记录的会话，保留段与分支的交互没有验证过，先不动它的历史。
  if (session?.revert) return undefined;
  const active = activeSessionMessages(messages ?? []).filter(isCompactPreservableSessionMessage);
  const tokenScale = limits.tokenScale ?? 1;
  const extraTokens = (limits.extraLocalTokens ?? 0) * tokenScale;
  if (active.length === 0) {
    return {
      active,
      kept: [],
      keptTokens: Math.ceil(extraTokens),
      droppedMessageCount: 0,
    };
  }
  const sizes = active.map((message) => persistedTokens([message]) * tokenScale);
  let start = active.length - 1;
  let total = (sizes[start] ?? 0) + extraTokens;
  let keptMessages = 1;
  while (start > 0) {
    const mustKeep = keptMessages < limits.minMessages;
    if (!mustKeep && (limits.dropAll || total + (sizes[start - 1] ?? 0) > limits.baselineTokens)) {
      break;
    }
    start -= 1;
    total += sizes[start] ?? 0;
    keptMessages += 1;
  }
  const kept = active.slice(start);
  return {
    active,
    kept,
    keptTokens: Math.ceil(total),
    droppedMessageCount: active.length - kept.length,
  };
}

/** 模型会看到的正文规模（token）：文本、推理、工具入参与工具输出，中文按两个字符一个 token。 */
function persistedTokens(messages: readonly MessageWithParts[]): number {
  let tokens = 0;
  for (const message of messages) {
    for (const part of message.parts as unknown as Array<Record<string, unknown>>) {
      if (part.type === "text" || part.type === "reasoning") {
        tokens += estimateTokens(String(part.text ?? ""));
      } else if (part.type === "tool") {
        const state = (part.state ?? {}) as Record<string, unknown>;
        tokens += estimateTokens(JSON.stringify(state.input ?? ""));
        const output = state.output;
        tokens += estimateTokens(
          typeof output === "string" ? output : JSON.stringify(output ?? ""),
        );
      }
    }
  }
  return tokens;
}

export async function rebuildRuntimeHistoryAfterCompactBoundary(
  runtime: AgentRuntimeInternal,
  summaryMessageId: MessageId,
): Promise<void> {
  if (!runtime.sessionStore) return;
  runtime.messageHistory.reset();
  const messages = (await runtime.sessionStore.messages({ sessionID: runtime.sessionId })) ?? [];
  await hydrateMessageHistoryFromSession({
    artifactStore: runtime.artifactStore,
    history: runtime.messageHistory,
    messages,
  });
  runtime.clearDeferredHistoryHydration();
  rebuildContextPrefix(runtime);
  runtime.latestConversationMessageId = summaryMessageId;
  runtime.readFileState.clear();
}

export function preservedSegmentFor(
  kept: readonly MessageWithParts[],
  summaryMessageId: MessageId,
): { keptMessageCount: number; preservedSegment: CompactBoundaryPayload["preservedSegment"] } {
  return {
    keptMessageCount: kept.length,
    preservedSegment: {
      anchorMessageId: summaryMessageId,
      headMessageId: kept[0]!.info.id,
      tailMessageId: kept.at(-1)!.info.id,
    },
  };
}

/** 与上游压缩摘要同一落库形状：一条隐藏的 user 消息 + 正文 + 带边界的 compaction part。 */
export async function persistCompactSummaryBoundary(
  runtime: AgentRuntimeInternal,
  input: {
    boundary: CompactBoundaryPayload;
    model: Model;
    summaryText: string;
    summaryMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<void> {
  if (!runtime.sessionStore) return;
  const created = Date.now();
  let messagePersisted = false;
  try {
    await runtime.persistMessage(
      {
        id: input.summaryMessageId,
        sessionID: runtime.sessionId,
        role: "user",
        time: { created },
        summary: { title: "Compact summary", body: input.summaryText, diffs: [] },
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
    messagePersisted = true;
    await runtime.persistPart(
      {
        id: createPartId(),
        sessionID: runtime.sessionId,
        messageID: input.summaryMessageId,
        type: "text",
        text: input.summaryText,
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
  } catch (error) {
    if (messagePersisted) {
      try {
        await runtime.sessionStore.removeMessage({
          sessionID: runtime.sessionId,
          messageID: input.summaryMessageId,
        });
      } catch {
        // 清理失败不覆盖原始写入错误。
      }
    }
    throw error;
  }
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
