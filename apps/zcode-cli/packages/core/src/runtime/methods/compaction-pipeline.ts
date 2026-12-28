import type { ModelToolContract } from "@zcode/contracts";
import { MicrocompactTrigger } from "@zcode/contracts";
import { CompactPhase, CompactReason, CompactTrigger, traceContextToLogContext } from "../deps.js";
import type { Model, SessionEvent, TraceContext } from "../deps.js";
import {
  invalidateAssistantTokenUsage,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import type { ResolvedContextCompression } from "../../compact/context-compression-policy.js";
import {
  calibrateLocalTokens,
  type TokenEstimateCalibration,
} from "../../compact/usage-token-calibration.js";
import { runAgentSummary } from "./agent-summary.js";
import { resolveInitialCalibration } from "./compaction-trigger.js";
export { evaluateAutoCompressionTrigger } from "./compaction-trigger.js";
import { runLightCompactionSteps } from "./compaction-light-steps.js";
import { truncateOldestTurns, type CompactTruncationOutcome } from "./compact-truncation.js";
import { throwIfTurnAborted } from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { maybeLocalMicrocompactRuntimeEntries } from "../helpers/compact.js";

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
 * 自动/手动/恢复三条入口共用的上下文压缩流水线：
 * 1 成对移除旧工具记录 + 移除旧 reasoning（合并为一步，不看初始阈值）；2 已并入 1，编号保留；
 * 3 截断旧文本；4 AGENT 总结（默认关闭）；5 无条件兜底截断回合（仅在步骤 4 未成功执行时）。
 * 步骤 1 之后的每级结束后重算占用，达到初始阈值即停止。
 */
export async function runCompactionPipeline(
  input: CompactionPipelineInput,
): Promise<CompactionPipelineResult> {
  const { runtime, compression } = input;
  const policy = compression.policy;
  const tools = input.tools;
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

  const light = {
    runtime,
    events: input.events,
    tools,
    compression,
    useMidConversationSystem,
    trigger: input.trigger,
    phase: input.phase,
    traceContext: input.traceContext,
    tokenCalibration,
    ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
    ...(input.onEntriesCommitted ? { onEntriesCommitted: input.onEntriesCommitted } : {}),
  };
  let summaryStats: CompactionPipelineResult["summary"];
  let truncation: CompactTruncationOutcome | undefined;

  // ── 步骤 1–3 ──
  const steps = await runLightCompactionSteps(light, {
    entries: input.entries,
    tokenCount: preTokenCount,
    preTokenCount,
  });
  let working = steps.entries;
  let currentTokens = steps.tokenCount;
  // 步骤 1 = 成对移除旧工具记录 + 字段截断/reasoning 移除：任一生效都算这一级应用，
  // 请求侧据此追加「消息被压缩」提示。
  const level1Applied = steps.level1Applied || steps.toolRemovalApplied;
  const { toolRemovalApplied, textTruncationApplied } = steps;
  const { removedToolCallCount, textTruncatedCount } = steps;
  const payload = steps.payload;

  // 闲置触发只做步骤 1，不做后续降级。
  if (input.trigger === MicrocompactTrigger.TimeBased) {
    return {
      entries: working,
      changed: level1Applied,
      level1Applied,
      toolRemovalApplied,
      textTruncationApplied: false,
      summaryApplied: false,
      truncationApplied: false,
      ...(payload ? { payload } : {}),
      removedToolCallCount,
      textTruncatedCount: 0,
      preTokenCount,
      postTokenCount: currentTokens,
      tokenCalibration,
    };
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
      working = summary.entries ?? working;
      currentTokens = summary.postTokenCount;
      input.onEntriesCommitted?.(invalidateAssistantTokenUsage(working));
      summaryStats = {
        batchesPlanned: summary.batchesPlanned,
        batchesProcessed: summary.batchesProcessed,
        summarizedMessageCount: summary.summarizedMessageCount,
      };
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
  if (!summaryStats && currentTokens > compression.baselineTokens) {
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
      working = truncation.entries;
      currentTokens = truncation.postTokenCount;
      if (truncation.rebuiltFromStore) {
        // 持久化路径写完边界后按冷启动流程从原始消息重建了运行历史，而步骤 1–3 只改内存、
        // 不落库，它们的结果随重建恢复成了原文（截短的工具结果、移除的工具记录与推理都会
        // 回来）。对重建后的条目重跑步骤 1–3，发出去的请求才是压缩后的内容。
        const replayed = await runLightCompactionSteps(light, {
          entries: working,
          tokenCount: currentTokens,
          preTokenCount,
          replay: true,
        });
        working = replayed.entries;
        currentTokens = replayed.tokenCount;
        runtime.logger?.info("Light compaction reapplied after truncation", {
          ...traceContextToLogContext(input.traceContext),
          event: "compact.light_steps.reapplied",
          module: "core.runtime",
          phase: input.phase,
          postTokenCount: currentTokens,
          preTokenCount: truncation.postTokenCount,
          replayedToolRemoval: replayed.toolRemovalApplied,
          replayedTextTruncationCount: replayed.textTruncatedCount,
          trigger: input.trigger,
        });
      }
      input.onEntriesCommitted?.(invalidateAssistantTokenUsage(working));
    }
  }

  const changed =
    level1Applied ||
    toolRemovalApplied ||
    textTruncationApplied ||
    summaryStats !== undefined ||
    truncation?.applied === true;
  return {
    entries: working,
    changed,
    level1Applied,
    toolRemovalApplied,
    textTruncationApplied,
    summaryApplied: summaryStats !== undefined,
    truncationApplied: truncation?.applied === true,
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
