import { DEFAULT_MICROCOMPACT_RESULT_TRUNCATE_NOTICE_WITHOUT_HISTORY } from "../../compact/microcompact.js";
import { resolveContextCompression } from "../../compact/context-compression-policy.js";
import { maybeLocalMicrocompactRuntimeEntries } from "../helpers/index.js";
import {
  filterOutputTokenContinuationEntries,
  preserveCanonicalContextPrefix,
} from "./turn-output-token-continuation.js";
import { SessionEventType, traceContextToLogContext } from "../deps.js";
import type { Model, SessionEvent, TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";

export interface ProgrammaticCompactionResult {
  applied: boolean;
  entries: readonly import("../../agent/message-history.js").RuntimeMessageEntry[];
  truncatedResultCount: number;
  truncatedInputCount: number;
  preTokenCount: number;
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
  /** 只在这份条目上压缩；缺省取运行中的消息历史。 */
  entries?: readonly import("../../agent/message-history.js").RuntimeMessageEntry[];
  /** false 时不写回运行历史，只返回结果（提示过长恢复在当前回合的请求上用）。 */
  writeBack?: boolean;
}

export const PROGRAMMATIC_COMPACT_SKIPPED_TEXT = "上下文已是最新，无需压缩";

/**
 * 强制执行第一级程序化压缩（不看阈值与闲置时间），并把截断结果写回运行中的消息历史。
 * 手动 /compact 与提示过长恢复共用；第二级不在这里做。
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
    preTokenCount: 0,
    postTokenCount: 0,
    displayText: PROGRAMMATIC_COMPACT_SKIPPED_TEXT,
    startedAt,
  };
  if (runtime.config.compact?.enabled === false || !compression.policy.enabled) return empty;

  const hasHistoryTool = runtime.getTools(options.model).some((tool) => tool.name === "History");
  const useMidConversationSystem =
    runtime.config.midConversationSystem?.mode === "force" ||
    options.model.properties.supportsMidConversationSystem;
  const result = maybeLocalMicrocompactRuntimeEntries({
    config: {
      enabled: true,
      force: true,
      forcedTrigger: options.forcedTrigger,
      fieldCapChars: compression.policy.fieldCapChars,
      protectedTurns: compression.policy.protectedTurns,
      resultTruncateNotice: hasHistoryTool
        ? undefined
        : DEFAULT_MICROCOMPACT_RESULT_TRUNCATE_NOTICE_WITHOUT_HISTORY,
    },
    entries,
    useMidConversationSystem,
  });
  if (!result.payload) {
    runtime.logger?.debug("Programmatic compaction skipped", {
      ...traceContextToLogContext(options.traceContext),
      event: "compact.programmatic.skipped",
      module: "core.runtime",
      reason: result.decision.reason,
      trigger: options.forcedTrigger,
    });
    return empty;
  }

  if (options.writeBack !== false) {
    const recordableEntries = filterOutputTokenContinuationEntries(result.entries);
    runtime.messageHistory.replaceMessages(
      preserveCanonicalContextPrefix(
        runtime.messageHistory.borrowReadOnlyRuntimeEntries(),
        recordableEntries,
      ),
    );
  }
  const event = runtime.createEvent(
    SessionEventType.MicrocompactBoundary,
    {
      ...result.payload,
      traceId: options.traceContext.traceId,
      turnId: options.traceContext.turnId,
    },
    options.traceContext,
  );
  await runtime.appendEvent(event, options.traceContext);
  options.events.push(event);

  const payload = result.payload;
  const truncatedInputCount = Math.max(
    0,
    (payload.truncatedToolCallIds?.length ?? 0) - payload.clearedToolCallIds.length,
  );
  return {
    applied: true,
    entries: result.entries,
    truncatedResultCount: payload.clearedMessageCount,
    truncatedInputCount,
    preTokenCount: payload.preMicrocompactTokenCount,
    postTokenCount: payload.postMicrocompactTokenCount,
    displayText: `已截断 ${payload.clearedMessageCount} 处工具结果、${truncatedInputCount} 处工具输入`,
    startedAt,
  };
}
