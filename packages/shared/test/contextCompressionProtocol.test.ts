// 阶段二对齐：恢复上游原生压缩后，shared 层的压缩契约与消息投影回归。
//
// 上游参照用例在 vitest 下（packages/shared/test/zcodeSessionVisibleContent.test.ts 等）；
// 本仓库测试基线是 node:test，这里按 node:test 复刻压缩相关断言，可直接用
// `node --import tsx --test` / `tsx --test` 运行。
import assert from "node:assert/strict";
import test from "node:test";
import {
  coalesceConsecutiveZCodeAssistants,
  getConversationMessageProjectionPolicy,
  getZCodeUserVisibleMessages,
  isConversationTimelineOnlyMessage,
  isZCodeCompactSummaryMessage,
  zcodeMessagePartSchema,
  zcodeSessionRuntimeStateSchema,
  type ZCodeMessageWithParts,
  type ZCodePersistedMessage,
} from "../src/index.js";
import {
  activeWorkSummarySchema,
  commandPayloadSchemas,
  conversationInputIntentSchema,
  sessionActionAvailabilitySchema,
  sessionUsageStateSchema,
  stopTargetKindSchema,
  timelineMarkerPayloadSchema,
} from "../src/zcode-protocol-v4/index.js";

const model = { providerId: "glm", modelId: "glm-4.6" };

test("compact_summary 语义消息按 providerContextOnly 过滤", () => {
  const summary = {
    info: {
      messageId: "msg_summary",
      sessionId: "sess_1",
      role: "user",
      time: { created: 10 },
      agent: "zcode-agent",
      model,
      semantics: {
        origin: "agent_runtime",
        kind: "compact_summary",
        uiVisibility: "hidden",
        providerVisibility: "visible",
        transcriptVisibility: "hidden",
      },
    },
    parts: [
      {
        partId: "part_summary",
        sessionId: "sess_1",
        messageId: "msg_summary",
        type: "compaction",
        auto: false,
      },
    ],
  } satisfies ZCodeMessageWithParts;
  assert.equal(getConversationMessageProjectionPolicy(summary), "providerContextOnly");
  assert.deepEqual(getZCodeUserVisibleMessages([summary]), []);
});

test("compaction part（无 timelineStatus）识别为 compact summary 并从可见消息过滤", () => {
  const summary = {
    info: {
      messageId: "msg_summary",
      sessionId: "sess_1",
      role: "user",
      time: { created: 10 },
      agent: "zcode-agent",
      model,
    },
    parts: [
      {
        partId: "part_summary",
        sessionId: "sess_1",
        messageId: "msg_summary",
        type: "compaction",
        auto: false,
        metadata: {
          operationId: "cmp-summary",
          phase: "standalone_turn",
          trigger: "manual",
        },
      },
    ],
  } satisfies ZCodeMessageWithParts;
  assert.equal(isZCodeCompactSummaryMessage(summary), true);
  assert.deepEqual(getZCodeUserVisibleMessages([summary]), []);
});

test("带 timelineStatus / summaryMessageId 的 compaction part 属于 timeline-only", () => {
  const lifecycle = {
    info: {
      messageId: "msg_lifecycle",
      sessionId: "sess_1",
      role: "assistant",
      time: { created: 10 },
      parentMessageId: "msg_parent",
      agent: "zcode-agent",
      path: { cwd: "/repo", root: "/repo" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [
      {
        partId: "part_timeline",
        sessionId: "sess_1",
        messageId: "msg_lifecycle",
        type: "compaction",
        auto: true,
        metadata: { timelineStatus: "started" },
      },
    ],
  } satisfies ZCodeMessageWithParts;
  assert.equal(isConversationTimelineOnlyMessage(lifecycle), true);
  assert.equal(isZCodeCompactSummaryMessage(lifecycle), false);

  const summaryRef = {
    ...lifecycle,
    parts: [
      {
        partId: "part_ref",
        sessionId: "sess_1",
        messageId: "msg_lifecycle",
        type: "compaction" as const,
        auto: false,
        summaryMessageId: "msg_summary",
      },
    ],
  } satisfies ZCodeMessageWithParts;
  assert.equal(isConversationTimelineOnlyMessage(summaryRef), true);
});

test("legacy 消息 part schema 接受 compaction 与 context_compaction timeline 字段", () => {
  const compaction = zcodeMessagePartSchema.parse({
    partId: "part_1",
    sessionId: "sess_1",
    messageId: "msg_1",
    type: "compaction",
    auto: true,
    reason: "context_overflow",
    summaryMessageId: "msg_summary",
    metadata: { operationId: "cmp-1", timelineStatus: "completed" },
  });
  assert.equal(compaction.type, "compaction");

  const timeline = zcodeMessagePartSchema.parse({
    partId: "part_2",
    sessionId: "sess_1",
    messageId: "msg_2",
    type: "timeline",
    timelineType: "context_compaction",
    display: "separator",
    status: "completed",
    operationId: "cmp-1",
    trigger: "auto",
    phase: "pre_request",
    compactReason: "tokens",
    boundaryId: "boundary-1",
    summaryMessageId: "msg_summary",
    preCompactTokenCount: 120_000,
    postCompactTokenCount: 24_000,
    truePostCompactTokenCount: 24_500,
  });
  assert.equal(timeline.type, "timeline");
  assert.equal(timeline.timelineType, "context_compaction");
});

test("runtime activeTurnKind 接受 compact", () => {
  const state = zcodeSessionRuntimeStateSchema.parse({
    eventSeq: 1,
    stateRevision: 2,
    activeTurnKind: "compact",
    pendingRequestIds: [],
  });
  assert.equal(state.activeTurnKind, "compact");
});

test("v4 协议 schema 接受 compact 命令 / queue intent / marker / snapshot 字段", () => {
  assert.deepEqual(commandPayloadSchemas.compact.parse({}), {});

  const intent = conversationInputIntentSchema.parse({
    sourceCommandId: "cmd-1",
    queueItemId: "q-1",
    clientId: "client-1",
    kind: "compact",
    text: "/compact",
    delivery: { requested: "queue", admitted: "queue" },
    order: { admissionSeq: 1, queuePosition: 0 },
    steer: { state: "notRequested" },
    dispatch: { state: "queued" },
    admittedAt: 1,
  });
  assert.equal(intent.kind, "compact");

  const marker = timelineMarkerPayloadSchema.parse({
    type: "compact",
    origin: "auto",
    status: "running",
    tokensBefore: 120_000,
    tokensAfter: 24_000,
    summaryRef: "msg_summary",
  });
  assert.equal(marker.type, "compact");

  assert.equal(stopTargetKindSchema.parse("compact"), "compact");
  assert.equal(activeWorkSummarySchema.parse({ kind: "compact", startedAt: 1 }).kind, "compact");

  const availability = sessionActionAvailabilitySchema.parse({
    fork: { allowed: true },
    compact: { allowed: false, reasonCode: "running" },
    switchModelConfig: { allowed: true },
    setFollowupMode: { allowed: true },
    queueEdit: { allowed: true },
    sendQueuedNow: { allowed: true },
    pauseGoal: { allowed: false, reasonCode: "idle" },
    resumeGoal: { allowed: false, reasonCode: "idle" },
  });
  assert.equal(availability.compact.allowed, false);

  const usage = sessionUsageStateSchema.parse({
    contextWindow: {
      usedTokens: 1_000,
      maxTokens: 200_000,
      autoCompactThresholdTokens: 180_000,
    },
    cumulative: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  });
  assert.equal(usage.contextWindow?.autoCompactThresholdTokens, 180_000);
});

test("连续 assistant 合并不会吞掉 synthetic context_compaction 边界", () => {
  const compact = (id: string, operationId: string): ZCodePersistedMessage => ({
    id,
    role: "assistant",
    content: "",
    timestamp: 4_000,
    durationMs: 2_000,
    syntheticTimeline: {
      version: 1,
      kind: "synthetic",
      type: "context_compaction",
      operationId,
      status: "completed",
      trigger: "manual",
      display: "separator",
    },
  });
  const result = coalesceConsecutiveZCodeAssistants([
    { role: "user", content: "hi", timestamp: 1_000 },
    { id: "msg_assistant", role: "assistant", content: "hello", timestamp: 2_000, durationMs: 500 },
    compact("msg_compact", "cmp-1"),
    compact("msg_skipped", "cmp-2"),
  ]);
  assert.equal(result.length, 4);
  assert.equal(result[1]?.durationMs, 500);
  assert.equal(result[2]?.id, "msg_compact");
  assert.equal(result[3]?.id, "msg_skipped");
});
