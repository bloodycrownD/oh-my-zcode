import {
  CompactPhase,
  CompactReason,
  CompactTimelineStatus,
  CoreErrorType,
  CompactTrigger,
  SessionEventType,
  createMessageId,
  createPartId,
  createModelUsageSummaryFromEvents,
  runWithContextAsync,
  traceContextToLogContext,
} from "../deps.js";
import type { Model, SessionEvent, TraceContext, TurnId } from "../deps.js";
import {
  throwIfTurnAborted,
  createTurnFailureError,
  isTurnCancellationError,
  appendTurnOutcomeEvent,
} from "../helpers/index.js";
import type { CompactTimelineContext, TurnResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import { recordTurnUsageFact } from "./usage-observability.js";
import { resolveContextCompression } from "../../compact/context-compression-policy.js";
import { dropOldestTurnsForRequest } from "../../compact/drop-oldest-turns.js";
import { persistCompactTimelineEvent } from "./compact-timeline-event.js";
import { runProgrammaticCompaction } from "./programmatic-compaction.js";
import type { ProgrammaticCompactionResult } from "./programmatic-compaction.js";
import { createRuntimeModel } from "./runtime-model.js";
import type { ReactiveCompactLoopContext } from "./turn-loop-state.js";

/** 提示过长恢复的最多尝试次数：第一次强制第一级，第二次把保护区之外的回合全部截掉。 */
export const MAX_REACTIVE_PROGRAMMATIC_ATTEMPTS = 2;

/** 第 attempt 次恢复（从 1 起）该做什么；超过上限返回 null 表示放弃。 */
export function resolveReactiveProgrammaticAttempt(
  attempt: number,
): { dropAllRemovableTurns: boolean } | null {
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > MAX_REACTIVE_PROGRAMMATIC_ATTEMPTS) {
    return null;
  }
  return { dropAllRemovableTurns: attempt >= 2 };
}

/**
 * 手动 /compact：作为手动触发源强制执行第一级，并在时间线上留一条分隔行。
 * 第二级仍按初始阈值在之后的请求里判断，所以这里不截掉回合。
 */
export async function executeManualCompact(
  this: AgentRuntimeInternal,
  input: string,
  _customInstructions: string | undefined,
  turnId: TurnId,
  turnTraceContext: TraceContext,
  abortSignal?: AbortSignal,
  inputId?: string,
  model?: Model,
): Promise<TurnResult> {
  const events: SessionEvent[] = [];
  const startedAt = Date.now();
  const activeTurn = this.beginActiveTurn(turnId, turnTraceContext, "compact", false);
  return runWithContextAsync(turnTraceContext, async () => {
    this.logger?.info("Compact started", {
      ...traceContextToLogContext(turnTraceContext),
      event: "compact.started",
      inputLength: input.length,
      module: "core.runtime",
      status: "started",
    });

    await this.ensureSessionPersisted(input, turnTraceContext);

    const turnStartedEvent = this.createEvent(
      SessionEventType.TurnStarted,
      {
        turnNumber: this.turnNumber,
        input,
        inputId,
        // 手动 /compact 是维护命令，不是用户真实 query。
        // 事件仍保留 raw input 便于恢复/排查，但 v4 投影不能把它渲染成 user bubble。
        inputVisibility: "model-only",
      },
      turnTraceContext,
    );
    await this.appendEvent(turnStartedEvent, turnTraceContext);
    events.push(turnStartedEvent);

    try {
      throwIfTurnAborted(abortSignal);
      const compactModel =
        model ??
        createRuntimeModel(this, {
          selection: this.getSessionModelSelection(),
        });
      const compactResult = await runProgrammaticCompaction(this, {
        events,
        forcedTrigger: "manual",
        model: compactModel,
        traceContext: turnTraceContext,
      });
      throwIfTurnAborted(abortSignal);
      compactResult.postTokenCount = projectNextRequestTokens(
        this,
        compactResult.entries,
        compactModel,
      );
      await persistProgrammaticCompactTimeline(this, compactResult, {
        sourceCommandId: inputId,
        traceContext: turnTraceContext,
        events,
      });

      const turnUsage = createModelUsageSummaryFromEvents(events);
      const completeEvent = this.createEvent(
        SessionEventType.TurnComplete,
        {
          response: compactResult.displayText,
          tokenCount: compactResult.postTokenCount,
          usage: turnUsage,
          toolCallCount: 0,
          historyRoundCount: 1,
          duration: Date.now() - startedAt,
          resultType: "success",
          cacheStats: this.messageHistory.getCacheStats(),
          inputId,
        },
        turnTraceContext,
      );
      await this.appendEvent(completeEvent, turnTraceContext);
      events.push(completeEvent);
      await recordTurnUsageFact(this, {
        completedAt: Date.now(),
        events,
        startedAt,
        status: "completed",
        traceContext: turnTraceContext,
        turnId,
      });

      this.turnNumber++;
      const projection = await this.rebuildProjection();
      this.logger?.info("Compact completed", {
        ...traceContextToLogContext(turnTraceContext),
        durationMs: Date.now() - startedAt,
        event: "compact.completed",
        module: "core.runtime",
        status: "completed",
      });

      return {
        response: compactResult.displayText,
        turnId,
        traceId: turnTraceContext.traceId,
        usage: turnUsage,
        events,
        projection,
      };
    } catch (error) {
      const coreError = createTurnFailureError(error, abortSignal, "Compact failed");
      const preserveQueueAutoDrainOnCancel =
        coreError.type === CoreErrorType.TurnCancelled &&
        this.activeForegroundExecution?.preserveQueueAutoDrainOnCancel === true;
      if (coreError.type === CoreErrorType.TurnCancelled && !preserveQueueAutoDrainOnCancel) {
        // Stop compact 与普通 Stop 语义一致：队列重新暂停，外层 FIFO 恢复窗口同时关闭。
        this.queueAutoDrain = false;
        this.queueExternalDrainActive = false;
      }
      await appendTurnOutcomeEvent(this, {
        coreError,
        events,
        durationMs: Date.now() - startedAt,
        turnPhase: "compact",
        inputId,
        traceContext: turnTraceContext,
        fallbackMessage: "Compact failed",
        logEvent: "compact.failed",
        logLabel: "Compact",
        preserveQueueAutoDrainOnCancel,
      });
      await recordTurnUsageFact(this, {
        completedAt: Date.now(),
        error: coreError,
        events,
        startedAt,
        status: coreError.type === CoreErrorType.TurnCancelled ? "cancelled" : "error",
        traceContext: turnTraceContext,
        turnId,
      });

      throw coreError;
    }
  }).finally(() => {
    this.finishActiveTurn(activeTurn);
  });
}

/**
 * 手动压缩完成后，用量面板显示的是「下一次请求实际会有的体量」：
 * 第二级会按初始阈值截掉最早的回合，所以这里给出截掉之后的估算，而不是整段历史的估算。
 */
function projectNextRequestTokens(
  runtime: AgentRuntimeInternal,
  entries: readonly RuntimeMessageEntry[],
  model: Model,
): number {
  const compression = resolveContextCompression(
    runtime.config.contextCompression,
    model.properties.contextWindow,
  );
  return dropOldestTurnsForRequest({
    entries,
    baselineTokens: compression.baselineTokens,
    protectedMessages: compression.policy.protectedMessages,
    useMidConversationSystem:
      runtime.config.midConversationSystem?.mode === "force" ||
      model.properties.supportsMidConversationSystem,
  }).postTokenCount;
}

/** 手动压缩在会话时间线上留一条「上下文已压缩」分隔行（沿用上游的压缩时间线事件）。 */
async function persistProgrammaticCompactTimeline(
  runtime: AgentRuntimeInternal,
  result: ProgrammaticCompactionResult,
  options: { sourceCommandId?: string; traceContext: TraceContext; events: SessionEvent[] },
): Promise<void> {
  const timeline: CompactTimelineContext = {
    operationId: `cmp_${crypto.randomUUID()}`,
    messageId: createMessageId(),
    partId: createPartId(),
    trigger: CompactTrigger.Manual,
    phase: CompactPhase.StandaloneTurn,
    compactReason: CompactReason.UserRequested,
    ...(options.sourceCommandId ? { sourceCommandId: options.sourceCommandId } : {}),
    startedAt: result.startedAt,
    preCompactTokenCount: result.preTokenCount,
  };
  const status = result.applied ? CompactTimelineStatus.Completed : CompactTimelineStatus.Skipped;
  await persistCompactTimelineEvent(
    runtime,
    SessionEventType.CompactCompleted,
    runtime.buildCompactTimelinePayload(timeline, {
      endedAt: Date.now(),
      postCompactTokenCount: result.postTokenCount,
      replace: true,
      status,
      truePostCompactTokenCount: result.postTokenCount,
    }),
    options.traceContext,
    options.events,
  );
}

/**
 * 服务商报「提示过长」后的恢复：走同一套程序化压缩后重试，不调模型写摘要。
 * 第一次强制第一级；第二次再把保护区之外的回合在请求侧全部截掉。
 */
export async function reactiveCompactAfterContextExceeded(
  this: AgentRuntimeInternal,
  originalError: unknown,
  turnTraceContext: TraceContext,
  events: SessionEvent[],
  abortSignal: AbortSignal | undefined,
  context: ReactiveCompactLoopContext,
  attempt: number,
): Promise<"compacted" | "skipped" | "failed"> {
  throwIfTurnAborted(abortSignal);
  const plan = resolveReactiveProgrammaticAttempt(attempt);
  if (this.config.compact?.enabled === false || plan === null) {
    return "failed";
  }

  const errorMessage =
    originalError instanceof Error ? originalError.message : String(originalError);
  try {
    const result = await runProgrammaticCompaction(this, {
      events,
      forcedTrigger: "reactive",
      model: context.model,
      traceContext: turnTraceContext,
      dropAllRemovable: plan.dropAllRemovableTurns,
      skipAgentSummary: plan.dropAllRemovableTurns,
    });
    context.turnRequestState.entries = result.entries;
    context.turnRequestState.dropAllRemovableTurns = plan.dropAllRemovableTurns;
    this.logger?.warn("Reactive programmatic compaction applied after model context overflow", {
      ...traceContextToLogContext(turnTraceContext),
      applied: result.applied,
      dropAllRemovableTurns: plan.dropAllRemovableTurns,
      errorMessage,
      event: "compact.reactive.applied",
      modelStepIndex: context.modelStepIndex,
      module: "core.runtime",
      attempt,
    });
    return "compacted";
  } catch (error) {
    if (isTurnCancellationError(error, abortSignal)) {
      throw error;
    }
    this.logger?.warn("Reactive programmatic compaction failed after model context overflow", {
      ...traceContextToLogContext(turnTraceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "compact.reactive.failed",
      modelStepIndex: context.modelStepIndex,
      module: "core.runtime",
    });
    return "failed";
  }
}
