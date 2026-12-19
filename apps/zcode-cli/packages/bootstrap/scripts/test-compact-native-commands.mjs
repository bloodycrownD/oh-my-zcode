#!/usr/bin/env node
/**
 * 上游 bootstrap 压缩测试移植（L2 原生 compact 命令组 + queue compact 项）：
 * 来源：.reference/ZCode/apps/zcode-cli/packages/bootstrap/tests/
 *   - v4-native-goal-compact.test.ts 的「v4 原生 compact」全部 10 例
 *   - v4-native-queue.test.ts 的 2 个 compact 用例（editQueueItem / sendQueuedNow）
 * 做法：vitest → node:test，保留断言语义；mock 改为普通函数桩。
 *
 * 运行：`node --import tsx --test scripts/test-compact-native-commands.mjs`
 * （在 apps/zcode-cli/packages/bootstrap 目录）
 */
import assert from "node:assert/strict";
import test from "node:test";

const { V4CommandExecutor } = await import(
  new URL("../src/zcode-protocol-v4/commands/executor.ts", import.meta.url).href
);

function makeApp(overrides = {}) {
  const runtimeOverrides = overrides.runtime ?? {};
  const appOverrides = { ...overrides };
  delete appOverrides.runtime;
  let foregroundPromotionLeaseId;
  return {
    sessionId: "s1",
    runtime: {
      getActiveTurnInfo: () => undefined,
      setExecutionState: async () => undefined,
      acquireForegroundPromotionLease: ({ leaseId }) => {
        if (foregroundPromotionLeaseId && foregroundPromotionLeaseId !== leaseId) {
          return { kind: "conflict", leaseId: foregroundPromotionLeaseId };
        }
        foregroundPromotionLeaseId = leaseId;
        return { kind: "acquired", leaseId };
      },
      getActiveForegroundExecutionId: () => undefined,
      releaseForegroundPromotionLease: (leaseId) => {
        if (foregroundPromotionLeaseId !== leaseId) return false;
        foregroundPromotionLeaseId = undefined;
        return true;
      },
      stopActiveForegroundExecution: () => ({ kind: "idle" }),
      ...runtimeOverrides,
    },
    sendInput: async () => ({
      completion: Promise.resolve({}),
      kind: "started_turn",
      turnId: "turn-1",
    }),
    submitPrompt: async () => ({}),
    steerTurn: async () => ({ kind: "queued" }),
    readTarget: async () => null,
    getMode: () => "auto",
    setTarget: async (input) => ({
      targetID: "g1",
      objective: input.objective,
      status: "active",
    }),
    updateTargetStatus: async () => ({ targetID: "g1", objective: "旧目标", status: "active" }),
    continueActiveTarget: async () => null,
    reserveQueueItem: async () => true,
    markQueueItemPromoting: async () => true,
    releaseQueueItemReservation: async () => true,
    removeQueueItem: async () => true,
    editQueueItem: async () => true,
    reorderQueueItem: async () => true,
    setQueueAutoDrain: async () => undefined,
    setFollowupMode: async () => undefined,
    ...appOverrides,
  };
}

function makeRecord(overrides = {}) {
  return {
    app: overrides.app ?? makeApp(),
    workspace: { workspacePath: "/w" },
    persistence: "immediate",
    ...overrides,
  };
}

function makeHost(record, overrides = {}) {
  const legacyMutations = [];
  return {
    getRecord: (id) => (id === "s1" ? record : undefined),
    afterLegacyStateMutation: async (_r, reason) => {
      legacyMutations.push(reason);
    },
    waitForProjectionEventCommit: async () => {},
    ...overrides,
    legacyMutations,
  };
}

function envelope(type, payload, commandId = "cmd-1") {
  return {
    type,
    payload,
    sessionId: "s1",
    commandId,
    baseRevision: 0,
  };
}

function queueItem(overrides = {}) {
  return {
    sourceCommandId: "source-command-q1",
    queueItemId: "q-1",
    clientId: "mobile-client",
    kind: "sendText",
    text: "排队原文",
    attachments: [{ ref: "/tmp/note.txt", fileName: "note.txt", mime: "text/plain", bytes: 9 }],
    delivery: { requested: "queue", admitted: "queue" },
    order: { admissionSeq: 7, queuePosition: 0 },
    steer: { state: "notRequested" },
    dispatch: { state: "queued" },
    admittedAt: 1234,
    ...overrides,
  };
}

async function settle() {
  // 后台 turn 是 void 起跑的微任务链，flush 两轮保证 finally 执行完。
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test("compact 正路径：后台 submitPrompt('/compact') + 上锁 + ready 边界释放", async () => {
  let finishCompact;
  const compactGate = new Promise((resolve) => {
    finishCompact = () => resolve({});
  });
  const submitCalls = [];
  const app = makeApp({
    submitPrompt: async (...args) => {
      submitCalls.push(args);
      return compactGate;
    },
  });
  const record = makeRecord({ app });
  const factCalls = [];
  const host = makeHost(record, {
    recordPersistentCommandFact: async (...args) => {
      factCalls.push(args);
    },
  });
  await new V4CommandExecutor(host).execute(envelope("compact", {}));
  // 提交即返：execute 已回，compact 仍挂起 → Stop 可用的锁必须在。
  assert.ok(record.activeAbortController);
  assert.equal(submitCalls.length, 1);
  assert.equal(submitCalls[0][0], "/compact");
  assert.equal(submitCalls[0][1].inputId, "cmd-1");
  finishCompact();
  await settle();
  // ready 边界：compact 结束先释放锁再 legacy 广播。
  assert.equal(record.activeAbortController, undefined);
  assert.equal(factCalls.length, 1);
  assert.equal(factCalls[0][0], "s1");
  assert.equal(factCalls[0][1], "timeline");
  assert.equal(factCalls[0][2].commandId, "cmd-1");
  assert.equal(factCalls[0][2].status, "accepted");
  assert.deepEqual(factCalls[0][3], { lifecycleStatus: "success" });
  assert.deepEqual(host.legacyMutations, ["session_compacted"]);
});

test("释放 active lock 后，state mutation 收尾完成前仍持有 residency lease", async () => {
  let finishCompact;
  let finishMutation;
  let mutationStarted;
  const compactGate = new Promise((resolve) => {
    finishCompact = () => resolve({});
  });
  const mutationGate = new Promise((resolve) => {
    finishMutation = resolve;
  });
  const mutationStartedGate = new Promise((resolve) => {
    mutationStarted = resolve;
  });
  const app = makeApp({
    submitPrompt: async () => compactGate,
  });
  const record = makeRecord({ app });
  const host = makeHost(record, {
    afterLegacyStateMutation: async () => {
      mutationStarted();
      await mutationGate;
    },
  });
  await new V4CommandExecutor(host).execute(envelope("compact", {}));
  assert.equal(record.residencyFinalizationCount, 1);
  finishCompact();
  await mutationStartedGate;
  assert.equal(record.activeAbortController, undefined);
  assert.equal(record.residencyFinalizationCount, 1);
  finishMutation();
  await settle();
  assert.equal(record.residencyFinalizationCount, 0);
});

test("compact 进行中：显式拒绝（不再次提交）", async () => {
  const submitCalls = [];
  const app = makeApp({
    runtime: {
      getActiveTurnInfo: () => ({ kind: "compact", queueLength: 0, steerable: false }),
    },
    submitPrompt: async (...args) => {
      submitCalls.push(args);
      return {};
    },
  });
  const controller = new AbortController();
  const record = makeRecord({ app, activeAbortController: controller });
  const host = makeHost(record);
  await assert.rejects(
    new V4CommandExecutor(host).execute(envelope("compact", {})),
    (error) => error.reasonCode === "compactOperationLock",
  );
  assert.equal(submitCalls.length, 0);
  // 显式拒绝不得触碰进行中 compact 的锁。
  assert.equal(record.activeAbortController, controller);
});

test("其他 active turn：/compact 以 typed maintenance intent 入队，不立即提交", async () => {
  const steerCalls = [];
  const submitCalls = [];
  const app = makeApp({
    runtime: {
      getActiveTurnInfo: () => ({ kind: "primaryTurn", queueLength: 0, steerable: true }),
    },
    steerTurn: async (...args) => {
      steerCalls.push(args);
      return { kind: "queued" };
    },
    submitPrompt: async (...args) => {
      submitCalls.push(args);
      return {};
    },
  });
  const record = makeRecord({ app, activeAbortController: new AbortController() });
  await new V4CommandExecutor(makeHost(record)).execute(envelope("compact", {}));
  assert.equal(steerCalls.length, 1);
  assert.equal(steerCalls[0][0], "/compact");
  assert.equal(steerCalls[0][1].commandKind, "compact");
  assert.equal(steerCalls[0][1].delivery, "queue");
  assert.equal(steerCalls[0][1].inputId, "cmd-1");
  assert.equal(steerCalls[0][1].intent.kind, "compact");
  assert.equal(steerCalls[0][1].intent.text, "/compact");
  assert.equal(steerCalls[0][1].intent.requestedDelivery, "queue");
  assert.equal(submitCalls.length, 0);
});

test("goal verifier busy routing：即使没有 steerable active turn，也进入 deferred FIFO", async () => {
  const enqueueCalls = [];
  const submitCalls = [];
  const app = makeApp({
    enqueueDeferredInput: async (...args) => {
      enqueueCalls.push(args);
      return { kind: "queued" };
    },
    submitPrompt: async (...args) => {
      submitCalls.push(args);
      return {};
    },
  });
  const record = makeRecord({ app });
  await new V4CommandExecutor(makeHost(record, { getInputRoutingMode: () => "enqueue" })).execute(
    envelope("compact", {}),
  );
  assert.equal(enqueueCalls.length, 1);
  assert.equal(enqueueCalls[0][0], "/compact");
  assert.equal(enqueueCalls[0][1].commandKind, "compact");
  assert.equal(enqueueCalls[0][1].delivery, "queue");
  assert.equal(submitCalls.length, 0);
});

test("已有 queued compact：compactOperationLock 拒绝，避免 FIFO 内重复维护意图", async () => {
  const steerCalls = [];
  const submitCalls = [];
  const app = makeApp({
    steerTurn: async (...args) => {
      steerCalls.push(args);
      return { kind: "queued" };
    },
    submitPrompt: async (...args) => {
      submitCalls.push(args);
      return {};
    },
  });
  const record = makeRecord({ app });
  await assert.rejects(
    new V4CommandExecutor(makeHost(record, { hasQueueItemKind: () => true })).execute(
      envelope("compact", {}),
    ),
    (error) => error.reasonCode === "compactOperationLock",
  );
  assert.equal(steerCalls.length, 0);
  assert.equal(submitCalls.length, 0);
});

test("后台 compact 登记 runtime active turn 前重复提交：同步 operation lock 仍拒绝", async () => {
  let finishCompact;
  const compactGate = new Promise((resolve) => {
    finishCompact = () => resolve({});
  });
  const app = makeApp({ submitPrompt: async () => compactGate });
  const record = makeRecord({ app });
  const host = makeHost(record);
  await new V4CommandExecutor(host).execute(envelope("compact", {}));
  await assert.rejects(
    new V4CommandExecutor(host).execute(envelope("compact", {}, "cmd-2")),
    (error) => error.reasonCode === "compactOperationLock",
  );
  finishCompact();
  await settle();
});

test("compact 失败：finally 仍释放锁，reason=session_compact_failed", async () => {
  const app = makeApp({
    submitPrompt: async () => {
      throw new Error("boom");
    },
  });
  const record = makeRecord({ app });
  const host = makeHost(record);
  await new V4CommandExecutor(host).execute(envelope("compact", {}));
  await settle();
  assert.equal(record.activeAbortController, undefined);
  assert.deepEqual(host.legacyMutations, ["session_compact_failed"]);
});

test("queued compact 失败且后方仍有输入：关闭 autoDrain，保持 FIFO failure barrier", async () => {
  const drainCalls = [];
  const app = makeApp({
    submitPrompt: async () => {
      throw new Error("boom");
    },
    setQueueAutoDrain: async (value) => {
      drainCalls.push(value);
    },
  });
  const record = makeRecord({ app });
  const host = makeHost(record, { getQueueLength: () => 1 });
  await new V4CommandExecutor(host).execute(envelope("compact", {}));
  await settle();
  assert.deepEqual(drainCalls, [false]);
  assert.deepEqual(host.legacyMutations, ["session_compact_failed"]);
});

test("editQueueItem：typed compact 不可编辑，避免 kind 与可见文本分裂", async () => {
  const editCalls = [];
  const app = makeApp({
    editQueueItem: async (...args) => {
      editCalls.push(args);
      return true;
    },
  });
  const record = makeRecord({ app });
  const host = makeHost(record, {
    getQueueItem: () => queueItem({ kind: "compact", text: "/compact", attachments: [] }),
  });
  await assert.rejects(
    new V4CommandExecutor(host).execute(
      envelope("editQueueItem", { queueItemId: "q-1", newText: "伪装文本" }),
    ),
    (error) => error.reasonCode === "guard.queueItemNotEditable",
  );
  assert.equal(editCalls.length, 0);
});

test("compact queue item：sendQueuedNow 走手动 compact path，不作为普通 prompt 重发", async () => {
  let finishCompact;
  const compactGate = new Promise((resolve) => {
    finishCompact = () => resolve({});
  });
  const submitCalls = [];
  const sendCalls = [];
  const removeCalls = [];
  const app = makeApp({
    submitPrompt: async (...args) => {
      submitCalls.push(args);
      return compactGate;
    },
    sendInput: async (...args) => {
      sendCalls.push(args);
      return {};
    },
    removeQueueItem: async (...args) => {
      removeCalls.push(args);
      return true;
    },
  });
  const record = makeRecord({ app });
  const host = makeHost(record, {
    getQueueItem: () =>
      queueItem({
        queueItemId: "q-compact",
        sourceCommandId: "source-compact",
        kind: "compact",
        text: "/compact",
        attachments: [],
      }),
    recordPersistentCommandFact: async () => undefined,
  });
  await new V4CommandExecutor(host).execute(
    envelope("sendQueuedNow", { queueItemId: "q-compact" }, "cmd-q1"),
  );
  assert.equal(submitCalls.length, 1);
  assert.equal(submitCalls[0][0], "/compact");
  assert.equal(submitCalls[0][1].inputId, "source-compact");
  assert.equal(sendCalls.length, 0);
  assert.equal(removeCalls.length, 1);
  assert.equal(removeCalls[0][0], "q-compact");
  assert.equal(removeCalls[0][1].reason, "promoted");
  assert.equal(removeCalls[0][1].reservationId, "cmd-q1");
  assert.ok(host.legacyMutations.includes("queue_compact_promoted"));
  finishCompact();
  await settle();
});
