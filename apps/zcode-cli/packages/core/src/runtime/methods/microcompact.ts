import { CompactPhase, SessionEventType, traceContextToLogContext } from "../deps.js";
import type { Model, SessionEvent, TraceContext } from "../deps.js";
import { invalidateAssistantTokenUsage } from "../../agent/message-history.js";
import {
  DEFAULT_MICROCOMPACT_RESULT_TRUNCATE_NOTICE_WITHOUT_HISTORY,
  type LocalMicrocompactPolicyConfig,
} from "../../compact/microcompact.js";
import { resolveContextCompression } from "../../compact/context-compression-policy.js";
import { estimateEntryTokenCounts } from "../../compact/drop-oldest-turns.js";
import {
  calibrateLocalTokens,
  type TokenEstimateCalibration,
} from "../../compact/usage-token-calibration.js";
import { truncateOldestTurns } from "./compact-truncation.js";
import { CompactReason, CompactTrigger } from "../deps.js";
import { MicrocompactTrigger } from "@zcode/contracts";
import { maybeLocalMicrocompactRuntimeEntries, throwIfTurnAborted } from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { TurnRequestState } from "./turn-loop-state.js";
import {
  filterOutputTokenContinuationEntries,
  preserveCanonicalContextPrefix,
} from "./turn-output-token-continuation.js";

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
 * 第一级程序化压缩的运行时入口：按策略配置触发，结果写回运行中的消息历史。
 * 返回是否真的截断了内容，供请求侧决定是否追加「消息被压缩」提示。
 */
export async function microcompactIfNeeded(
  this: AgentRuntimeInternal,
  turnTraceContext: TraceContext,
  events: SessionEvent[],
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
  const hasHistoryTool = tools.some((tool) => tool.name === "History");
  const microcompactConfig: LocalMicrocompactPolicyConfig = {
    enabled: true,
    thresholdTokens: compression.compressTokens,
    idleThresholdMinutes: compression.policy.idleMinutes,
    protectedMessages: compression.policy.protectedMessages,
    fieldCapChars: compression.policy.fieldCapChars,
    force: context.force === true,
    forcedTrigger: context.forcedTrigger,
    // 工作流 actor 等没有 History 的运行时不能承诺「可用 History 恢复」。
    resultTruncateNotice: hasHistoryTool
      ? undefined
      : DEFAULT_MICROCOMPACT_RESULT_TRUNCATE_NOTICE_WITHOUT_HISTORY,
  };
  const useMidConversationSystem =
    this.config.midConversationSystem?.mode === "force" ||
    context.model.properties.supportsMidConversationSystem;
  const result = maybeLocalMicrocompactRuntimeEntries({
    config: microcompactConfig,
    entries: context.turnRequestState.entries,
    lastAssistantCompletedAtMs: this.lastAssistantCompletedAtMs,
    useMidConversationSystem,
    tools,
  });

  // 第二级是一次压缩的后半段，不是每个请求的上限：只有本次确实因占用触发了压缩，
  // 才继续截到初始阈值；闲置触发与未触发都不做第二级，否则会话会贴着初始阈值反复截断。
  if (!result.payload) {
    if (result.decision.trigger === MicrocompactTrigger.TokenPressure) {
      await truncateIfOverBaseline(
        this,
        context,
        compression.baselineTokens,
        useMidConversationSystem,
        result.tokenCalibration,
      );
    }
    this.logger?.debug("Microcompact skipped", {
      ...traceContextToLogContext(turnTraceContext),
      event: "compact.micro.skipped",
      estimatedTokenCount: result.decision.estimatedTokenCount,
      modelStepIndex: context.modelStepIndex,
      module: "core.runtime",
      phase: context.phase,
      reason: result.decision.reason,
      thresholdTokens: result.decision.thresholdTokens,
      trigger: result.decision.trigger,
    });
    return false;
  }

  const recordableEntries = invalidateAssistantTokenUsage(
    filterOutputTokenContinuationEntries(result.entries),
  );
  this.messageHistory.replaceMessages(
    preserveCanonicalContextPrefix(
      this.messageHistory.borrowReadOnlyRuntimeEntries(),
      recordableEntries,
    ),
  );
  context.turnRequestState.entries = invalidateAssistantTokenUsage(result.entries);

  const payload = {
    ...result.payload,
    traceId: turnTraceContext.traceId,
    turnId: turnTraceContext.turnId,
  };
  const event = this.createEvent(SessionEventType.MicrocompactBoundary, payload, turnTraceContext);
  await this.appendEvent(event, turnTraceContext);
  events.push(event);

  this.logger?.info("Microcompact applied", {
    ...traceContextToLogContext(turnTraceContext),
    clearedMessageCount: payload.clearedMessageCount,
    event: "compact.micro.applied",
    modelStepIndex: context.modelStepIndex,
    module: "core.runtime",
    phase: context.phase,
    postMicrocompactTokenCount: payload.postMicrocompactTokenCount,
    preMicrocompactTokenCount: payload.preMicrocompactTokenCount,
    tokensSaved: payload.tokensSaved,
    trigger: payload.trigger,
  });
  if (payload.trigger === MicrocompactTrigger.TokenPressure) {
    await truncateIfOverBaseline(
      this,
      context,
      compression.baselineTokens,
      useMidConversationSystem,
      result.tokenCalibration,
    );
  }
  return true;
}

/** 占用仍超初始阈值时立即截掉最早的回合并写回（与上游自动压缩一致）。 */
async function truncateIfOverBaseline(
  runtime: AgentRuntimeInternal,
  context: MicrocompactRuntimeContext,
  baselineTokens: number,
  useMidConversationSystem: boolean,
  tokenCalibration: TokenEstimateCalibration | undefined,
): Promise<void> {
  const projectTokens = estimateEntryTokenCounts(
    context.turnRequestState.entries,
    useMidConversationSystem,
  ).reduce((total, count) => total + count, 0);
  // 一级刚写回时旧 usage 锚点已失效，沿用压缩前算出的比例；没有锚点时按纯本地估算。
  const tokens = calibrateLocalTokens(projectTokens, tokenCalibration);
  if (tokens <= baselineTokens) return;
  const truncation = await truncateOldestTurns(runtime, {
    entries: context.turnRequestState.entries,
    events: context.events,
    model: context.model,
    traceContext: context.turnTraceContext,
    tokenCalibration,
    trigger: CompactTrigger.Auto,
    phase: context.phase,
    compactReason: CompactReason.ContextLimit,
  });
  if (truncation.applied) {
    context.turnRequestState.entries = invalidateAssistantTokenUsage(truncation.entries);
  }
}
