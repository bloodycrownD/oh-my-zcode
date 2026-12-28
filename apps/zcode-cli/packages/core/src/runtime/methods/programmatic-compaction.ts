import { resolveContextCompression } from "../../compact/context-compression-policy.js";
import { CompactPhase, CompactReason } from "../deps.js";
import type { Model, SessionEvent, TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import { invalidateAssistantTokenUsage } from "../../agent/message-history.js";
import { runCompactionPipeline } from "./compaction-pipeline.js";

export interface ProgrammaticCompactionResult {
  applied: boolean;
  entries: readonly RuntimeMessageEntry[];
  truncatedResultCount: number;
  truncatedInputCount: number;
  /** 步骤 2：移除的旧工具调用次数。 */
  removedToolCallCount: number;
  /** 步骤 3：截断的旧文本消息条数。 */
  textTruncatedCount: number;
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
  /** 只在这份条目上做压缩；缺省取运行中的消息历史。 */
  entries?: readonly RuntimeMessageEntry[];
  /** 不看初始阈值，把保护区之外的回合全部截掉（提示过长恢复的第二次尝试）。 */
  dropAllRemovable?: boolean;
  /** 提示过长恢复第二次跳过 AGENT 总结，强制走步骤 5。 */
  skipAgentSummary?: boolean;
  /** 仅测试注入的摘要模型。 */
  agentSummaryModel?: Model;
}

export const PROGRAMMATIC_COMPACT_SKIPPED_TEXT = "上下文已是最新，无需压缩";

/**
 * 强制执行五级程序化压缩（不看压缩阈值与闲置时间），结果立即写回运行中的消息历史：
 * 步骤 1 成对移除旧工具记录/移除旧 reasoning（已合并，不看初始阈值），步骤 2 已并入步骤 1，
 * 步骤 3 截断旧文本，
 * 步骤 4 AGENT 总结（默认关闭），步骤 5 未执行成功总结时兜底截断回合。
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
    removedToolCallCount: 0,
    textTruncatedCount: 0,
    droppedTurnCount: 0,
    preTokenCount: 0,
    postTokenCount: 0,
    displayText: PROGRAMMATIC_COMPACT_SKIPPED_TEXT,
    startedAt,
  };
  if (runtime.config.compact?.enabled === false || !compression.policy.enabled) return empty;

  const tools = runtime.getTools(options.model);
  const useMidConversationSystem =
    runtime.config.midConversationSystem?.mode === "force" ||
    options.model.properties.supportsMidConversationSystem;
  const manual = options.forcedTrigger === "manual";
  const phase = manual ? CompactPhase.StandaloneTurn : CompactPhase.Reactive;
  const compactReason = manual ? CompactReason.UserRequested : CompactReason.ProviderOverflow;
  const result = await runCompactionPipeline({
    runtime,
    entries,
    events: options.events,
    model: options.model,
    traceContext: options.traceContext,
    tools,
    compression,
    useMidConversationSystem,
    trigger: options.forcedTrigger,
    phase,
    compactReason,
    dropAllRemovable: options.dropAllRemovable,
    skipAgentSummary: options.skipAgentSummary,
    ...(options.agentSummaryModel ? { agentSummaryModel: options.agentSummaryModel } : {}),
  });
  if (!result.changed) {
    return {
      ...empty,
      entries: result.entries,
      preTokenCount: result.preTokenCount,
      postTokenCount: result.postTokenCount,
    };
  }

  const payload = result.payload;
  const truncatedInputCount = payload
    ? Math.max(0, (payload.truncatedToolCallIds?.length ?? 0) - payload.clearedToolCallIds.length)
    : 0;
  const parts: string[] = [];
  if (payload && (payload.clearedMessageCount > 0 || truncatedInputCount > 0)) {
    parts.push(
      `已截断 ${payload.clearedMessageCount} 处工具结果、${truncatedInputCount} 处工具输入`,
    );
  }
  if (result.removedToolCallCount > 0) {
    parts.push(`移除 ${result.removedToolCallCount} 次旧工具调用`);
  }
  if (result.textTruncatedCount > 0) {
    parts.push(`截断 ${result.textTruncatedCount} 条旧消息文本`);
  }
  if (result.summaryApplied) {
    parts.push(`总结 ${result.summary?.summarizedMessageCount ?? 0} 条较早消息`);
  }
  const truncation = result.truncation;
  if (truncation?.applied) {
    parts.push(`截掉最早 ${truncation.droppedTurnCount} 个回合`);
  }
  const returnedEntries = truncation?.applied
    ? truncation.entries
    : invalidateAssistantTokenUsage(result.entries);
  return {
    applied: true,
    entries: returnedEntries,
    truncatedResultCount: payload?.clearedMessageCount ?? 0,
    truncatedInputCount,
    removedToolCallCount: result.removedToolCallCount,
    textTruncatedCount: result.textTruncatedCount,
    droppedTurnCount: truncation?.applied ? truncation.droppedTurnCount : 0,
    preTokenCount: payload?.preMicrocompactTokenCount ?? result.preTokenCount,
    postTokenCount: result.postTokenCount,
    displayText: parts.length > 0 ? parts.join("，") : "已压缩上下文",
    startedAt,
  };
}
