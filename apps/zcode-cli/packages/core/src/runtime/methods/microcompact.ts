import { CompactPhase, CompactReason, traceContextToLogContext } from "../deps.js";
import type { Model, SessionEvent, TraceContext } from "../deps.js";
import type { LocalMicrocompactPolicyConfig } from "../../compact/microcompact.js";
import { resolveContextCompression } from "../../compact/context-compression-policy.js";
import { evaluateAutoCompressionTrigger, runCompactionPipeline } from "./compaction-pipeline.js";
import {
  resolveInitialCalibration,
  type CompressionTriggerEstimate,
} from "./compaction-trigger.js";
import {
  currentTokenCalibrationCacheKey,
  logRejectedTokenCalibrationScale,
  refreshContextTokenCalibrationCache,
} from "./context-token-calibration-cache.js";
import {
  estimateToolDefinitionTokens,
  resolveUsableTokenCalibrationCache,
} from "../../compact/usage-token-calibration.js";
import { throwIfTurnAborted } from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { TurnRequestState } from "./turn-loop-state.js";

export interface MicrocompactRuntimeContext {
  events: SessionEvent[];
  turnTraceContext: TraceContext;
  model: Model;
  modelStepIndex: number;
  phase: CompactPhase;
  turnRequestState: TurnRequestState;
  /** 不看阈值与闲置时间直接执行第一级（手动 /compact、提示过长恢复）。 */
  force?: boolean;
  forcedTrigger?: LocalMicrocompactPolicyConfig["forcedTrigger"];
}

/**
 * 自动压缩入口：按策略判断是否触发（闲置 / 占用阈值），再走统一五级流水线。
 * 返回值表示第一级是否真的应用，供请求侧决定是否追加「消息被压缩」提示。
 */
export async function microcompactIfNeeded(
  this: AgentRuntimeInternal,
  turnTraceContext: TraceContext,
  _events: SessionEvent[],
  abortSignal: AbortSignal | undefined,
  context: MicrocompactRuntimeContext,
): Promise<boolean> {
  const compression = resolveContextCompression(
    this.config.contextCompression,
    context.model.properties.contextWindow,
  );
  if (this.config.compact?.enabled === false || !compression.policy.enabled) return false;
  throwIfTurnAborted(abortSignal);

  const tools = this.getTools(context.model);
  const useMidConversationSystem =
    this.config.midConversationSystem?.mode === "force" ||
    context.model.properties.supportsMidConversationSystem;
  // 新鲜锚点来自上一步已提交 assistant 的 usage：有就刷新缓存；没有（回滚/恢复/冷启动后的
  // 第一轮，或刚被压缩写回清掉）就沿用缓存，不让估算退回未校准的本地字符估算。
  const cacheKey = currentTokenCalibrationCacheKey(context.model, tools);
  const freshCalibration = context.force
    ? undefined
    : resolveInitialCalibration(
        context.turnRequestState.entries,
        useMidConversationSystem,
        tools,
        (scale) =>
          logRejectedTokenCalibrationScale(
            this.logger,
            traceContextToLogContext(turnTraceContext),
            scale,
          ),
      ).calibration;
  if (freshCalibration) {
    refreshContextTokenCalibrationCache(this, { calibration: freshCalibration, key: cacheKey });
  }
  const fallbackCalibration = resolveUsableTokenCalibrationCache(
    this.contextTokenCalibrationCache,
    cacheKey,
    estimateToolDefinitionTokens(tools),
  );
  const calibrationSource = freshCalibration ? "usage" : fallbackCalibration ? "cache" : "none";
  let lastEstimate: CompressionTriggerEstimate | undefined;
  const evaluation = evaluateAutoCompressionTrigger({
    config: {
      force: context.force === true,
      forcedTrigger: context.forcedTrigger,
    },
    compression,
    entries: context.turnRequestState.entries,
    tools,
    useMidConversationSystem,
    lastAssistantCompletedAtMs: this.lastAssistantCompletedAtMs,
    fallbackCalibration,
    onEstimate: (estimate) => {
      lastEstimate = estimate;
    },
  });
  if (!evaluation) {
    // 估算值已到触发线的八成以上才记一条 info：日志里的 token 数会被打码，这里用相对值留痕，
    // 便于事后判断「真实用量过线却没触发」是不是估算偏低。
    if (lastEstimate && lastEstimate.estimatedTokenCount >= compression.compressTokens * 0.8) {
      this.logger?.info("Microcompact approaching threshold", {
        ...traceContextToLogContext(turnTraceContext),
        event: "compact.micro.approaching",
        modelStepIndex: context.modelStepIndex,
        module: "core.runtime",
        phase: context.phase,
        calibrationScale: Number(lastEstimate.scale.toFixed(4)),
        calibrationSource,
        estimateOverThreshold: Number(
          (lastEstimate.estimatedTokenCount / compression.compressTokens).toFixed(4),
        ),
        thresholdTokens: compression.compressTokens,
      });
    }
    this.logger?.debug("Microcompact skipped", {
      ...traceContextToLogContext(turnTraceContext),
      event: "compact.micro.skipped",
      modelStepIndex: context.modelStepIndex,
      module: "core.runtime",
      phase: context.phase,
      reason: "not_triggered",
      thresholdTokens: compression.compressTokens,
      calibrationSource,
      trigger: undefined,
    });
    return false;
  }
  // 触发路径同样留一条比例与来源：回滚/恢复/冷启动后的第一轮没有新鲜锚点，只能从这条日志
  // 确认估算用的是缓存比例而不是裸估算。
  this.logger?.debug("Auto compression triggered", {
    ...traceContextToLogContext(turnTraceContext),
    event: "compact.auto.triggered",
    modelStepIndex: context.modelStepIndex,
    module: "core.runtime",
    phase: context.phase,
    trigger: evaluation.trigger,
    calibrationScale: Number((evaluation.tokenCalibration?.scale ?? 1).toFixed(4)),
    calibrationSource,
    estimateOverThreshold: Number(
      (evaluation.estimatedTokenCount / compression.compressTokens).toFixed(4),
    ),
  });

  const result = await runCompactionPipeline({
    runtime: this,
    entries: context.turnRequestState.entries,
    events: context.events,
    model: context.model,
    traceContext: turnTraceContext,
    tools,
    compression,
    useMidConversationSystem,
    trigger: evaluation.trigger,
    phase: context.phase,
    compactReason: CompactReason.ContextLimit,
    tokenCalibration: evaluation.tokenCalibration,
    abortSignal,
    onEntriesCommitted: (entries) => {
      context.turnRequestState.entries = entries;
    },
  });
  return result.level1Applied;
}
