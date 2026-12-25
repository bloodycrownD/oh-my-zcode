import { CoreErrorType, createCoreError, traceContextToLogContext } from "../deps.js";
import type { ModelToolContract } from "../deps.js";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import {
  buildContextCompressionNoticeEntries,
  dropOldestTurnsForRequest,
  estimateEntryTokenCounts,
  estimateEntryTokenCountsWithUsage,
  insertTruncatedNotice,
} from "../../compact/drop-oldest-turns.js";
import { resolveContextCompression } from "../../compact/context-compression-policy.js";
import { logRejectedTokenCalibrationScale } from "./context-token-calibration-cache.js";
import {
  calibrateLocalTokens,
  estimateToolDefinitionTokens,
  scaleLocalTokens,
  type TokenEstimateCalibration,
} from "../../compact/usage-token-calibration.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";

export const CONTEXT_COMPRESSION_OVERHEAD_ERROR_MESSAGE = "系统提示词与工具定义超过初始阈值";

export interface RequestSideCompressionOutcome {
  compressed: boolean;
  truncated: boolean;
  droppedTurnCount: number;
  estimatedTokenCount: number;
  baselineTokens: number;
  overheadTokens: number;
}

/**
 * 请求侧的程序化压缩（第二级）与固定开销检查。
 * 只改发给模型的这份条目，不写回运行历史；第一级由 microcompactIfNeeded 先完成。
 */
export function applyRequestSideContextCompression(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  requestEntries: readonly RuntimeMessageEntry[],
  tools: readonly ModelToolContract[],
  level1Applied: boolean,
): { entries: RuntimeMessageEntry[]; outcome: RequestSideCompressionOutcome } {
  const compression = resolveContextCompression(
    runtime.config.contextCompression,
    state.model.properties.contextWindow,
  );
  const useMidConversationSystem =
    runtime.config.midConversationSystem?.mode === "force" ||
    state.model.properties.supportsMidConversationSystem;
  const toolDefinitionLocalTokens = estimateToolDefinitionTokens(tools);
  const { tokenCounts: entryTokens, calibration } = estimateEntryTokenCountsWithUsage(
    requestEntries,
    useMidConversationSystem,
    toolDefinitionLocalTokens,
    (scale) =>
      logRejectedTokenCalibrationScale(
        runtime.logger,
        traceContextToLogContext(state.turnTraceContext),
        scale,
      ),
  );
  const estimatedTokenCount = calibrateLocalTokens(
    entryTokens.reduce((total, count) => total + count, 0),
    calibration,
  );
  // 固定开销只有系统提示词（system 角色的条目）和全部工具定义。不能用「第一个回合起点之前」
  // 来圈：子代理这类会话没有真实用户消息，那样会把整段对话都算成固定开销，对话一超过初始
  // 阈值就被拦下，根本轮不到自动压缩。
  const systemPromptLocalTokens = entryTokens.reduce(
    (total, count, index) =>
      "message" in requestEntries[index]! && requestEntries[index]!.message.role === "system"
        ? total + count
        : total,
    0,
  );
  const systemPromptTokens = scaleLocalTokens(systemPromptLocalTokens, calibration);
  const toolDefinitionTokens = scaleLocalTokens(toolDefinitionLocalTokens, calibration);
  const overheadTokens = systemPromptTokens + toolDefinitionTokens;
  const baselineTokens = compression.baselineTokens;
  const disabled: RequestSideCompressionOutcome = {
    compressed: false,
    truncated: false,
    droppedTurnCount: 0,
    estimatedTokenCount,
    baselineTokens,
    overheadTokens,
  };
  if (runtime.config.compact?.enabled === false || !compression.policy.enabled) {
    return { entries: [...requestEntries], outcome: disabled };
  }

  // 系统提示词加工具定义是无论怎么裁对话都降不下来的固定开销，超过初始阈值就拦下。
  if (overheadTokens > baselineTokens) {
    // 数值字段名避开 "token" 字样，否则默认日志脱敏（sensitiveKeyPattern）会把
    // 固定开销和初始阈值替换成 [Redacted]，事后查日志拿不到排查数字。
    throw createCoreError(
      CoreErrorType.ModelError,
      `${CONTEXT_COMPRESSION_OVERHEAD_ERROR_MESSAGE}：系统提示词约 ${systemPromptTokens} tokens、工具定义约 ${toolDefinitionTokens} tokens，合计 ${overheadTokens} tokens，初始阈值 ${baselineTokens} tokens；请调大初始阈值或减少 MCP 工具`,
      {
        context: {
          providerCode: "context_compression_overhead_exceeded",
          reason: "context_compression_overhead_exceeded",
          source: "compaction",
          overheadEstimate: overheadTokens,
          baselineEstimate: baselineTokens,
          systemPromptEstimate: systemPromptTokens,
          toolDefinitionEstimate: toolDefinitionTokens,
        },
        recoverable: false,
      },
    );
  }

  // 初始阈值是一次压缩停下来的位置，不是每个请求的上限：请求侧只在提示过长恢复
  // 升级（dropAllRemovableTurns）时才截回合，其余情况交给压缩流程在写回时完成。
  const escalate = state.turnRequestState.dropAllRemovableTurns === true;
  const drop = dropOldestTurnsForRequest({
    entries: requestEntries,
    protectedMessages: compression.policy.protectedMessages,
    useMidConversationSystem,
    dropAllRemovable: escalate,
    tokenCalibration: calibration,
    // 不升级时把阈值放到无穷大，等于不截。
    baselineTokens: escalate ? baselineTokens : Number.MAX_SAFE_INTEGER,
  });
  const hasHistoryTool = tools.some((tool) => tool.name === "History");
  const notices = buildContextCompressionNoticeEntries({
    compressed: level1Applied,
    truncated: drop.droppedTurnCount > 0,
    hasHistoryTool,
  });
  let entries = drop.entries;
  if (notices.truncatedNotice) entries = insertTruncatedNotice(entries, notices.truncatedNotice);
  if (notices.compressedNotice) entries = [...entries, notices.compressedNotice];

  const outcome: RequestSideCompressionOutcome = {
    compressed: level1Applied,
    truncated: drop.droppedTurnCount > 0,
    droppedTurnCount: drop.droppedTurnCount,
    estimatedTokenCount,
    baselineTokens,
    overheadTokens,
  };
  if (outcome.compressed || outcome.truncated) {
    runtime.logger?.info("Context compression applied to request", {
      ...traceContextToLogContext(state.turnTraceContext),
      baselineTokens,
      compressed: outcome.compressed,
      droppedTurnCount: outcome.droppedTurnCount,
      estimatedTokenCount,
      event: "compact.request.applied",
      module: "core.runtime",
      overheadTokens,
      postTokenCount: drop.postTokenCount,
      status: "completed",
      truncated: outcome.truncated,
    });
  }
  return { entries, outcome };
}

/** 步骤 4 调模型前调用：固定开销（系统提示词 + 全部工具定义）超过初始阈值时直接报错。 */
export function assertContextCompressionOverheadWithinBaseline(input: {
  entries: readonly RuntimeMessageEntry[];
  tools: readonly ModelToolContract[];
  useMidConversationSystem?: boolean;
  tokenCalibration?: TokenEstimateCalibration;
  baselineTokens: number;
}): { systemPromptTokens: number; toolDefinitionTokens: number; overheadTokens: number } {
  const entryTokens = estimateEntryTokenCounts(input.entries, input.useMidConversationSystem);
  const systemPromptLocalTokens = input.entries.reduce(
    (total, entry, index) =>
      "message" in entry && entry.message.role === "system"
        ? total + (entryTokens[index] ?? 0)
        : total,
    0,
  );
  const systemPromptTokens = scaleLocalTokens(systemPromptLocalTokens, input.tokenCalibration);
  const toolDefinitionTokens = scaleLocalTokens(
    estimateToolDefinitionTokens(input.tools),
    input.tokenCalibration,
  );
  const overheadTokens = systemPromptTokens + toolDefinitionTokens;
  if (overheadTokens > input.baselineTokens) {
    throw createCoreError(
      CoreErrorType.ModelError,
      `${CONTEXT_COMPRESSION_OVERHEAD_ERROR_MESSAGE}：系统提示词约 ${systemPromptTokens} tokens、工具定义约 ${toolDefinitionTokens} tokens，合计 ${overheadTokens} tokens，初始阈值 ${input.baselineTokens} tokens；请调大初始阈值或减少 MCP 工具`,
      {
        context: {
          providerCode: "context_compression_overhead_exceeded",
          reason: "context_compression_overhead_exceeded",
          source: "compaction",
          overheadEstimate: overheadTokens,
          baselineEstimate: input.baselineTokens,
          systemPromptEstimate: systemPromptTokens,
          toolDefinitionEstimate: toolDefinitionTokens,
        },
        recoverable: false,
      },
    );
  }
  return { systemPromptTokens, toolDefinitionTokens, overheadTokens };
}

export { estimateToolDefinitionTokens };
