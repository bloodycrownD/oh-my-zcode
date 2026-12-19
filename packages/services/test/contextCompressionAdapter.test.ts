// 阶段二对齐：services 兼容投影恢复上游压缩事件后的回归。
//
// 上游用例在 vitest 下（zcodeAgentService.test.ts / 适配器投影测试）；本仓库测试基线是
// node:test，这里直接经真实 task 门面驱动协议事件帧，锁 compact timeline / 失败回执 /
// turn_steer 命令面 / compactSession 委托，可用 `tsx --test` 直接运行。
import assert from "node:assert/strict";
import test from "node:test";
import { createZCodeTaskServiceAdapter } from "../src/zcode-agent/zcodeTaskServiceAdapter.js";
import type { TaskIndexRepo } from "../src/session/taskIndexRepo.js";

const meta = {
  taskId: "t-compact-1",
  traceId: "trace-t-compact-1",
  title: "compact projection",
  workspacePath: "/example/t-compact-1",
  createdAt: 1,
  updatedAt: 2,
};

function createHarness() {
  const serviceEventListeners: Array<(event: unknown) => void> = [];
  const compactCalls: Array<Record<string, unknown>> = [];
  const disposable = () => ({ dispose() {} });
  type Options = Parameters<typeof createZCodeTaskServiceAdapter>[0];
  const service = createZCodeTaskServiceAdapter({
    zcodeAgentService: {
      onDynamicSessionEvent() {
        return (listener: (event: unknown) => void) => {
          serviceEventListeners.push(listener);
          return { dispose() {} };
        };
      },
      async compactSession(params: Record<string, unknown>) {
        compactCalls.push(params);
        return {
          response: "",
          snapshot: {},
          compact: { state: "accepted", inputId: params.inputId },
        };
      },
      disposeAll() {},
    } as unknown as Options["zcodeAgentService"],
    taskIndexRepo: {
      async getTaskMeta() {
        return meta;
      },
      async applyAgentPatch(params: { patch: { status?: string } }) {
        return params;
      },
      async syncTaskMeta(params: { meta: typeof meta }) {
        return params.meta;
      },
      close() {},
    } as unknown as TaskIndexRepo,
    taskIndexSyncer: {
      onSessionTerminalEvent: disposable,
      onSessionReadyEvent: disposable,
      getWorkspaceEmitter: () => ({ fire() {} }),
      ensureSessionSubscription() {},
      emitWorkspaceTaskListChanged() {},
      disposeAll() {},
    } as unknown as Options["taskIndexSyncer"],
  });

  const streamEvents: Array<Record<string, unknown>> = [];
  const target = { taskId: meta.taskId, workspacePath: meta.workspacePath };
  const subscription = service.onDynamicTaskEvent(target)((event) => {
    streamEvents.push(event as unknown as Record<string, unknown>);
  });

  let seq = 0;
  const frame = (type: string, payload: Record<string, unknown>, turnId = "turn-1") => ({
    type: "session.event",
    event: {
      eventId: `evt-${++seq}`,
      seq,
      sessionId: meta.taskId,
      traceId: meta.traceId,
      turnId,
      timestamp: 1_700_000_000_000 + seq,
      type,
      payload,
    },
  });

  return {
    service,
    compactCalls,
    subscription,
    streamEvents,
    frame,
    emit: (event: unknown) => {
      for (const listener of serviceEventListeners) listener(event);
    },
  };
}

test("compact lifecycle 事件投影为 context_compaction timeline chunk（正文为空）", () => {
  const harness = createHarness();
  try {
    harness.emit(
      harness.frame("compaction.updated", {
        operationId: "cmp-1",
        status: "completed",
        trigger: "auto",
        inputId: "input-1",
        messageId: "msg-timeline",
        phase: "pre_request",
        preCompactTokenCount: 120_000,
        postCompactTokenCount: 24_000,
        truePostCompactTokenCount: 25_000,
        reason: "tokens",
      }),
    );

    const timelineEvent = harness.streamEvents.find(
      (event) => event.type === "agent_message_chunk",
    );
    assert.ok(timelineEvent);
    assert.equal(timelineEvent.content, "");
    assert.equal(timelineEvent.inputId, "input-1");
    assert.equal(timelineEvent.messageId, "msg-timeline");
    assert.deepEqual(timelineEvent.zcodeTimeline, {
      version: 1,
      kind: "synthetic",
      type: "context_compaction",
      operationId: "cmp-1",
      status: "completed",
      trigger: "auto",
      display: "separator",
      inputId: "input-1",
      reason: "tokens",
      preCompactTokenCount: 120_000,
      postCompactTokenCount: 24_000,
      truePostCompactTokenCount: 25_000,
    });
  } finally {
    harness.subscription.dispose();
    harness.service.disposeAll();
  }
});

test("turn.failed(turnPhase=compact) 投影为失败/中断 compaction timeline，而非 task_error", () => {
  const harness = createHarness();
  try {
    harness.emit(
      harness.frame("turn.failed", {
        inputId: "input-compact",
        turnPhase: "compact",
        error: { message: "Compaction cancelled by user" },
      }),
    );
    assert.equal(
      harness.streamEvents.some((event) => event.type === "task_error"),
      false,
    );
    const timelineEvent = harness.streamEvents.find(
      (event) => event.type === "agent_message_chunk",
    );
    assert.ok(timelineEvent);
    const timeline = timelineEvent.zcodeTimeline as Record<string, unknown>;
    assert.equal(timeline.type, "context_compaction");
    assert.equal(timeline.status, "interrupted");
    assert.equal(timeline.trigger, "manual");
    assert.equal(timeline.inputId, "input-compact");
  } finally {
    harness.subscription.dispose();
    harness.service.disposeAll();
  }
});

test("turn.steerQueued 接受 commandKind=compact", () => {
  const harness = createHarness();
  try {
    harness.emit(
      harness.frame("turn.steerQueued", {
        pendingInputId: "pending-1",
        input: "/compact",
        commandKind: "compact",
        targetTurnId: "turn-1",
      }),
    );
    const steerEvent = harness.streamEvents.find((event) => event.type === "turn_steer_queued");
    assert.ok(steerEvent);
    assert.equal(steerEvent.commandKind, "compact");
  } finally {
    harness.subscription.dispose();
    harness.service.disposeAll();
  }
});

test("facade.compactSession 委托 agentService.compactSession 并原样返回 accepted 结果", async () => {
  const harness = createHarness();
  try {
    const result = await harness.service.compactSession({
      taskId: meta.taskId,
      workspacePath: meta.workspacePath,
      inputId: "input-compact-1",
      instructions: "keep decisions",
    });
    assert.equal(harness.compactCalls.length, 1);
    assert.equal(harness.compactCalls[0]?.sessionId, meta.taskId);
    assert.equal(harness.compactCalls[0]?.inputId, "input-compact-1");
    assert.equal(harness.compactCalls[0]?.instructions, "keep decisions");
    assert.deepEqual(result.compact, { state: "accepted", inputId: "input-compact-1" });
  } finally {
    harness.subscription.dispose();
    harness.service.disposeAll();
  }
});
