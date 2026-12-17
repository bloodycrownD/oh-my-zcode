#!/usr/bin/env node
/**
 * magic-context 子会话（Agent 子代理 / workflow actor）压缩链路回归。
 *
 * 钉死三件事：
 *   1. usage 事件按 `event.sessionId` 记账：主会话、`subagent`、`workflow_child` 各自
 *      有独立的窗口/占比/落库字段，sidecar 调用（标题生成等）被忽略；
 *   2. transform 端口把本次 transform 的 `sessionId` 传给 `onTurnStart` /
 *      `onPassSucceeded`，子会话的 historian 调度与用量落库不再写回主会话；
 *   3. 真实 `createMagicContextTurnTransform` + recorder + 事件 sink 的串行链路里，
 *      子会话 transform 绑定自己的模型窗口，子会话 usage 落 `session_meta` 且不触发
 *      主会话的 UI usage 推送。
 *
 * 隔离：所有 db 写入都指向 `mkdtemp` 出来的临时目录，绝不触碰真实 `~/.omz`。
 * 依赖已构建的 dist：`@zcode/shared`、`@zcode/magic-context`、`@zcode/core`、
 * `@zcode/bootstrap`。
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const TEST_HOME = mkdtempSync(join(tmpdir(), "zcode-mc-child-sessions-"));
process.env.MAGIC_CONTEXT_DB_DIR = TEST_HOME;
process.env.MAGIC_CONTEXT_LOG_PATH = join(TEST_HOME, "magic-context.log");
process.on("exit", () => {
  try {
    rmSync(TEST_HOME, { recursive: true, force: true });
  } catch {
    /* Windows sqlite 句柄未释放时 EPERM：残留目录在 tmpdir 下，交给 OS 回收 */
  }
});

const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const TS_SOURCE_PACKAGES = new Set(["@zcode/shared", "@zcode/model-option-map", "@zcode/provider"]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    const segments = specifier.split("/");
    const packageName = TS_SOURCE_PACKAGES.has(specifier)
      ? specifier
      : TS_SOURCE_PACKAGES.has(segments.slice(0, 2).join("/"))
        ? segments.slice(0, 2).join("/")
        : null;
    if (packageName !== null) {
      const distRoot = `${REPO_ROOT}packages/${packageName.slice("@zcode/".length)}/dist/`;
      const subpath = specifier === packageName ? "index" : specifier.slice(packageName.length + 1);
      for (const candidate of [`${distRoot}${subpath}.js`, `${distRoot}${subpath}/index.js`]) {
        if (existsSync(candidate)) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
      throw new Error(`no compiled dist for "${specifier}" — build ${packageName} first`);
    }
    return nextResolve(specifier, context);
  },
});

const { DEFAULT_MAGIC_CONTEXT_CONFIG, getMagicContextDatabasePath, openDatabase } =
  await import("@zcode/magic-context");
const {
  createMagicContextUsageRecorder,
  createZCodeMagicContextTurnTransformPort,
  createMagicContextTurnTransform,
} = await import(new URL("../dist/app/magic-context-turn-transform.js", import.meta.url).href);
const { composeMagicContextUsageSink } = await import(
  new URL("../dist/app/magic-context-usage-sink.js", import.meta.url).href
);
const { createMagicContextHistorianHost } = await import(
  new URL("../dist/app/magic-context-historian.js", import.meta.url).href
);

const NOOP_LOGGER = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  child() {
    return this;
  },
};

/** 真实形态的 request entries。 */
function entriesOf(count, label) {
  const entries = [{ kind: "message", message: { role: "system", content: `you are ${label}` } }];
  for (let index = 1; index < count; index += 1) {
    const role = index % 2 === 1 ? "user" : "assistant";
    entries.push({
      kind: "message",
      message: { role, content: `${label} ${role} ${index}` },
      ...(role === "user" ? { metadata: { source: "real_user" } } : {}),
    });
  }
  return entries;
}

function emptySessionStore() {
  return {
    async messages() {
      return [];
    },
  };
}

function modelCompleteEvent(sessionId, querySource, inputTokens) {
  return {
    id: `evt-${sessionId}-${querySource}`,
    sessionId,
    type: "model_complete",
    timestamp: new Date(1),
    traceId: "trace-mc-child",
    sequenceNumber: 1,
    payload: {
      querySource,
      usage: { inputTokens },
      content: "",
      stopReason: "stop",
    },
  };
}

test("usage sink 放行主回合来源并按事件 sessionId 记账，忽略 sidecar", async () => {
  const recorded = [];
  const sink = composeMagicContextUsageSink(undefined, {
    record: (input) => recorded.push(input),
  });
  assert.ok(sink);
  await sink.onSessionEvent(modelCompleteEvent("sess_parent", "main_turn", 100));
  await sink.onSessionEvent(modelCompleteEvent("sess_subagent", "subagent", 200));
  await sink.onSessionEvent(modelCompleteEvent("sess_dwf_actor", "workflow_child", 300));
  await sink.onSessionEvent(modelCompleteEvent("sess_parent", "session_title", 999));
  await sink.onSessionEvent(modelCompleteEvent("sess_subagent", "web_search_tool", 999));
  assert.deepEqual(
    recorded.map((entry) => [entry.sessionId, entry.usage.inputTokens]),
    [
      ["sess_parent", 100],
      ["sess_subagent", 200],
      ["sess_dwf_actor", 300],
    ],
  );
});

test("usage recorder 按 sessionId 隔离窗口、占比与 session_meta", () => {
  const parentId = "sess_mc_child_rec_parent";
  const childId = "sess_mc_child_rec_subagent";
  const workflowId = "sess_mc_child_rec_workflow";
  const recorded = [];
  const recorder = createMagicContextUsageRecorder(parentId, NOOP_LOGGER);
  recorder.onUsageRecorded((sessionId) => recorded.push(sessionId));
  const db = openDatabase(getMagicContextDatabasePath());
  recorder.prime(db);

  recorder.noteLiveModel(
    { providerId: "zcode", modelId: "parent-model", properties: { contextWindow: 100_000 } },
    parentId,
  );
  recorder.noteLiveModel(
    { providerId: "zcode", modelId: "child-model", properties: { contextWindow: 10_000 } },
    childId,
  );
  recorder.noteLiveModel(
    { providerId: "zcode", modelId: "workflow-model", properties: { contextWindow: 20_000 } },
    workflowId,
  );

  recorder.record({
    at: 10,
    sessionId: parentId,
    usage: { inputTokens: 50_000 },
  });
  recorder.record({
    at: 20,
    sessionId: childId,
    usage: { inputTokens: 5_000 },
  });
  recorder.record({
    at: 30,
    sessionId: workflowId,
    usage: { inputTokens: 4_000 },
  });

  assert.equal(recorder.readUsage(parentId).percentage, 50);
  assert.equal(recorder.readUsage(childId).percentage, 50);
  assert.equal(recorder.readUsage(workflowId).percentage, 20);
  assert.equal(recorder.readUsage("sess_unbound"), null);
  assert.deepEqual(recorded, [parentId, childId, workflowId]);

  const readMeta = (sessionId) =>
    db
      .prepare(
        "select last_context_percentage, last_input_tokens, last_observed_model_key, last_usage_context_limit from session_meta where session_id = ?",
      )
      .get(sessionId);
  const parentMeta = readMeta(parentId);
  assert.equal(parentMeta.last_context_percentage, 50);
  assert.equal(parentMeta.last_input_tokens, 50_000);
  assert.equal(parentMeta.last_observed_model_key, "zcode/parent-model");
  assert.equal(parentMeta.last_usage_context_limit, 100_000);
  const childMeta = readMeta(childId);
  assert.equal(childMeta.last_context_percentage, 50);
  assert.equal(childMeta.last_input_tokens, 5_000);
  assert.equal(childMeta.last_observed_model_key, "zcode/child-model");
  assert.equal(childMeta.last_usage_context_limit, 10_000);
  const workflowMeta = readMeta(workflowId);
  assert.equal(workflowMeta.last_context_percentage, 20);
  assert.equal(workflowMeta.last_input_tokens, 4_000);
  assert.equal(workflowMeta.last_observed_model_key, "zcode/workflow-model");
  assert.equal(workflowMeta.last_usage_context_limit, 20_000);
});

test("transform 端口把本次 transform 的 sessionId 传给绑定/成功钩子", async () => {
  const seen = [];
  const port = createZCodeMagicContextTurnTransformPort(async () => {}, {
    getConfig: () => DEFAULT_MAGIC_CONTEXT_CONFIG,
    options: { sessionId: "sess_parent", logger: NOOP_LOGGER },
    onTurnStart: (_model, sessionId) => seen.push(["turn-start", sessionId]),
    onPassSucceeded: (_model, sessionId) => seen.push(["pass-succeeded", sessionId]),
  });
  await port({
    entries: entriesOf(3, "child-port"),
    model: { providerId: "zcode", modelId: "child-model" },
    sessionId: "sess_workflow_child_port",
    workingDirectory: TEST_HOME,
  });
  assert.deepEqual(seen, [
    ["turn-start", "sess_workflow_child_port"],
    ["pass-succeeded", "sess_workflow_child_port"],
  ]);
});

test("historian host 按 sessionId 记录模型窗口与 inherit 折叠模型", () => {
  const sidecarModels = new Map([
    [
      "zcode/parent-model",
      {
        providerId: "zcode",
        modelId: "parent-model",
        properties: { contextWindow: 200_000 },
        optionSpecs: { maxOutputTokens: { max: 32_000 } },
      },
    ],
    [
      "zcode/child-model",
      {
        providerId: "zcode",
        modelId: "child-model",
        properties: { contextWindow: 64_000 },
        optionSpecs: { maxOutputTokens: { max: 8_000 } },
      },
    ],
  ]);
  const host = createMagicContextHistorianHost(
    {
      ...DEFAULT_MAGIC_CONTEXT_CONFIG,
      historian: { ...DEFAULT_MAGIC_CONTEXT_CONFIG.historian, model: "inherit" },
    },
    {
      logger: NOOP_LOGGER,
      db: {},
      sessionId: "sess_parent",
      workingDirectory: TEST_HOME,
      createSidecarModel: (modelKey) => sidecarModels.get(modelKey),
    },
  );
  host.noteLiveModel(
    { providerId: "zcode", modelId: "parent-model", properties: { contextWindow: 200_000 } },
    "sess_parent",
  );
  host.noteLiveModel(
    { providerId: "zcode", modelId: "child-model", properties: { contextWindow: 64_000 } },
    "sess_child",
  );
  assert.equal(host.getHistorianModel("sess_parent"), "zcode/parent-model");
  assert.equal(host.getHistorianModel("sess_child"), "zcode/child-model");
  assert.ok(
    host.getHistorianChunkTokens("sess_parent") > host.getHistorianChunkTokens("sess_child"),
  );
  assert.equal(host.getHistorianMaxOutputTokens("sess_parent"), 32_000);
  assert.equal(host.getHistorianMaxOutputTokens("sess_child"), 8_000);
});

test("真实 transform 端口：子会话 usage 落自己的 session_meta 且不覆盖主会话面板推送", async (t) => {
  const parentId = "sess_mc_child_e2e_parent";
  const childId = "sess_mc_child_e2e_workflow";
  const pushed = [];
  const closeHooks = [];
  const recorder = createMagicContextUsageRecorder(parentId, NOOP_LOGGER);
  const port = await createMagicContextTurnTransform({
    enabled: true,
    configDomain: {},
    sessionId: parentId,
    workingDirectory: TEST_HOME,
    logger: NOOP_LOGGER,
    sessionStore: emptySessionStore(),
    processExitsAfterTurn: false,
    usageRecorder: recorder,
    onMagicContextUsage: (usage) => pushed.push(usage),
    registerClose: (close) => {
      closeHooks.push(close);
    },
  });
  assert.ok(port, "flag on 且库开得出来时必须拿到端口");
  t.after(async () => {
    for (const close of closeHooks) await close();
  });

  const sink = composeMagicContextUsageSink(undefined, recorder);
  assert.ok(sink);

  // 父会话先跑一轮并记录 usage，拿到面板推送计数基线。
  await port({
    entries: entriesOf(4, "parent-e2e"),
    model: { providerId: "zcode", modelId: "parent-model", properties: { contextWindow: 10_000 } },
    sessionId: parentId,
    workingDirectory: TEST_HOME,
  });
  await sink.onSessionEvent(modelCompleteEvent(parentId, "main_turn", 1_000));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const parentPushCount = pushed.length;

  // workflow child 的 transform：turn 开始时把自己的模型窗口绑到 child sessionId。
  await port({
    entries: entriesOf(4, "workflow-e2e"),
    model: {
      providerId: "zcode",
      modelId: "workflow-model",
      properties: { contextWindow: 10_000 },
    },
    sessionId: childId,
    workingDirectory: TEST_HOME,
  });
  await sink.onSessionEvent(modelCompleteEvent(childId, "workflow_child", 5_000));
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(recorder.readUsage(parentId).percentage, 10);
  assert.equal(recorder.readUsage(childId).percentage, 50);
  assert.equal(pushed.length, parentPushCount, "子会话 usage 不得触发主会话的面板推送");

  const db = openDatabase(getMagicContextDatabasePath());
  const childMeta = db
    .prepare(
      "select last_context_percentage, last_input_tokens, last_observed_model_key, last_usage_context_limit from session_meta where session_id = ?",
    )
    .get(childId);
  assert.ok(childMeta, "子会话必须有 session_meta 行");
  assert.equal(childMeta.last_context_percentage, 50);
  assert.equal(childMeta.last_input_tokens, 5_000);
  assert.equal(childMeta.last_observed_model_key, "zcode/workflow-model");
  assert.equal(childMeta.last_usage_context_limit, 10_000);
});

test("workflow child runtime 从 script workflow 工厂继承 magic-context 压缩 transform", async () => {
  const { createScriptWorkflowAgentRuntime } = await import(
    new URL("../dist/app/script-workflow-child-runtime.js", import.meta.url).href
  );
  const { magicContextWorkflowChildRuntimeDeps } = await import(
    new URL("../dist/app/magic-context-child-runtime.js", import.meta.url).href
  );
  const fakeTransform = async () => ({ entries: [], outcome: "unchanged" });
  const fakeParentRuntime = {
    getSessionModelSelection: () => ({ providerId: "p", modelId: "m" }),
    notifyExternalChildSessionEvent: async () => {},
    getSessionEventStore: () => ({ append: async () => {}, list: async () => [] }),
    createChildClientPorts: () => ({}),
  };
  const runtime = createScriptWorkflowAgentRuntime({
    childSessionId: "sess_dwf-test-child",
    deps: {
      appOptions: {
        env: {},
        contextSourcePort: { get: async () => ({}) },
        executionPort: {},
        fileSystemPort: {},
        httpClientPort: {},
        resolveEffectiveModelSelection: () => undefined,
      },
      appVersion: "0.0.0-test",
      artifactStore: {},
      configResult: {
        config: {
          features: { skill: false },
          skills: { enabled: false, roots: [], overrides: {} },
          network: {},
        },
      },
      contextSourcePort: { get: async () => ({}) },
      fileSystemPort: {},
      httpClientPort: {},
      imageProcessorPort: {},
      logger: NOOP_LOGGER,
      modelFactory: () => ({}),
      permissionService: {},
      runtime: fakeParentRuntime,
      runtimeConfig: {
        magicContext: { enabled: true },
        maxTurns: 2,
        workingDirectory: TEST_HOME,
      },
      sessionId: "sess_parent",
      sessionStore: {},
      storageRoot: TEST_HOME,
      workingDirectory: TEST_HOME,
      extraRuntimeDeps: magicContextWorkflowChildRuntimeDeps(fakeTransform),
    },
    request: { opts: {} },
    traceContext: { traceId: "trace-workflow-child-test" },
  });
  assert.equal(runtime.taskType ?? runtime.config?.taskType, "workflow_child");
  assert.equal(runtime.magicContextTurnTransform, fakeTransform);
  assert.equal(
    runtime.config?.magicContext?.enabled ?? runtime.getConfig?.()?.magicContext?.enabled,
    true,
  );
});
