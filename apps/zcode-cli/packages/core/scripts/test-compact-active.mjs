#!/usr/bin/env node
/**
 * 主动压缩（compact-active / compact-persistence）回归。
 *
 * 移植自上游 core/tests/compact-persistence-selection.test.ts 并补充 compact-active
 * 的 skipped 路径与 /compact 命令解析：
 *   - 未传执行模型时 persistCompactSummary 投影 session selection；
 *   - 活跃历史不足时 compactActiveConversation 返回 skipped 并记录 timeline 事件；
 *   - parseCompactCommand 只匹配 /compact 命令。
 */

import assert from "node:assert/strict";
import { test } from "node:test";

const { CompactTrigger, createRootTraceContext, createMessageId } =
  await import("@zcode/contracts");
const { buildCompactTimelinePayload, persistCompactSummary } =
  await import("../src/runtime/methods/compact-persistence.js");
const { compactActiveConversation } = await import("../src/runtime/methods/compact-active.js");
const { parseCompactCommand } = await import("../src/runtime/helpers/commands.js");

test("parseCompactCommand recognizes /compact with optional instructions", () => {
  assert.equal(parseCompactCommand("/compact"), undefined);
  assert.equal(parseCompactCommand("  /compact   keep API decisions "), "keep API decisions");
  assert.equal(parseCompactCommand("/compact   "), undefined);
  assert.equal(parseCompactCommand("/other"), null);
  assert.equal(parseCompactCommand("hello /compact"), null);
});

test("persistCompactSummary projects the session selection when no execution model was supplied", async () => {
  const saved = [];
  const runtime = {
    config: { agentName: "test-agent", systemPrompt: "test" },
    getSessionModelSelection: () => ({
      providerId: "selection-provider",
      modelId: "selection-model",
      options: { reasoningLevel: "high" },
    }),
    getTools: () => [],
    persistMessage: async (message) => {
      saved.push(message);
    },
    persistPart: async () => {},
    sessionId: "session-compact-selection",
    sessionStore: {},
  };

  await persistCompactSummary.call(
    runtime,
    createMessageId(),
    "compact content",
    "compact summary",
    {
      trigger: "manual",
      phase: "post_response",
      compactReason: "manual",
    },
    { traceId: "trace-compact-selection" },
  );

  assert.equal(saved[0]?.modelSelection?.providerId, "selection-provider");
  assert.equal(saved[0]?.modelSelection?.modelId, "selection-model");
});

test("compactActiveConversation returns skipped when active history is too short", async () => {
  const sessionId = "session-compact-active-skip";
  const traceContext = createRootTraceContext({ sessionId });
  const events = [];
  const persistedTimelines = [];
  const appendedEvents = [];
  const activeEntries = [
    {
      message: { role: "user", content: "hello" },
      metadata: { source: "real_user" },
    },
  ];
  const model = {
    properties: { contextWindow: 200_000, supportsMidConversationSystem: true },
    optionSpecs: { maxOutputTokens: { max: 32_000 } },
  };
  const runtime = {
    config: { taskType: "main_turn" },
    getSessionModelSelection: () => ({ providerId: "p", modelId: "m" }),
    modelFactory: () => model,
    messageHistory: { borrowReadOnlyRuntimeEntries: () => activeEntries },
    buildCompactTimelinePayload,
    persistCompactTimeline: async (payload) => {
      persistedTimelines.push(payload);
    },
    createEvent: (type, payload) => ({ type, payload }),
    appendEvent: async (event) => {
      appendedEvents.push(event);
    },
  };

  const result = await compactActiveConversation.call(runtime, undefined, traceContext, events, {
    trigger: CompactTrigger.Manual,
  });

  assert.equal(result.outcome, "skipped");
  assert.equal(result.displayText, "Context is up to date; no compression needed");
  assert.deepEqual(result.entries, activeEntries);
  assert.equal(persistedTimelines.length, 1);
  assert.equal(persistedTimelines[0].status, "skipped");
  assert.equal(persistedTimelines[0].trigger, CompactTrigger.Manual);
  assert.equal(appendedEvents.length, 1);
  assert.equal(events.length, 1);
});

test("compactActiveConversation compacts active history through the summary stream", async () => {
  const sessionId = "session-compact-active-success";
  const traceContext = createRootTraceContext({ sessionId });
  const events = [];
  const persistedTimelines = [];
  const appendedEvents = [];
  const persistedSummaries = [];
  const activeEntries = [
    { message: { role: "user", content: "old question" }, metadata: { source: "real_user" } },
    { message: { role: "assistant", content: "old answer" } },
    { message: { role: "user", content: "new question" }, metadata: { source: "real_user" } },
    { message: { role: "assistant", content: "new answer" } },
  ];
  let replacedEntries;
  const model = {
    providerId: "test-provider",
    modelId: "test-model",
    properties: {
      contextWindow: 200_000,
      inputFormat: {
        supportsText: true,
        supportsImage: true,
        supportsVideo: true,
        supportsAudio: false,
        supportsPdf: true,
      },
      outputFormat: { supportsText: true },
      supportsToolCall: true,
      supportsJsonSchemaOutput: true,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: true,
    },
    optionSpecs: { maxOutputTokens: { max: 32_000 } },
    options: {},
    bind() {
      return model;
    },
    generateText: async () => {
      throw new Error("non-stream should not be used");
    },
    async *streamText() {
      yield { type: "text_start", id: "summary" };
      yield { type: "text_delta", id: "summary", text: "older work summary" };
      yield { type: "text_end", id: "summary" };
      yield {
        type: "finish",
        finishReason: "stop",
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      };
    },
  };
  const runtime = {
    config: { taskType: "main_turn" },
    getSessionModelSelection: () => ({ providerId: "test-provider", modelId: "test-model" }),
    modelFactory: () => model,
    messageHistory: {
      borrowReadOnlyRuntimeEntries: () => activeEntries,
      replaceMessages: (entries) => {
        replacedEntries = entries;
      },
    },
    readFileState: new Map(),
    latestConversationMessageId: "assistant-2",
    buildCompactTimelinePayload,
    persistCompactTimeline: async (payload) => {
      persistedTimelines.push(payload);
    },
    createEvent: (type, payload) => ({ type, payload }),
    appendEvent: async (event) => {
      appendedEvents.push(event);
    },
    initializeMcp: async () => {},
    getTools: () => [],
    createModelStatusSink: () => undefined,
    extractToolCallsFromResult: () => [],
    persistCompactSummary: async (messageId, content, summary, boundary) => {
      persistedSummaries.push({ boundary, content, messageId, summary });
    },
  };

  const result = await compactActiveConversation.call(runtime, undefined, traceContext, events, {
    trigger: CompactTrigger.Manual,
  });

  assert.equal(result.outcome, "compacted");
  assert.equal(result.displayText, "Compacted");
  assert.equal(result.tokenCount, 120);
  assert.equal(persistedSummaries.length, 1);
  assert.equal(persistedSummaries[0].summary, "older work summary");
  assert.equal(persistedSummaries[0].boundary.summarizedMessageCount, 4);
  assert.ok(replacedEntries);
  assert.equal(replacedEntries.length, 1);
  assert.match(JSON.stringify(replacedEntries[0]), /older work summary/);
  assert.equal(
    persistedTimelines.some((payload) => payload.status === "completed"),
    true,
  );
  assert.ok(
    appendedEvents.some(
      (event) => event.payload?.boundaryId === persistedSummaries[0].boundary.boundaryId,
    ),
  );
});
