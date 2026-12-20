import { CompactPhase, CompactReason, traceContextToLogContext } from "../deps.js";
import type { Model, SessionEvent, TraceContext } from "../deps.js";
import type { LocalMicrocompactPolicyConfig } from "../../compact/microcompact.js";
import { resolveContextCompression } from "../../compact/context-compression-policy.js";
import {
  evaluateAutoCompressionTrigger,
  runCompactionPipeline,
} from "./compaction-pipeline.js";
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
  });
  if (!evaluation) {
    this.logger?.debug("Microcompact skipped", {
      ...traceContextToLogContext(turnTraceContext),
      event: "compact.micro.skipped",
      modelStepIndex: context.modelStepIndex,
      module: "core.runtime",
      phase: context.phase,
      reason: "not_triggered",
      thresholdTokens: compression.compressTokens,
      trigger: undefined,
    });
    return false;
  }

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
