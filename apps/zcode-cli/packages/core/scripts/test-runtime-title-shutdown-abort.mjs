#!/usr/bin/env node
/**
 * 会话运行时关闭后，标题生成等模型请求必须随 runtime 一起中止。
 *
 * ============================================================================
 * 这一步锁死的失效形态
 * ============================================================================
 *
 * `beginShutdown()` 原先只把 `shuttingDown` 置 true，没有可中止的信号；标题 sidecar 只挂了
 * 超时信号。于是会话关闭后，已经发出的标题生成请求仍会继续跑完并占用模型。修复给 runtime 加
 * `shutdownSignal`（关闭时 abort），并让标题 sidecar 用 `AbortSignal.any` 合并关闭信号与超时
 * 信号，同时在关闭后拒绝再发起新的标题生成。
 *
 * 断言口径：
 *   1) `shouldAttemptSessionTitleGeneration` 在 `shuttingDown === true` 时返回 false；
 *   2) `beginShutdown` 后 `shutdownSignal` 已 abort，重复调用不抛；
 *   3) `generateTitleCandidate` 先 abort 再调用 → 不调用模型直接 reject；
 *      调用中 abort → 实际传给 `generateText` 的 `abortSignal` 已 abort。
 *
 * 运行：`pnpm --dir packages/core run test:runtime-title-shutdown`
 */

import assert from "node:assert/strict";
import test from "node:test";

const { AgentRuntime } = await import("../src/runtime/agent-runtime.ts");
const { shouldAttemptSessionTitleGeneration } =
  await import("../src/runtime/methods/session-title.ts");
const { generateTitleCandidate } =
  await import("../src/runtime/methods/title-generation-sidecar.ts");

const TRACE_CONTEXT = { traceId: "trace-title-shutdown", spanId: "span-parent" };
const MODEL_SELECTION = { providerId: "provider-fixture", modelId: "model-fixture" };
const MODEL_OPTION_SPECS = {
  reasoningLevel: { values: ["off"] },
  maxOutputTokens: { max: 4096 },
};
const TITLE_INPUT = "排查会话运行时关闭后标题生成请求仍在继续的问题";

/** 记录每次 generateText 调用的假模型；bind 返回同一套夹具上的新实例。 */
function createFakeModel(generateTextImpl) {
  const calls = [];
  const build = (options) => ({
    providerId: MODEL_SELECTION.providerId,
    modelId: MODEL_SELECTION.modelId,
    displayName: "Fake Title Model",
    properties: {},
    optionSpecs: MODEL_OPTION_SPECS,
    options,
    bind(boundOptions) {
      return build(boundOptions);
    },
    async generateText(request) {
      calls.push({ options, request });
      return generateTextImpl(request, calls.length);
    },
    async *streamText() {},
  });
  return { model: build({}), calls };
}

/** 只实现标题 sidecar 真正触碰到的 runtime 表面。 */
function createTitleRuntime({ shutdownSignal, model }) {
  return {
    shutdownSignal,
    sessionId: "ses-title-shutdown",
    config: {
      taskType: "interactive",
      titleGeneration: {
        enabled: true,
        modelSelection: MODEL_SELECTION,
        timeoutMs: 60_000,
      },
    },
    logger: { info() {}, debug() {}, warn() {}, error() {} },
    modelFactory() {
      return model;
    },
    getSessionModelSelection() {
      return MODEL_SELECTION;
    },
    createEvent(type, payload, traceContext) {
      return {
        type,
        payload,
        traceContext,
        id: "event-1",
        sessionId: "ses-title-shutdown",
        timestamp: new Date(0),
        sequenceNumber: 1,
      };
    },
    async appendEvent() {},
    createModelStatusSink() {
      return undefined;
    },
  };
}

test("关闭后不再尝试生成会话标题", () => {
  assert.equal(shouldAttemptSessionTitleGeneration({ shuttingDown: true }, TITLE_INPUT, {}), false);
  // 对照：同一份配置在关闭前可进入，确保 false 来自 shuttingDown 判断。
  assert.equal(
    shouldAttemptSessionTitleGeneration(
      {
        shuttingDown: false,
        sessionTitleGenerationAttempted: false,
        config: { taskType: "interactive", titleGeneration: { enabled: true } },
        sessionStore: {},
        turnNumber: 0,
      },
      TITLE_INPUT,
      {},
    ),
    true,
  );
});

test("beginShutdown 中止 shutdownSignal 且重复调用不抛", () => {
  const shutdownController = new AbortController();
  const fakeRuntime = { shuttingDown: false, shutdownController };

  AgentRuntime.prototype.beginShutdown.call(fakeRuntime);

  assert.equal(fakeRuntime.shuttingDown, true);
  assert.equal(shutdownController.signal.aborted, true);
  assert.ok(shutdownController.signal.reason instanceof Error);
  assert.match(shutdownController.signal.reason.message, /Session runtime closed/);

  const getter = Object.getOwnPropertyDescriptor(AgentRuntime.prototype, "shutdownSignal")?.get;
  assert.equal(typeof getter, "function");
  assert.equal(getter.call(fakeRuntime), shutdownController.signal);

  assert.doesNotThrow(() => AgentRuntime.prototype.beginShutdown.call(fakeRuntime));
});

test("关闭后调用 generateTitleCandidate 直接拒绝且不发起模型请求", async () => {
  const shutdownController = new AbortController();
  shutdownController.abort(new Error("Session runtime closed"));
  const { model, calls } = createFakeModel(async () => {
    throw new Error("关闭后不得调用 generateText");
  });
  const runtime = createTitleRuntime({
    shutdownSignal: shutdownController.signal,
    model,
  });

  await assert.rejects(
    generateTitleCandidate.call(runtime, TITLE_INPUT, {
      querySource: "session_title",
      traceContext: TRACE_CONTEXT,
    }),
    (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Session runtime closed/);
      return true;
    },
  );
  assert.equal(calls.length, 0, "已关闭的 runtime 不得再调用 generateText");
});

test("标题请求进行中关闭 runtime 会把 abortSignal 传给实际模型请求", async () => {
  const shutdownController = new AbortController();
  let notifyStarted;
  const started = new Promise((resolve) => {
    notifyStarted = resolve;
  });
  const { model, calls } = createFakeModel((request) => {
    notifyStarted();
    return new Promise((_resolve, reject) => {
      request.abortSignal.addEventListener(
        "abort",
        () => reject(request.abortSignal.reason ?? new Error("aborted")),
        { once: true },
      );
    });
  });
  const runtime = createTitleRuntime({
    shutdownSignal: shutdownController.signal,
    model,
  });

  const generation = generateTitleCandidate.call(runtime, TITLE_INPUT, {
    querySource: "session_title",
    traceContext: TRACE_CONTEXT,
  });
  await started;
  assert.equal(calls.length, 1);
  const request = calls[0].request;
  assert.equal(request.abortSignal.aborted, false);

  shutdownController.abort(new Error("Session runtime closed"));

  assert.equal(request.abortSignal.aborted, true, "关闭信号必须传导到模型请求");
  await assert.rejects(generation, /Session runtime closed/);
});
