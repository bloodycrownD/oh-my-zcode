import { DEFAULT_MICROCOMPACT_RESULT_TRUNCATE_NOTICE_WITHOUT_HISTORY } from "../../compact/microcompact.js";
import { resolveContextCompression } from "../../compact/context-compression-policy.js";
import { estimateEntryTokenCounts } from "../../compact/drop-oldest-turns.js";
import { calibrateLocalTokens } from "../../compact/usage-token-calibration.js";
import { maybeLocalMicrocompactRuntimeEntries } from "../helpers/index.js";
import {
  filterOutputTokenContinuationEntries,
  preserveCanonicalContextPrefix,
} from "./turn-output-token-continuation.js";
import {
  CompactPhase,
  CompactReason,
  CompactTrigger,
  SessionEventType,
  traceContextToLogContext,
} from "../deps.js";
import type { Model, SessionEvent, TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import { invalidateAssistantTokenUsage } from "../../agent/message-history.js";
import { truncateOldestTurns } from "./compact-truncation.js";

export interface ProgrammaticCompactionResult {
  applied: boolean;
  entries: readonly RuntimeMessageEntry[];
  truncatedResultCount: number;
  truncatedInputCount: number;
  /** 第二级：被截掉的最早回合数。 */
  droppedTurnCount: number;
  preTokenCount: number;
  /** 压缩后的估算占用。 */
  postTokenCount: number;
  displayText: string;
  startedAt: number;
}

export interface ProgrammaticCompactionOptions {
  events: SessionEvent[];
  model: Model;
  traceContext: TraceContext;
  /** 人工触发时的触发源。 */
  forcedTrigger: "manual" | "reactive";
  /** 只在这份条目上做第一级；缺省取运行中的消息历史。 */
  entries?: readonly RuntimeMessageEntry[];
  /** 不看初始阈值，把保护区之外的回合全部截掉（提示过长恢复的第二次尝试）。 */
  dropAllRemovable?: boolean;
}

export const PROGRAMMATIC_COMPACT_SKIPPED_TEXT = "上下文已是最新，无需压缩";

/**
 * 强制执行两级程序化压缩（不看压缩阈值与闲置时间），结果立即写回运行中的消息历史：
 * 第一级截短保护区之外过长的工具输入输出；之后占用仍超初始阈值时，第二级截掉最早的回合。
 * 手动 /compact 与提示过长恢复共用。
 */
export async function runProgrammaticCompaction(
  runtime: AgentRuntimeInternal,
  options: ProgrammaticCompactionOptions,
): Promise<ProgrammaticCompactionResult> {
  const startedAt = Date.now();
  const compression = resolveContextCompression(
    runtime.config.contextCompression,
    options.model.properties.contextWindow,
  );
  const entries = options.entries ?? runtime.messageHistory.borrowReadOnlyRuntimeEntries();
  const empty: ProgrammaticCompactionResult = {
    applied: false,
    entries,
    truncatedResultCount: 0,
    truncatedInputCount: 0,
    droppedTurnCount: 0,
    preTokenCount: 0,
    postTokenCount: 0,
    displayText: PROGRAMMATIC_COMPACT_SKIPPED_TEXT,
    startedAt,
  };
  if (runtime.config.compact?.enabled === false || !compression.policy.enabled) return empty;

  const tools = runtime.getTools(options.model);
  const hasHistoryTool = tools.some((tool) => tool.name === "History");
  const useMidConversationSystem =
    runtime.config.midConversationSystem?.mode === "force" ||
    options.model.properties.supportsMidConversationSystem;
  const result = maybeLocalMicrocompactRuntimeEntries({
    config: {
      enabled: true,
      force: true,
      forcedTrigger: options.forcedTrigger,
      fieldCapChars: compression.policy.fieldCapChars,
      protectedMessages: compression.policy.protectedMessages,
      resultTruncateNotice: hasHistoryTool
        ? undefined
        : DEFAULT_MICROCOMPACT_RESULT_TRUNCATE_NOTICE_WITHOUT_HISTORY,
    },
    entries,
    useMidConversationSystem,
    tools,
  });

  const payload = result.payload;
  if (payload) {
    const recordableEntries = invalidateAssistantTokenUsage(
      filterOutputTokenContinuationEntries(result.entries),
    );
    runtime.messageHistory.replaceMessages(
      preserveCanonicalContextPrefix(
        runtime.messageHistory.borrowReadOnlyRuntimeEntries(),
        recordableEntries,
      ),
    );
    const event = runtime.createEvent(
      SessionEventType.MicrocompactBoundary,
      {
        ...payload,
        traceId: options.traceContext.traceId,
        turnId: options.traceContext.turnId,
      },
      options.traceContext,
    );
    await runtime.appendEvent(event, options.traceContext);
    options.events.push(event);
  } else {
    runtime.logger?.debug("Programmatic compaction: nothing to truncate in tool content", {
      ...traceContextToLogContext(options.traceContext),
      event: "compact.programmatic.level1_skipped",
      module: "core.runtime",
      reason: result.decision.reason,
      trigger: options.forcedTrigger,
    });
  }

  // 第二级：占用仍超初始阈值时截掉最早的回合；没有可截短的工具内容时也照样判断。
  const afterLevel1 = calibrateLocalTokens(
    estimateEntryTokenCounts(result.entries, useMidConversationSystem).reduce(
      (total, count) => total + count,
      0,
    ),
    result.tokenCalibration,
  );
  const manual = options.forcedTrigger === "manual";
  const truncation =
    afterLevel1 > compression.baselineTokens
      ? await truncateOldestTurns(runtime, {
          entries: result.entries,
          events: options.events,
          model: options.model,
          traceContext: options.traceContext,
          tokenCalibration: result.tokenCalibration,
          trigger: manual ? CompactTrigger.Manual : CompactTrigger.Reactive,
          phase: manual ? CompactPhase.StandaloneTurn : CompactPhase.Reactive,
          compactReason: manual ? CompactReason.UserRequested : CompactReason.ProviderOverflow,
          dropAllRemovable: options.dropAllRemovable,
        })
      : undefined;
  if (!payload && !truncation?.applied) return empty;

  const truncatedInputCount = payload
    ? Math.max(0, (payload.truncatedToolCallIds?.length ?? 0) - payload.clearedToolCallIds.length)
    : 0;
  const parts: string[] = [];
  if (payload) {
    parts.push(
      `已截断 ${payload.clearedMessageCount} 处工具结果、${truncatedInputCount} 处工具输入`,
    );
  }
  if (truncation?.applied) parts.push(`，截掉最早 ${truncation.droppedTurnCount} 个回合`);
  return {
    applied: true,
    entries: truncation?.applied
      ? truncation.entries
      : invalidateAssistantTokenUsage(result.entries),
    truncatedResultCount: payload?.clearedMessageCount ?? 0,
    truncatedInputCount,
    droppedTurnCount: truncation?.droppedTurnCount ?? 0,
    preTokenCount: payload?.preMicrocompactTokenCount ?? truncation?.preTokenCount ?? afterLevel1,
    postTokenCount: truncation
      ? truncation.postTokenCount
      : (payload?.postMicrocompactTokenCount ?? afterLevel1),
    displayText: parts.join(""),
    startedAt,
  };
}
