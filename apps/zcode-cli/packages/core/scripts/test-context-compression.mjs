#!/usr/bin/env node
/**
 * 程序化上下文压缩回归（取代上游「清空旧工具结果」的微压缩语义）。
 *
 * 覆盖：
 *   - 第一级（2026-12-28 合并）：成对移除保护区外旧工具调用/结果并留占位、移除保护区外 reasoning；
 *     最近若干回合不动；媒体与报错结果不动；不改动输入条目。
 *   - 第二级：只在请求侧从最早的回合整回合移除；工具调用与结果同进同退；
 *     上下文前缀与保护区不动；两条提示的位置与无 History 文案。
 *   - 策略：两种单位换算、越界回落、初始阈值不小于压缩阈值时一起回落、闲置 0 关闭。
 *   - 固定开销超限报错。
 */

import assert from "node:assert/strict";
import { test } from "node:test";

const { MicrocompactStrategy, MicrocompactTrigger, CompactTrigger, CompactPhase, CompactReason } =
  await import("@zcode/contracts");
const { maybeLocalMicrocompactMessages } = await import("../src/compact/microcompact.js");
const { truncateToolCallInput } = await import("../src/compact/microcompact.js");
const {
  buildContextCompressionNoticeEntries,
  dropOldestTurnsForRequest,
  estimateEntryTokenCounts,
  estimateEntryTokenCountsWithUsage,
  insertTruncatedNotice,
} = await import("../src/compact/drop-oldest-turns.js");
const { resolveContextCompression } = await import("../src/compact/context-compression-policy.js");
const { maybeLocalMicrocompactRuntimeEntries } = await import("../src/runtime/helpers/compact.js");
const { microcompactIfNeeded } = await import("../src/runtime/methods/microcompact.js");
const { evaluateAutoCompressionTrigger } =
  await import("../src/runtime/methods/compaction-trigger.js");
const {
  createRuntimeAssistantEntry,
  createRuntimeToolResultEntry,
  createRuntimeUserEntry,
  realUserRuntimeMetadata,
  systemReminderAttachmentEntry,
} = await import("../src/agent/message-history.js");
const { applyRequestSideContextCompression } =
  await import("../src/runtime/methods/context-compression.js");
const { resolveReactiveProgrammaticAttempt } = await import("../src/runtime/methods/compact.js");
const { runProgrammaticCompaction } =
  await import("../src/runtime/methods/programmatic-compaction.js");
const { resolveProtectedEntryStartIndex } = await import("../src/compact/protected-zone.js");
const { removeOldToolEntries, OLD_TOOLS_REMOVED_NOTICE, OLD_TOOLS_REMOVED_NOTICE_WITHOUT_HISTORY } =
  await import("../src/compact/remove-old-tools.js");
const { truncateMessageText, isMessageTextTruncatable, MESSAGE_TEXT_TRUNCATION_MARK } =
  await import("../src/compact/truncate-old-text.js");
const { runAgentSummary, planAgentSummaryBatches, collectAgentSummaryCandidates } =
  await import("../src/runtime/methods/agent-summary.js");
const { resolveHistoryMessagePaths } =
  await import("../src/session-context/history-message-path.js");
const { runCompactionPipeline } = await import("../src/runtime/methods/compaction-pipeline.js");

const CAP = 200;
const BIG = "x".repeat(5_000);

function user(text) {
  return { role: "user", content: text };
}

function toolTurn(id, resultText, input = {}) {
  return [
    { role: "assistant", content: "", toolCalls: [{ id, name: "Read", input }] },
    { role: "tool", content: resultText, toolCallId: id, toolName: "Read" },
  ];
}

function fiveTurnHistory() {
  return [
    user("第一回合"),
    ...toolTurn("t1", BIG, { file_path: "a.ts", content: BIG }),
    user("第二回合"),
    ...toolTurn("t2", BIG),
    user("第三回合"),
    ...toolTurn("t3", BIG),
    user("第四回合"),
    ...toolTurn("t4", BIG),
    user("第五回合"),
    ...toolTurn("t5", BIG),
  ];
}

const PRESSURE = { enabled: true, thresholdTokens: 500, fieldCapChars: CAP, minTokenSavings: 1 };

// ┈┈ 第一级 ┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈

test("T-C1 低于压缩阈值时不触发，内容原样返回", () => {
  const result = maybeLocalMicrocompactMessages({
    config: { ...PRESSURE, thresholdTokens: 1_000_000 },
    messages: fiveTurnHistory(),
  });
  assert.equal(result.decision.reason, "not_triggered");
  assert.equal(result.decision.trigger, undefined);
  assert.deepEqual(result.messages, fiveTurnHistory());
  assert.equal(result.payload, undefined);
});

test("T-C2 超过压缩阈值：保护区之外的工具结果与输入被截断到上限，id/名称/报错标记不变", () => {
  const result = maybeLocalMicrocompactMessages({
    config: { ...PRESSURE, protectedMessages: 3 },
    messages: fiveTurnHistory(),
  });
  assert.equal(result.decision.reason, "applied");
  assert.equal(result.decision.trigger, MicrocompactTrigger.TokenPressure);
  assert.equal(result.payload.strategy, MicrocompactStrategy.LocalToolIoTruncate);

  const t1Call = result.messages[1].toolCalls[0];
  assert.equal(t1Call.id, "t1");
  assert.equal(t1Call.name, "Read");
  assert.equal(t1Call.input.file_path, "a.ts");
  assert.ok(t1Call.input.content.length < CAP + 200, "输入字段被截断");
  assert.ok(t1Call.input.content.includes("已截断"));
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(t1Call.input)), "输入仍是合法 JSON");

  const t1Result = result.messages[2];
  assert.equal(t1Result.toolCallId, "t1");
  assert.equal(t1Result.toolName, "Read");
  assert.ok(t1Result.content.length < CAP + 200, "结果被截断");
  assert.ok(t1Result.content.startsWith("x".repeat(CAP)), "保留开头到上限");
  assert.ok(t1Result.content.includes("History"), "有 History 时占位指向 History");
  assert.ok(result.payload.truncatedToolCallIds.includes("t1"));
});

test("T-C3 保护区内的工具调用与结果完全不动", () => {
  const history = fiveTurnHistory();
  const result = maybeLocalMicrocompactMessages({
    config: { ...PRESSURE, protectedMessages: 9 },
    messages: history,
  });
  const t3 = result.messages.findIndex((message) => message.toolCallId === "t3");
  const t4 = result.messages.findIndex((message) => message.toolCallId === "t4");
  const t5 = result.messages.findIndex((message) => message.toolCallId === "t5");
  assert.equal(result.messages[t3].content, BIG);
  assert.equal(result.messages[t4].content, BIG);
  assert.equal(result.messages[t5].content, BIG);
  assert.ok(result.messages[2].content.length < BIG.length, "第三回合之前的被截断");
  assert.equal(result.payload.clearedToolCallIds.includes("t3"), false);
});

test("工具调用输入里的嵌套字符串也会被截断，非字符串字段不变", () => {
  const input = {
    content: BIG,
    edits: [{ old_string: BIG, new_string: "ok" }],
    count: 7,
    flag: true,
    nested: { deep: { list: [BIG] } },
  };
  const output = truncateToolCallInput(input, CAP, "[已截断：原长 {length} 字符]");
  assert.equal(output.count, 7);
  assert.equal(output.flag, true);
  assert.equal(output.edits[0].new_string, "ok");
  assert.ok(output.edits[0].old_string.length < CAP + 100);
  assert.ok(output.nested.deep.list[0].length < CAP + 100);
  assert.equal(input.content, BIG, "不改动原对象");
});

test("闲置满时长时触发；闲置时长为 0 时关闭", () => {
  const now = Date.parse("2026-12-19T12:00:00Z");
  const idle = maybeLocalMicrocompactMessages({
    config: {
      enabled: true,
      idleThresholdMinutes: 60,
      fieldCapChars: CAP,
      minTokenSavings: 1,
      protectedMessages: 9,
    },
    lastAssistantCompletedAtMs: now - 61 * 60_000,
    messages: fiveTurnHistory(),
    nowMs: now,
  });
  assert.equal(idle.decision.trigger, MicrocompactTrigger.TimeBased);
  assert.equal(idle.decision.reason, "applied");

  const off = maybeLocalMicrocompactMessages({
    config: {
      enabled: true,
      idleThresholdMinutes: 0,
      fieldCapChars: CAP,
      minTokenSavings: 1,
      protectedMessages: 9,
    },
    lastAssistantCompletedAtMs: now - 600 * 60_000,
    messages: fiveTurnHistory(),
    nowMs: now,
  });
  assert.equal(off.decision.reason, "not_triggered");
});

test("手动触发不看阈值；第一级对已截断内容幂等", () => {
  const first = maybeLocalMicrocompactMessages({
    config: {
      enabled: true,
      force: true,
      fieldCapChars: CAP,
      minTokenSavings: 1,
      protectedMessages: 9,
    },
    messages: fiveTurnHistory(),
  });
  assert.equal(first.decision.trigger, MicrocompactTrigger.Manual);
  assert.equal(first.decision.reason, "applied");
  const again = maybeLocalMicrocompactMessages({
    config: {
      enabled: true,
      force: true,
      fieldCapChars: CAP,
      minTokenSavings: 1,
      protectedMessages: 9,
    },
    messages: first.messages,
  });
  assert.equal(again.decision.reason, "nothing_to_truncate");
  assert.deepEqual(again.messages, first.messages);
});

test("媒体结果与报错结果默认不动", () => {
  const image = [
    { type: "text", text: BIG },
    { type: "image", source: { base64: "abc" } },
  ];
  const result = maybeLocalMicrocompactMessages({
    config: {
      enabled: true,
      force: true,
      fieldCapChars: CAP,
      minTokenSavings: 1,
      protectedMessages: 9,
    },
    messages: [
      user("看图"),
      { role: "assistant", content: "", toolCalls: [{ id: "img", name: "Read", input: {} }] },
      { role: "tool", content: image, toolCallId: "img", toolName: "Read" },
      { role: "assistant", content: "", toolCalls: [{ id: "err", name: "Bash", input: {} }] },
      { role: "tool", content: BIG, toolCallId: "err", toolName: "Bash", isError: true },
      user("继续"),
    ],
  });
  assert.equal(result.decision.reason, "nothing_to_truncate");
  assert.deepEqual(result.messages[2].content, image);
  assert.equal(result.messages[4].content, BIG);
});

test("没有 History 时占位不提 History", () => {
  const result = maybeLocalMicrocompactMessages({
    config: {
      enabled: true,
      force: true,
      protectedMessages: 9,
      fieldCapChars: CAP,
      minTokenSavings: 1,
      resultTruncateNotice: "\n[已截断：原长 {length} 字符]",
    },
    messages: fiveTurnHistory(),
  });
  assert.equal(result.decision.reason, "applied");
  assert.equal(result.messages[2].content.includes("History"), false);
});

test("节省不足最小值时不采用截断，内容回到原样", () => {
  const result = maybeLocalMicrocompactMessages({
    config: {
      enabled: true,
      force: true,
      fieldCapChars: 4_900,
      minTokenSavings: 1_000,
      protectedMessages: 9,
    },
    messages: fiveTurnHistory(),
  });
  assert.equal(result.decision.reason, "below_min_savings");
  assert.deepEqual(result.messages, fiveTurnHistory());
});

test("T-C8 运行时条目级：输入条目不被修改，附件元数据保留，工具调用输入写回", () => {
  const entries = [
    createRuntimeUserEntry("第一回合", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("", [{ id: "t1", name: "Write", input: { content: BIG } }]),
    createRuntimeToolResultEntry("t1", "Write", "ok", false),
    systemReminderAttachmentEntry("todo_reminder", "提醒"),
    createRuntimeUserEntry("第二回合", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("", [{ id: "t2", name: "Read", input: {} }]),
    createRuntimeToolResultEntry("t2", "Read", BIG, false),
  ];
  const snapshot = JSON.stringify(entries);
  const result = maybeLocalMicrocompactRuntimeEntries({
    config: {
      enabled: true,
      force: true,
      fieldCapChars: CAP,
      minTokenSavings: 1,
      protectedMessages: 3,
    },
    entries,
  });
  assert.equal(result.decision.reason, "applied");
  assert.equal(JSON.stringify(entries), snapshot, "输入条目未被修改");
  assert.ok(result.entries[1].message.toolCalls[0].input.content.length < CAP + 100);
  assert.equal(result.entries[2].message.content, "ok");
  assert.equal(result.entries[3].metadata.source, "todo_reminder");
  assert.equal(result.entries[6].message.content, BIG, "最近一个回合不动");
  assert.equal(result.payload.truncatedToolCallIds.join(","), "t1");
});

// ┈┈ 第二级 ┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈

/** 运行时条目形态的长任务回合：一条真实用户消息之后跟几十次工具往返。 */
function singleAgenticTurnEntries(toolCalls) {
  const entries = [createRuntimeUserEntry("开始干活", realUserRuntimeMetadata())];
  for (let index = 1; index <= toolCalls; index += 1) {
    entries.push(
      createRuntimeAssistantEntry("", [{ id: `a${index}`, name: "Read", input: { p: index } }]),
    );
    entries.push(createRuntimeToolResultEntry(`a${index}`, "Read", BIG, false));
  }
  return entries;
}

function runtimeTurns(count) {
  const entries = [
    { kind: "attachment", content: "系统前缀", metadata: { source: "context_prefix" } },
  ];
  for (let index = 1; index <= count; index += 1) {
    entries.push(
      createRuntimeUserEntry(`第 ${index} 回合 ${"u".repeat(2_000)}`, realUserRuntimeMetadata()),
    );
    entries.push(
      createRuntimeAssistantEntry("", [{ id: `c${index}`, name: "Read", input: { p: index } }]),
    );
    entries.push(createRuntimeToolResultEntry(`c${index}`, "Read", "r".repeat(4_000), false));
  }
  return entries;
}

test("T-C4/T-C9 超过初始阈值：从最早的回合整回合移除，直到不超；调用与结果同进同退", () => {
  const entries = runtimeTurns(8);
  const snapshot = JSON.stringify(entries);
  const full = dropOldestTurnsForRequest({
    entries,
    baselineTokens: 1,
    protectedMessages: 9,
    dropAllRemovable: true,
  });
  assert.equal(full.droppedTurnCount, 5, "8 个回合里保护区外 5 个全部移除");
  assert.equal(full.entries.length, 1 + 3 * 3, "前缀 + 3 个回合");
  const ids = full.entries.flatMap(
    (entry) => entry.message?.toolCalls?.map((call) => call.id) ?? [],
  );
  assert.deepEqual(ids, ["c6", "c7", "c8"]);
  const toolIds = full.entries.flatMap((entry) =>
    entry.message?.role === "tool" ? [entry.message.toolCallId] : [],
  );
  assert.deepEqual(toolIds, ["c6", "c7", "c8"]);
  assert.equal(JSON.stringify(entries), snapshot, "输入不被修改");
  assert.equal(full.entries[0].content, "系统前缀", "上下文前缀保留");

  const tokenCounts = estimateEntryTokenCounts(entries);
  const perTurn = tokenCounts[1] + tokenCounts[2] + tokenCounts[3];
  const total = tokenCounts.reduce((sum, count) => sum + count, 0);
  const baseline = total - perTurn * 2 - 10;
  const partial = dropOldestTurnsForRequest({
    entries,
    baselineTokens: baseline,
    protectedMessages: 9,
  });
  assert.ok(partial.droppedTurnCount >= 3);
  assert.ok(partial.postTokenCount <= baseline);
  // 按消息截：第 3 个回合的用户消息被截掉，从它的 assistant 消息开始保留。
  assert.equal(partial.entries[1].message.role, "assistant", "剩余对话不以工具结果开头");
  assert.deepEqual(
    partial.entries[1].message.toolCalls.map((call) => call.id),
    ["c3"],
  );
});

test("T-C5 回合数不足保护区时不移除；低于初始阈值时不移除", () => {
  const few = runtimeTurns(2);
  // 全部消息都在保护区里：没有可截的消息，不截也不报错，照常发送、接受略超。
  const nothing = dropOldestTurnsForRequest({
    entries: few,
    baselineTokens: 1,
    protectedMessages: 9,
  });
  assert.equal(nothing.droppedTurnCount, 0);
  assert.deepEqual(nothing.entries, few);
  assert.equal(
    dropOldestTurnsForRequest({
      entries: few,
      baselineTokens: 1,
      protectedMessages: 9,
      dropAllRemovable: true,
    }).droppedTurnCount,
    0,
  );
  assert.equal(
    dropOldestTurnsForRequest({
      entries: runtimeTurns(8),
      baselineTokens: 1_000_000,
      protectedMessages: 9,
    }).droppedTurnCount,
    0,
  );
  assert.equal(
    dropOldestTurnsForRequest({
      entries: runtimeTurns(4),
      baselineTokens: 1_000_000,
      protectedMessages: 9,
      dropAllRemovable: true,
    }).droppedTurnCount,
    1,
  );
});

test("T-C6/T-C7 两条提示：有/无 History 文案；截断提示放在剩余对话最前面", () => {
  const withHistory = buildContextCompressionNoticeEntries({
    compressed: true,
    truncated: true,
    hasHistoryTool: true,
  });
  assert.equal(
    withHistory.compressedNotice.content,
    "【消息被压缩，需要调用 History 工具恢复记忆】",
  );
  assert.equal(withHistory.truncatedNotice.content, "【消息被截断，更多消息请调用 History 恢复】");
  const without = buildContextCompressionNoticeEntries({
    compressed: true,
    truncated: true,
    hasHistoryTool: false,
  });
  assert.equal(without.compressedNotice.content, "【消息被压缩】");
  assert.equal(without.truncatedNotice.content, "【消息被截断，更早的消息不在上下文中】");
  assert.equal(without.compressedNotice.content.includes("History"), false);
  assert.deepEqual(
    buildContextCompressionNoticeEntries({
      compressed: false,
      truncated: false,
      hasHistoryTool: true,
    }),
    {},
  );

  const entries = runtimeTurns(2);
  const inserted = insertTruncatedNotice(entries, withHistory.truncatedNotice);
  assert.equal(inserted[0].content, "系统前缀");
  assert.equal(inserted[1].content, withHistory.truncatedNotice.content);
  assert.equal(inserted[2].message.content.startsWith("第 1 回合"), true);
});

// ┈┈ 策略 ┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈

test("T-C10 默认策略按窗口换算；窗口未知按 200,000", () => {
  const known = resolveContextCompression(undefined, 100_000);
  assert.equal(known.compressTokens, 65_000);
  assert.equal(known.baselineTokens, 30_000);
  assert.equal(known.policy.protectedMessages, 20);
  assert.equal(known.policy.fieldCapChars, 1500);
  assert.equal(known.policy.idleMinutes, 60);
  assert.equal(known.policy.enabled, true);
  assert.deepEqual(known.issues, []);

  const unknown = resolveContextCompression(undefined, undefined);
  assert.equal(unknown.compressTokens, 130_000);
  assert.equal(unknown.baselineTokens, 60_000);
});

test("T-C10 两种单位可以混用，统一换算成 token 比较", () => {
  const mixed = resolveContextCompression(
    {
      compressThreshold: { value: 80_000, unit: "tokens" },
      baselineThreshold: { value: 50, unit: "percent" },
    },
    100_000,
  );
  assert.equal(mixed.compressTokens, 80_000);
  assert.equal(mixed.baselineTokens, 50_000);
  assert.deepEqual(mixed.issues, []);
});

test("T-C10 越界或残缺的值回落默认并给出原因", () => {
  const result = resolveContextCompression(
    {
      compressThreshold: { value: 99, unit: "percent" },
      baselineThreshold: { value: 30 },
      protectedMessages: 0,
      fieldCapChars: 10,
      idleMinutes: 5_000,
    },
    100_000,
  );
  assert.deepEqual(result.policy, resolveContextCompression(undefined, 100_000).policy);
  assert.equal(result.issues.length, 5);
});

test("T-C10 换算后初始阈值不小于压缩阈值时两个阈值一起回落", () => {
  const result = resolveContextCompression(
    {
      compressThreshold: { value: 20, unit: "percent" },
      baselineThreshold: { value: 50, unit: "percent" },
    },
    100_000,
  );
  assert.equal(result.compressTokens, 65_000);
  assert.equal(result.baselineTokens, 30_000);
  assert.equal(result.issues.length, 1);
  assert.equal(result.policy.protectedMessages, 20, "其余字段不受影响");
});

test("闲置分钟数设为 0 被保留；enabled=false 关闭整体", () => {
  const result = resolveContextCompression({ idleMinutes: 0, enabled: false }, 100_000);
  assert.equal(result.policy.idleMinutes, 0);
  assert.equal(result.policy.enabled, false);
  assert.deepEqual(result.issues, []);
});

// ┈┈ 请求侧入口 ┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈

function fakeRuntime(config, withHistory = true) {
  const tools = withHistory ? [{ name: "History", description: "h", inputSchema: {} }] : [];
  return {
    config: { contextCompression: config },
    logger: undefined,
    tools,
  };
}

function fakeState(contextWindow) {
  return {
    model: { properties: { contextWindow, supportsMidConversationSystem: false } },
    turnTraceContext: { traceId: "t", turnId: "u" },
    turnRequestState: { entries: [], outputTokenContinuationCount: 0 },
  };
}

test("T-C17 提示过长恢复升级时请求侧截掉最早回合，运行历史条数不变", () => {
  const runtime = fakeRuntime({ protectedMessages: 6 });
  const state = fakeState(20_000);
  state.turnRequestState.dropAllRemovableTurns = true;
  const entries = runtimeTurns(6);
  const snapshot = JSON.stringify(entries);
  const { entries: request, outcome } = applyRequestSideContextCompression(
    runtime,
    state,
    entries,
    runtime.tools,
    false,
  );
  assert.equal(JSON.stringify(entries), snapshot);
  assert.equal(entries.length, 19);
  assert.equal(outcome.truncated, true);
  assert.ok(request.length < entries.length + 2);
  assert.equal(outcome.compressed, false);
});

test("T-C15 系统提示词加工具定义超过初始阈值时报错，不生成请求", () => {
  const runtime = fakeRuntime({});
  const bigTools = [
    { name: "mcp_a", description: "d".repeat(100_000), inputSchema: {} },
    { name: "mcp_b", description: "d".repeat(100_000), inputSchema: {} },
  ];
  assert.throws(
    () =>
      applyRequestSideContextCompression(
        runtime,
        fakeState(20_000),
        runtimeTurns(2),
        bigTools,
        false,
      ),
    (error) => {
      assert.match(
        error.message,
        /系统提示词与工具定义超过初始阈值：系统提示词约 \d+ tokens、工具定义约 \d+ tokens，合计 \d+ tokens，初始阈值 6000 tokens/,
      );
      assert.equal(error.context.providerCode, "context_compression_overhead_exceeded");
      assert.equal(error.context.baselineEstimate, 6_000);
      assert.equal(
        error.context.overheadEstimate,
        error.context.systemPromptEstimate + error.context.toolDefinitionEstimate,
      );
      assert.ok(error.context.toolDefinitionEstimate > 10_000);
      return true;
    },
  );
});

test("没有 History 的运行时（工作流 actor）使用不含 History 的提示", () => {
  const runtime = fakeRuntime({ protectedMessages: 3 }, false);
  const state = fakeState(20_000);
  state.turnRequestState.dropAllRemovableTurns = true;
  const { entries: request } = applyRequestSideContextCompression(
    runtime,
    state,
    runtimeTurns(4),
    [],
    true,
  );
  const notices = request.filter(
    (entry) => entry.kind === "attachment" && entry.metadata?.source === "context_compression",
  );
  assert.deepEqual(
    notices.map((entry) => entry.content),
    ["【消息被截断，更早的消息不在上下文中】", "【消息被压缩】"],
  );
});

test("enabled=false 时请求侧不做任何处理", () => {
  const runtime = fakeRuntime({ enabled: false });
  const entries = runtimeTurns(4);
  const { entries: request, outcome } = applyRequestSideContextCompression(
    runtime,
    fakeState(100_000),
    entries,
    [],
    true,
  );
  assert.equal(request.length, entries.length);
  assert.equal(outcome.truncated, false);
  assert.equal(outcome.compressed, false);
});

// ┈┈ 手动触发与提示过长恢复 ┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈

function compactionRuntime(config, entries, withHistory = true) {
  const events = [];
  return {
    events,
    config: { contextCompression: config },
    logger: undefined,
    messageHistory: {
      entries: [...entries],
      borrowReadOnlyRuntimeEntries() {
        return this.entries;
      },
      replaceMessages(next) {
        this.entries = [...next];
      },
    },
    getTools: () => (withHistory ? [{ name: "History" }] : []),
    readFileState: { clear() {} },
    latestConversationMessageId: undefined,
    createEvent: (type, payload) => ({ type, payload }),
    // 真实运行时的 appendEvent 只落库；传给它的 events 数组由调用方自己 push。
    appendEvent: async () => {},
  };
}

test("T-C14 手动触发：不看阈值执行步骤 1（成对移除）并写回运行历史；没有可移除内容时报告无需压缩", async () => {
  const runtime = compactionRuntime({ protectedMessages: 3, fieldCapChars: CAP }, [
    createRuntimeUserEntry("第一回合", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("", [{ id: "t1", name: "Read", input: {} }]),
    createRuntimeToolResultEntry("t1", "Read", BIG, false),
    createRuntimeUserEntry("第二回合", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("", [{ id: "t2", name: "Read", input: {} }]),
    createRuntimeToolResultEntry("t2", "Read", "短结果", false),
  ]);
  const result = await runProgrammaticCompaction(runtime, {
    events: runtime.events,
    forcedTrigger: "manual",
    model: { properties: { contextWindow: 1_000_000 } },
    traceContext: { traceId: "t", turnId: "u" },
  });
  assert.equal(result.applied, true);
  // 步骤 1/2 合并后：保护区外的 t1 工具组整对移除并留下占位，不再截到字段上限。
  assert.equal(result.removedToolCallCount, 1);
  assert.equal(result.truncatedResultCount, 0);
  assert.match(result.displayText, /移除 1 次旧工具调用/);
  const history = runtime.messageHistory.entries;
  assert.equal(
    history.some((entry) => entry.message?.role === "tool" && entry.message.toolCallId === "t1"),
    false,
    "已写回运行历史：旧工具结果被移除",
  );
  assert.ok(
    history.some(
      (entry) => entry.kind === "attachment" && entry.content === OLD_TOOLS_REMOVED_NOTICE,
    ),
    "原位留下占位",
  );
  // 成对移除只记日志、不发 MicrocompactBoundary（与合并前的步骤 2 一致）。
  assert.equal(runtime.events.length, 0);

  const again = await runProgrammaticCompaction(runtime, {
    events: runtime.events,
    forcedTrigger: "manual",
    model: { properties: { contextWindow: 1_000_000 } },
    traceContext: { traceId: "t", turnId: "u" },
  });
  assert.equal(again.applied, false);
  assert.equal(again.displayText, "上下文已是最新，无需压缩");
  assert.equal(runtime.events.length, 0, "无需压缩时不产生新的边界事件");
});

test("T-C16 提示过长恢复：第一次只强制第一级，第二次把保护区外的回合全部截掉，之后放弃", () => {
  assert.deepEqual(resolveReactiveProgrammaticAttempt(1), { dropAllRemovableTurns: false });
  assert.deepEqual(resolveReactiveProgrammaticAttempt(2), { dropAllRemovableTurns: true });
  assert.equal(resolveReactiveProgrammaticAttempt(3), null);
  assert.equal(resolveReactiveProgrammaticAttempt(0), null);

  const runtime = fakeRuntime({ protectedMessages: 3 });
  const state = fakeState(20_000);
  state.turnRequestState = {
    entries: runtimeTurns(5),
    outputTokenContinuationCount: 0,
    dropAllRemovableTurns: true,
  };
  const { outcome } = applyRequestSideContextCompression(
    runtime,
    state,
    state.turnRequestState.entries,
    [],
    false,
  );
  assert.equal(outcome.droppedTurnCount, 4, "第二次恢复：保护区外的 4 个回合全部截掉");
});

test("手动触发：占用超初始阈值且前三级无法降到初始阈值时兜底截断并写回运行历史", async () => {
  // 工具内容与文本都在单级上限内，步骤 1–3 无改动，必须由步骤 5 兜底截断。
  const entries = [
    { kind: "attachment", content: "系统前缀", metadata: { source: "context_prefix" } },
  ];
  for (let turn = 1; turn <= 9; turn += 1) {
    entries.push(
      createRuntimeUserEntry(`问题 ${turn}`, realUserRuntimeMetadata()),
      createRuntimeAssistantEntry("a".repeat(1_200)),
    );
  }
  const runtime = compactionRuntime({ protectedMessages: 6 }, entries);
  const result = await runProgrammaticCompaction(runtime, {
    events: runtime.events,
    forcedTrigger: "manual",
    model: { properties: { contextWindow: 8_000 } },
    traceContext: { traceId: "t", turnId: "u" },
  });
  assert.equal(result.applied, true);
  assert.ok(result.droppedTurnCount > 0, `实际截掉 ${result.droppedTurnCount} 个回合`);
  assert.match(result.displayText, /截掉最早/);
  const history = runtime.messageHistory.entries;
  assert.equal(history[0].content, "系统前缀", "上下文前缀保留");
  assert.equal(history[1].message.content, "【消息被截断，更多消息请调用 History 恢复】");
  assert.ok(history.length < entries.length, "运行历史立即变短");
  // 夹具没有会话存储：退回只动运行时条目，本次进程内生效、不落边界。
  assert.equal(
    runtime.events.some((event) => event.type === "compact_boundary"),
    false,
  );
  assert.ok(result.postTokenCount <= 6_000, `写回后的估算 ${result.postTokenCount} 不超过初始阈值`);
});

test("初始阈值是压缩停下的位置，不是每个请求的上限：没有升级标志时请求侧不截回合", () => {
  const runtime = fakeRuntime({ protectedMessages: 6 });
  const entries = runtimeTurns(6);
  const { entries: request, outcome } = applyRequestSideContextCompression(
    runtime,
    fakeState(20_000),
    entries,
    runtime.tools,
    false,
  );
  assert.equal(outcome.truncated, false);
  assert.equal(outcome.droppedTurnCount, 0);
  assert.equal(
    request.some((entry) => String(entry.message?.content ?? "").includes("消息被截断")),
    false,
  );
});

test("自动路径：占用未触发压缩时不做第二级，哪怕占用超过初始阈值", async () => {
  const runtime = compactionRuntime({ protectedMessages: 6 }, runtimeTurns(9));
  runtime.lastAssistantCompletedAtMs = Date.now();
  const events = [];
  const context = {
    events,
    turnTraceContext: { traceId: "t", turnId: "u" },
    model: { properties: { contextWindow: 200_000, supportsMidConversationSystem: false } },
    modelStepIndex: 0,
    phase: "mid_turn",
    turnRequestState: {
      entries: runtime.messageHistory.entries,
      outputTokenContinuationCount: 0,
    },
  };
  const before = runtime.messageHistory.entries.length;
  const applied = await microcompactIfNeeded.call(
    runtime,
    { traceId: "t", turnId: "u" },
    events,
    undefined,
    context,
  );
  assert.equal(applied, false);
  assert.equal(runtime.messageHistory.entries.length, before, "运行历史不变");
  assert.equal(events.length, 0, "没有压缩边界");
});

test("自动路径：占用触发压缩后继续截到初始阈值并写回（无会话存储时不落边界）", async () => {
  const runtime = compactionRuntime({ protectedMessages: 6 }, runtimeTurns(9));
  runtime.lastAssistantCompletedAtMs = Date.now();
  const events = [];
  const context = {
    events,
    turnTraceContext: { traceId: "t", turnId: "u" },
    model: { properties: { contextWindow: 20_000, supportsMidConversationSystem: false } },
    modelStepIndex: 0,
    phase: "mid_turn",
    turnRequestState: {
      entries: runtime.messageHistory.entries,
      outputTokenContinuationCount: 0,
    },
  };
  const before = runtime.messageHistory.entries.length;
  const applied = await microcompactIfNeeded.call(
    runtime,
    { traceId: "t", turnId: "u" },
    events,
    undefined,
    context,
  );
  assert.equal(applied, true);
  assert.ok(runtime.messageHistory.entries.length < before, "运行历史立即变短");
  assert.equal(
    events.some((event) => event.type === "compact_boundary"),
    false,
  );
});

test("有会话存储时按持久化消息选保留段、落边界，并按冷恢复同一路径重建运行历史", async () => {
  const sessionId = "sess_trunc";
  const now = Date.now();
  const id = (value) => value;
  const mk = (index, role, text) => ({
    info: {
      id: id(`msg_${index}`),
      sessionID: id(sessionId),
      role,
      time: { created: now + index },
    },
    parts: [
      {
        id: `prt_${index}`,
        sessionID: id(sessionId),
        messageID: id(`msg_${index}`),
        type: "text",
        text,
      },
    ],
  });
  const persisted = [];
  const entries = [];
  for (let turn = 0; turn < 12; turn += 1) {
    const question = `第 ${turn} 回合`;
    const answer = "答".repeat(1_500);
    persisted.push(mk(turn * 2, "user", question), mk(turn * 2 + 1, "assistant", answer));
    // 短于单字段上限的纯文本回合：步骤 1–3 不截文本，占用仍超初始阈值，走步骤 5 兜底。
    entries.push(
      createRuntimeUserEntry(question, realUserRuntimeMetadata(), id(`msg_${turn * 2}`)),
      createRuntimeAssistantEntry(
        answer,
        undefined,
        undefined,
        undefined,
        undefined,
        id(`msg_${turn * 2 + 1}`),
      ),
    );
  }
  const runtime = compactionRuntime({ protectedMessages: 6 }, []);
  const { MessageHistoryImpl } = await import("../src/agent/message-history.js");
  const impl = new MessageHistoryImpl();
  impl.addEntries(entries);
  // 夹具约定用 entries 读历史；这里包一层把读写都转给真实实现。
  const history = {
    get entries() {
      return impl.borrowReadOnlyRuntimeEntries();
    },
    borrowReadOnlyRuntimeEntries: () => impl.borrowReadOnlyRuntimeEntries(),
    replaceMessages: (next) => impl.replaceMessages(next),
    reset: () => impl.reset(),
    addAttachment: (...args) => impl.addAttachment(...args),
    addEntries: (next) => impl.addEntries(next),
    addAssistant: (...args) => impl.addAssistant(...args),
    addToolResult: (...args) => impl.addToolResult(...args),
  };
  runtime.messageHistory = history;
  runtime.sessionId = id(sessionId);
  runtime.sessionStore = {
    async getSession() {
      return { id: sessionId, revert: undefined };
    },
    async messages() {
      return [...persisted];
    },
  };
  Object.assign(runtime, {
    artifactStore: undefined,
    clearDeferredHistoryHydration() {},
    // 与真实存储同序：消息先落库，part 追加到对应消息上，重建时读回。
    async persistMessage(message) {
      persisted.push({ info: message, parts: [] });
    },
    async persistPart(part) {
      persisted.find((message) => message.info.id === part.messageID)?.parts.push(part);
    },
  });
  const before = runtime.messageHistory.entries.length;
  const events = [];
  const result = await runProgrammaticCompaction(runtime, {
    events,
    forcedTrigger: "manual",
    model: { properties: { contextWindow: 20_000 } },
    traceContext: { traceId: "t", turnId: "u" },
  });
  assert.equal(result.applied, true);
  assert.ok(
    events.some((event) => event.type === "compact_boundary"),
    "落下截断边界事件",
  );
  assert.ok(runtime.messageHistory.entries.length < before, "运行历史按重建结果变短");
  const boundary = events.find((event) => event.type === "compact_boundary").payload;
  assert.ok(boundary.summarizedMessageCount > 0, "边界记录了被截掉的消息数");
  assert.ok(boundary.preservedSegment, "边界带保留段，冷恢复据此重建");
});

// ┈┈ 保护区按消息数计（2026-12-19 真机修正） ┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈

/** 一个长任务回合：一条真实用户消息之后跟几百次工具往返，中间没有别的用户消息。 */
function singleAgenticTurn(toolCalls) {
  const messages = [user("开始干活")];
  for (let index = 1; index <= toolCalls; index += 1) {
    messages.push(...toolTurn(`t${index}`, BIG));
  }
  return messages;
}

test("长任务回合：保护区是最近 N 条消息，回合里更早的工具结果照常截断", () => {
  const history = singleAgenticTurn(60);
  const result = maybeLocalMicrocompactMessages({
    config: { ...PRESSURE, protectedMessages: 20 },
    messages: history,
  });
  assert.equal(result.decision.reason, "applied");
  const contentOf = (id) => result.messages.find((message) => message.toolCallId === id).content;
  // 最后 20 条消息 = 用户消息 + 最近 19 条工具消息，覆盖 t51..t60 的结果；t50 及更早被截断。
  assert.equal(contentOf("t60"), BIG);
  assert.equal(contentOf("t51"), BIG);
  assert.ok(contentOf("t50").length < BIG.length, "保护区之外的工具结果应被截断");
  assert.ok(contentOf("t1").length < BIG.length);
  assert.equal(result.messages.length, history.length, "消息条数不变");
});

test("第二级：保护区落在回合中间时按消息截，截断点不落在工具结果上", () => {
  // 前缀 + 4 个回合（每回合 3 条）。保护区 5 条：起点落在第 3 个回合的 assistant 消息上。
  const entries = runtimeTurns(4);
  const result = dropOldestTurnsForRequest({
    entries,
    baselineTokens: 1,
    protectedMessages: 5,
    dropAllRemovable: true,
  });
  // 第 3 个回合的用户消息被截掉；它的 assistant 消息是保护区第一条，整体保留。
  assert.equal(result.entries.length, 1 + 5, "前缀 + 保护区 5 条");
  assert.equal(result.entries[1].message.role, "assistant", "剩余对话不以工具结果开头");
  const ids = result.entries.flatMap((entry) => entry.message?.toolCalls?.map((c) => c.id) ?? []);
  assert.deepEqual(ids, ["c3", "c4"]);
  const toolIds = result.entries.flatMap((entry) =>
    entry.message?.role === "tool" ? [entry.message.toolCallId] : [],
  );
  assert.deepEqual(toolIds, ["c3", "c4"], "工具调用与结果同进同退");
});

test("第二级：长任务回合（一条用户消息 + 几十次工具往返）可以截到回合内部", () => {
  // 修复前：整回合保护，这个回合一条都截不掉，超过初始阈值就直接报错，会话卡死。
  const entries = [
    { kind: "attachment", content: "系统前缀", metadata: { source: "context_prefix" } },
    ...singleAgenticTurnEntries(60),
  ];
  const snapshot = JSON.stringify(entries);
  const result = dropOldestTurnsForRequest({ entries, baselineTokens: 1, protectedMessages: 20 });
  assert.ok(result.droppedTurnCount > 0, "回合内部有消息被截掉");
  assert.equal(JSON.stringify(entries), snapshot, "输入不被修改");
  assert.equal(result.entries[0].content, "系统前缀", "上下文前缀保留");
  const keptMessages = result.entries.filter((entry) => !entry.kind || entry.kind !== "attachment");
  assert.ok(keptMessages.length >= 20, "保护区不动");
  assert.notEqual(keptMessages[0].message.role, "tool", "截断点不落在工具结果上");
  for (let index = 1; index < keptMessages.length; index += 1) {
    if (keptMessages[index].message.role !== "tool") continue;
    const callIds = keptMessages[index - 1].message.toolCalls?.map((call) => call.id) ?? [];
    assert.ok(callIds.includes(keptMessages[index].message.toolCallId), "工具结果紧跟它的调用");
  }
});

test("第二级：砍到保护区边缘仍超过初始阈值时不报错，照常发送、接受略超", () => {
  const entries = runtimeTurns(8);
  const result = dropOldestTurnsForRequest({ entries, baselineTokens: 1, protectedMessages: 9 });
  assert.equal(result.droppedTurnCount, 5);
  assert.equal(result.entries.length, 1 + 3 * 3, "前缀 + 保护区 3 个回合");
  assert.ok(result.postTokenCount > 1, "保护区本身超过初始阈值，接受略超");
});

test("token 估算对中文按两个字符一个 token 计，不再低估近一半", async () => {
  const { estimateMessageTokens } = await import("../src/compact/manual.js");
  const ascii = estimateMessageTokens([{ role: "user", content: "a".repeat(100) }]);
  const chinese = estimateMessageTokens([{ role: "user", content: "答".repeat(100) }]);
  // 同样 100 个字符，中文至少比英文多算 25 个 token（每 2 字符 1 个，而不是每 4 字符 1 个）。
  assert.ok(chinese >= ascii + 25, `中文 ${chinese} 英文 ${ascii}`);
});

test("子代理形态的会话（没有真实用户消息）：对话再长也不算固定开销，交给自动压缩", () => {
  const runtime = fakeRuntime({});
  const state = fakeState(20_000);
  const smallTools = [{ name: "Read", description: "d", inputSchema: {} }];
  // 子代理的初始提示来源不是 real_user；之后是几十步工具调用，体量远超初始阈值（6000）。
  const entries = [
    { kind: "attachment", content: "系统前缀", metadata: { source: "context_prefix" } },
    createRuntimeUserEntry("摸清全部落点", { source: "subagent_agent_prompt" }),
  ];
  for (let index = 1; index <= 40; index += 1) {
    entries.push(
      createRuntimeAssistantEntry("", [{ id: `s${index}`, name: "Read", input: { p: index } }]),
    );
    entries.push(createRuntimeToolResultEntry(`s${index}`, "Read", "结".repeat(4_000), false));
  }
  const { outcome } = applyRequestSideContextCompression(
    runtime,
    state,
    entries,
    smallTools,
    false,
  );
  // 初始阈值是 20,000 的 30%，即 6000；整段对话有十几万，修复前会被整体算成固定开销而报错。
  assert.equal(outcome.baselineTokens, 6_000);
  assert.ok(
    outcome.overheadTokens < 1_000,
    `固定开销应只有附件以外的系统部分: ${outcome.overheadTokens}`,
  );
  assert.ok(outcome.estimatedTokenCount > outcome.baselineTokens);
});

// ┈┈ provider usage 比例校准（2026-12-19 真机修正） ┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈

function usageTokens(input, output) {
  return {
    total: input + output,
    input,
    output,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  };
}

test("第一级触发按最近一次 provider usage 校准：本地字符估低时仍按真实占用触发", async () => {
  const { estimateToolDefinitionTokens } =
    await import("../src/compact/usage-token-calibration.js");
  const tools = [{ name: "History", description: "h", inputSchema: {} }];
  // 锚点请求的本地估算很小，真实用量按 1.45 倍给出（合理区间内）。整段历史本地估算约 6000，
  // 低于阈值 8000；按比例折算后约 8700，越过阈值。
  const previousLocal =
    estimateEntryTokenCounts([
      { message: { role: "system", content: "系统提示词" } },
      createRuntimeUserEntry("第一回合" + "p".repeat(3_000), realUserRuntimeMetadata()),
    ]).reduce((sum, count) => sum + count, 0) + estimateToolDefinitionTokens(tools);
  const entries = [
    { message: { role: "system", content: "系统提示词" } },
    createRuntimeUserEntry("第一回合" + "p".repeat(3_000), realUserRuntimeMetadata()),
    createRuntimeAssistantEntry(
      "先看文件",
      undefined,
      undefined,
      undefined,
      usageTokens(Math.round(previousLocal * 1.45), 150),
    ),
    createRuntimeUserEntry("第二回合", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("", [{ id: "t1", name: "Read", input: {} }]),
    createRuntimeToolResultEntry("t1", "Read", "x".repeat(15_000), false),
    createRuntimeUserEntry("第三回合", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("", [{ id: "t2", name: "Read", input: {} }]),
    createRuntimeToolResultEntry("t2", "Read", "ok", false),
  ];
  const config = {
    enabled: true,
    thresholdTokens: 8_000,
    protectedMessages: 3,
    fieldCapChars: CAP,
    minTokenSavings: 1,
  };
  const calibrated = maybeLocalMicrocompactRuntimeEntries({ config, entries, tools });
  assert.equal(calibrated.decision.reason, "applied");
  assert.equal(calibrated.decision.trigger, MicrocompactTrigger.TokenPressure);
  assert.ok(calibrated.payload.preMicrocompactTokenCount >= 8_000);
  // 不传 tools 时不做校准，退回纯本地估算，本地估算低于阈值。
  const localOnly = maybeLocalMicrocompactRuntimeEntries({ config, entries });
  assert.equal(localOnly.decision.reason, "not_triggered");
});

test("第二级按 usage 校准后的占用整回合裁剪", () => {
  const entries = runtimeTurns(8);
  const localTotal = estimateEntryTokenCounts(entries).reduce((sum, count) => sum + count, 0);
  const baselineTokens = localTotal + 10;
  const localOnly = dropOldestTurnsForRequest({
    entries,
    baselineTokens,
    protectedMessages: 9,
  });
  assert.equal(localOnly.droppedTurnCount, 0, "未校准的本地估算未超初始阈值");
  const calibrated = dropOldestTurnsForRequest({
    entries,
    baselineTokens,
    protectedMessages: 9,
    tokenCalibration: { scale: 1.5, fixedLocalTokens: 0 },
  });
  assert.equal(calibrated.preTokenCount, Math.ceil(localTotal * 1.5));
  assert.ok(calibrated.droppedTurnCount > 0, "按 provider 比例折算后需要砍回合");
  assert.ok(calibrated.postTokenCount <= baselineTokens);
  const withFixed = dropOldestTurnsForRequest({
    entries,
    baselineTokens,
    protectedMessages: 9,
    tokenCalibration: { scale: 1.5, fixedLocalTokens: 500 },
  });
  assert.equal(withFixed.preTokenCount, Math.ceil((localTotal + 500) * 1.5));
});

test("usage 校准比例 = 最近请求 provider inputTokens / 该请求投影消息与工具定义的本地估算", async () => {
  const { estimateToolDefinitionTokens } =
    await import("../src/compact/usage-token-calibration.js");
  const entries = [
    { message: { role: "system", content: "系统" } },
    createRuntimeUserEntry("问题", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("答", undefined, undefined, undefined, usageTokens(1_000, 20)),
  ];
  const tools = [{ name: "Read", description: "读取", inputSchema: {} }];
  const toolDefinitionLocalTokens = estimateToolDefinitionTokens(tools);
  const previousLocal =
    estimateEntryTokenCounts(entries.slice(0, 2)).reduce((sum, count) => sum + count, 0) +
    toolDefinitionLocalTokens;
  // 真实用量取本地估算的 0.8 倍：落在合理区间内，比例才会被采用。
  const anchoredInput = Math.round(previousLocal * 0.8);
  const anchored = [
    entries[0],
    entries[1],
    createRuntimeAssistantEntry(
      "答",
      undefined,
      undefined,
      undefined,
      usageTokens(anchoredInput, 20),
    ),
  ];
  const { tokenCounts, calibration } = estimateEntryTokenCountsWithUsage(
    anchored,
    false,
    toolDefinitionLocalTokens,
  );
  assert.ok(calibration);
  assert.equal(calibration.scale, anchoredInput / previousLocal);
  assert.equal(calibration.fixedLocalTokens, toolDefinitionLocalTokens);
  assert.equal(tokenCounts.length, entries.length);
});

test("压缩改写历史后清掉旧 assistant 的 usage 锚点，避免用旧前缀比例继续触发", async () => {
  const entries = [
    createRuntimeUserEntry("第一回合", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry(
      "",
      [{ id: "t1", name: "Read", input: {} }],
      undefined,
      undefined,
      usageTokens(12_000, 100),
    ),
    createRuntimeToolResultEntry("t1", "Read", BIG, false),
    createRuntimeUserEntry("第二回合", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("完成"),
  ];
  const runtime = compactionRuntime({ protectedMessages: 2, fieldCapChars: CAP }, entries);
  const result = await runProgrammaticCompaction(runtime, {
    events: runtime.events,
    forcedTrigger: "manual",
    model: { properties: { contextWindow: 1_000_000 } },
    traceContext: { traceId: "t", turnId: "u" },
  });
  assert.equal(result.applied, true);
  assert.equal(result.removedToolCallCount, 1, "步骤 1/2 合并后旧工具记录整对移除");
  for (const entry of runtime.messageHistory.entries) {
    if (entry.message?.role === "assistant" && entry.tokens) {
      assert.equal(entry.tokens.input, 0, "写回后的 assistant usage 锚点应清零");
    }
  }
});

test("子代理运行时继承父会话的压缩配置：阈值按用户设置，而不是默认的 65%", async () => {
  const { resolveChildContextCompression } = await import("../src/runtime/methods/subagent.js");
  const { resolveContextCompression } =
    await import("../src/compact/context-compression-policy.js");
  const parent = {
    contextCompression: {
      enabled: true,
      compressThreshold: { value: 30, unit: "percent" },
      baselineThreshold: { value: 10, unit: "percent" },
      protectedMessages: 20,
      agentSummaryEnabled: true,
      agentSummaryAggregateTokens: 5_000,
    },
  };
  const child = resolveChildContextCompression(parent);
  assert.deepEqual(child, parent.contextCompression);
  assert.equal(child.agentSummaryEnabled, true);
  assert.equal(child.agentSummaryAggregateTokens, 5_000);
  // 独立副本：子运行时解析配置不会改写父会话的配置对象。
  assert.notEqual(child, parent.contextCompression);
  assert.notEqual(child.compressThreshold, parent.contextCompression.compressThreshold);
  const childThresholds = resolveContextCompression(child, 1_000_000);
  assert.equal(childThresholds.compressTokens, 300_000, "子代理按 30% 触发");
  assert.equal(childThresholds.baselineTokens, 100_000, "子代理按 10% 作初始阈值");
  assert.equal(
    resolveContextCompression(undefined, 1_000_000).compressTokens,
    650_000,
    "不带配置时是默认的 65%",
  );
  // 父会话没有配置项时子代理也不带，沿用默认值。
  assert.equal(resolveChildContextCompression({}), undefined);
});

// ┈┈ 五级流水线（步骤 1–4 与统一保护区）┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈

test("统一保护区：只计原始对话消息，附件与合成消息跳过，跨区工具组整体保护", () => {
  const entries = [
    { kind: "attachment", content: "prefix", metadata: { source: "context_prefix" } },
    createRuntimeUserEntry("u1", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("", [{ id: "c1", name: "Read", input: {} }]),
    createRuntimeToolResultEntry("c1", "Read", "ok", false),
    createRuntimeUserEntry("summary", { source: "legacy_synthetic" }),
    createRuntimeUserEntry("u2", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("", [{ id: "c2", name: "Read", input: {} }]),
    createRuntimeToolResultEntry("c2", "Read", "ok", false),
  ];
  // 可计数下标：1,2,3,5,6,7；最近 2 条从 assistant c2 开始。
  assert.equal(resolveProtectedEntryStartIndex(entries, 2), 6);
  // 最近 1 条只包含 tool 结果，向前扩展到同一工具组的 assistant。
  assert.equal(resolveProtectedEntryStartIndex(entries, 1), 6);
  assert.equal(resolveProtectedEntryStartIndex(entries, 0), entries.length);
});

test("步骤1：保护区外 reasoning 整块移除、保护区内保留；工具输入与结果同时截断并可清掉空 assistant", () => {
  const entries = [
    createRuntimeUserEntry("第一问", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry(
      "答案一",
      [{ id: "t1", name: "Read", input: { content: BIG } }],
      [{ type: "reasoning", text: "secret", providerOptions: { p: { k: 1 } } }],
    ),
    createRuntimeToolResultEntry("t1", "Read", BIG, false),
    createRuntimeUserEntry("第二问", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("答案二", undefined, [
      { type: "reasoning", text: "keep", providerOptions: { p: { k: 2 } } },
    ]),
  ];
  const result = maybeLocalMicrocompactRuntimeEntries({
    config: {
      enabled: true,
      force: true,
      forcedTrigger: "manual",
      fieldCapChars: CAP,
      protectedMessages: 2,
      minTokenSavings: 1,
    },
    entries,
  });
  assert.ok(result.payload, "reasoning 移除或工具截断应产生边界");
  assert.equal(result.payload.clearedMessageCount, 1);
  const assistant1 = result.entries[1];
  assert.equal(Array.isArray(assistant1.message.content), true);
  assert.equal(
    assistant1.message.content.some((block) => block.type === "reasoning"),
    false,
    "保护区外 reasoning 被移除",
  );
  assert.equal(assistant1.message.toolCalls[0].input.content.length < BIG.length + CAP, true);
  assert.ok(assistant1.message.toolCalls[0].input.content.includes("已截断"));
  assert.ok(result.entries[2].message.content.length < BIG.length, "对应工具结果也截断");
  const assistant2 = result.entries[4];
  assert.equal(
    assistant2.message.content.some((block) => block.type === "reasoning"),
    true,
    "保护区内 reasoning 原样保留",
  );

  // 只有 reasoning 的旧 assistant 被移除后不能留下空消息；只有 reasoning 也算有节省可应用。
  const reasoningOnly = [
    createRuntimeUserEntry("旧问", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("", undefined, [{ type: "reasoning", text: "old reasoning" }]),
    createRuntimeUserEntry("新问", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("新答"),
  ];
  const onlyReasoning = maybeLocalMicrocompactRuntimeEntries({
    config: {
      enabled: true,
      force: true,
      forcedTrigger: "manual",
      fieldCapChars: CAP,
      protectedMessages: 2,
      minTokenSavings: 1,
    },
    entries: reasoningOnly,
  });
  assert.ok(onlyReasoning.payload);
  assert.equal(onlyReasoning.entries.length, 3, "空 assistant 被移除");
  assert.equal(onlyReasoning.payload.clearedMessageCount, 0);
});

test("步骤2：成对移除旧工具调用/结果并插入一条占位，保护区与跨区工具组保留且幂等", () => {
  const entries = [
    { kind: "attachment", content: "prefix", metadata: { source: "context_prefix" } },
    createRuntimeUserEntry("u1", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("", [{ id: "c1", name: "Read", input: { p: 1 } }]),
    createRuntimeToolResultEntry("c1", "Read", "结果一", false),
    createRuntimeUserEntry("u2", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("", [{ id: "c2", name: "Read", input: { p: 2 } }]),
    createRuntimeToolResultEntry("c2", "Read", "结果二", false),
  ];
  const removed = removeOldToolEntries({ entries, protectedMessages: 2, hasHistoryTool: true });
  assert.equal(removed.changed, true);
  assert.equal(removed.removedToolCallCount, 1);
  assert.equal(
    removed.entries.some(
      (entry) =>
        entry.message?.role === "assistant" && entry.message.toolCalls?.some((c) => c.id === "c1"),
    ),
    false,
  );
  assert.equal(
    removed.entries.some(
      (entry) => entry.message?.role === "tool" && entry.message.toolCallId === "c1",
    ),
    false,
  );
  const placeholders = removed.entries.filter(
    (entry) => entry.kind === "attachment" && entry.metadata?.source === "context_compression",
  );
  assert.equal(placeholders.length, 1);
  assert.equal(placeholders[0].content, OLD_TOOLS_REMOVED_NOTICE);
  assert.ok(removed.entries.some((entry) => entry.message?.toolCalls?.some((c) => c.id === "c2")));
  assert.ok(
    removed.entries.some(
      (entry) => entry.message?.role === "tool" && entry.message.toolCallId === "c2",
    ),
  );

  const noHistory = removeOldToolEntries({ entries, protectedMessages: 2, hasHistoryTool: false });
  assert.ok(
    noHistory.entries.some(
      (entry) =>
        entry.kind === "attachment" && entry.content === OLD_TOOLS_REMOVED_NOTICE_WITHOUT_HISTORY,
    ),
  );

  // 保护区只落在工具结果上时向前扩展到 assistant，整组保留。
  const crossing = removeOldToolEntries({ entries, protectedMessages: 1, hasHistoryTool: true });
  assert.ok(crossing.entries.some((entry) => entry.message?.toolCalls?.some((c) => c.id === "c2")));
  assert.ok(
    crossing.entries.some(
      (entry) => entry.message?.role === "tool" && entry.message.toolCallId === "c2",
    ),
  );

  const again = removeOldToolEntries({
    entries: removed.entries,
    protectedMessages: 2,
    hasHistoryTool: true,
  });
  assert.equal(again.changed, false);
  assert.equal(again.entries.length, removed.entries.length);
  assert.equal(
    again.entries.filter(
      (entry) => entry.kind === "attachment" && entry.metadata?.source === "context_compression",
    ).length,
    1,
    "幂等：不重复插入占位",
  );
});

test("步骤3：单条文本截断保留非文本块与顺序，标记含原长与 History 路径，且幂等", () => {
  const entry = createRuntimeUserEntry(
    [
      { type: "text", text: "a".repeat(300) },
      { type: "image", data: "data:image/png;base64,xxx" },
      { type: "text", text: "tail" },
    ],
    realUserRuntimeMetadata(),
  );
  const truncated = truncateMessageText({
    entry,
    capChars: 100,
    hasHistoryTool: true,
    historyPath: "/sessions/s/messages/0001.user.md",
  });
  assert.equal(truncated.changed, true);
  assert.equal(truncated.originalLength, 304);
  const blocks = truncated.entry.message.content;
  assert.equal(blocks.length, 2, "文本合并为一个块，非文本块保留");
  assert.equal(blocks[0].type, "text");
  assert.ok(blocks[0].text.startsWith("a".repeat(100)));
  assert.ok(blocks[0].text.includes(MESSAGE_TEXT_TRUNCATION_MARK));
  assert.ok(blocks[0].text.includes("原长 304 字符"));
  assert.ok(blocks[0].text.includes("/sessions/s/messages/0001.user.md"));
  assert.equal(blocks[1].type, "image");
  assert.equal(blocks[1].data, "data:image/png;base64,xxx");

  const again = truncateMessageText({
    entry: truncated.entry,
    capChars: 100,
    hasHistoryTool: true,
    historyPath: "/sessions/s/messages/0001.user.md",
  });
  assert.equal(again.changed, false);

  const withoutHistory = truncateMessageText({
    entry: createRuntimeUserEntry("x".repeat(300), realUserRuntimeMetadata()),
    capChars: 50,
    hasHistoryTool: false,
  });
  assert.equal(withoutHistory.changed, true);
  assert.ok(withoutHistory.entry.message.content.includes("更多内容不在上下文中"));
});

test("步骤3：正文里提到截断标记不等于已截断，只有以截断后缀结尾才跳过", () => {
  const quoted = `讨论压缩功能：截断后会追加 ${MESSAGE_TEXT_TRUNCATION_MARK}：原长 300 字符，更多内容请使用 History 工具读取 /sessions/s/messages/0001.user.md]\n${"y".repeat(300)}`;
  const entry = createRuntimeUserEntry(quoted, realUserRuntimeMetadata());
  assert.equal(isMessageTextTruncatable(entry, 100), true, "原文提到标记仍应可截断");
  const truncated = truncateMessageText({
    entry,
    capChars: 100,
    hasHistoryTool: true,
    historyPath: "/sessions/s/messages/0002.user.md",
  });
  assert.equal(truncated.changed, true);
  assert.equal(isMessageTextTruncatable(truncated.entry, 100), false, "截断后不再重复截断");
});

test("流水线步骤3：从最早到最新逐条截断，达到初始阈值后不再动较新消息", async () => {
  const entries = [
    createRuntimeUserEntry("x".repeat(500), realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("x".repeat(500)),
    createRuntimeUserEntry("u2", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("a2"),
  ];
  const runtime = compactionRuntime({ protectedMessages: 2, fieldCapChars: 200 }, entries);
  const result = await runProgrammaticCompaction(runtime, {
    events: runtime.events,
    forcedTrigger: "manual",
    // 窗口 1,000：压缩阈值 650、初始阈值 300；初始估算约 336。
    model: { properties: { contextWindow: 1_000 } },
    traceContext: { traceId: "t", turnId: "u" },
  });
  assert.equal(result.applied, true);
  assert.equal(result.textTruncatedCount, 1, "截断最早一条后已降到初始阈值，不再动下一条");
  assert.match(result.displayText, /截断 1 条旧消息文本/);
  const history = runtime.messageHistory.entries;
  assert.ok(history[0].message.content.includes(MESSAGE_TEXT_TRUNCATION_MARK));
  assert.equal(history[1].message.content, "x".repeat(500), "较新的 assistant 未动");
  assert.equal(history[2].message.content, "u2", "保护区内未动");
  assert.equal(history[3].message.content, "a2");
});

test("自动路径闲置触发只做合并后的步骤 1：移除旧工具记录与推理，不截文本、不调用模型", async () => {
  const entries = [
    createRuntimeUserEntry("u1", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry(
      "",
      [{ id: "c1", name: "Read", input: { content: BIG } }],
      [{ type: "reasoning", text: "old thought" }],
    ),
    createRuntimeToolResultEntry("c1", "Read", BIG, false),
    createRuntimeUserEntry("u2", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("done"),
  ];
  const runtime = compactionRuntime({ protectedMessages: 2, fieldCapChars: CAP }, entries);
  runtime.lastAssistantCompletedAtMs = Date.now() - 61 * 60_000;
  const events = [];
  const context = {
    events,
    turnTraceContext: { traceId: "t", turnId: "u" },
    // 窗口足够大，让占用低于压缩阈值；本用例只验证闲置触发路径。
    model: { properties: { contextWindow: 20_000, supportsMidConversationSystem: false } },
    modelStepIndex: 0,
    phase: "mid_turn",
    turnRequestState: { entries: runtime.messageHistory.entries, outputTokenContinuationCount: 0 },
  };
  const applied = await microcompactIfNeeded.call(
    runtime,
    { traceId: "t", turnId: "u" },
    events,
    undefined,
    context,
  );
  assert.equal(applied, true, "成对移除与 reasoning 移除都算步骤 1 生效");
  const history = runtime.messageHistory.entries;
  assert.equal(
    history.some((entry) => entry.message?.toolCalls?.some((call) => call.id === "c1")),
    false,
    "闲置触发也成对移除保护区外的旧工具调用",
  );
  assert.equal(
    history.some((entry) => entry.message?.role === "tool" && entry.message.toolCallId === "c1"),
    false,
    "对应的工具结果一并移除",
  );
  assert.ok(
    history.some(
      (entry) => entry.kind === "attachment" && entry.content === OLD_TOOLS_REMOVED_NOTICE,
    ),
    "原位留下占位",
  );
  assert.equal(
    history.some((entry) =>
      Array.isArray(entry.message?.content)
        ? entry.message.content.some((block) => block.type === "reasoning")
        : false,
    ),
    false,
    "保护区外的 reasoning 被移除",
  );
  assert.equal(history.find((entry) => entry.message?.content === "u1").message.content, "u1");
});

test("T-V21 步骤 1/2 合并：占用未超初始阈值也成对移除，占位幂等，文案不输出计数为 0 的截断", async () => {
  const entries = [
    createRuntimeUserEntry("u1", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("", [{ id: "c1", name: "Read", input: { content: BIG } }]),
    createRuntimeToolResultEntry("c1", "Read", BIG, false),
    createRuntimeUserEntry("u2", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("done"),
  ];
  const runtime = compactionRuntime({ protectedMessages: 2, fieldCapChars: CAP }, entries);
  const options = {
    events: runtime.events,
    forcedTrigger: "manual",
    // 窗口 1,000,000：移除前后的占用都远低于初始阈值，合并前这一步不会执行。
    model: { properties: { contextWindow: 1_000_000 } },
    traceContext: { traceId: "t", turnId: "u" },
  };
  const first = await runProgrammaticCompaction(runtime, options);
  assert.equal(first.applied, true);
  assert.equal(first.removedToolCallCount, 1);
  assert.equal(first.truncatedResultCount, 0);
  assert.doesNotMatch(first.displayText, /已截断 0 处/);
  const history = runtime.messageHistory.entries;
  const placeholders = () =>
    history.filter(
      (entry) => entry.kind === "attachment" && entry.content === OLD_TOOLS_REMOVED_NOTICE,
    );
  assert.equal(placeholders().length, 1);
  assert.equal(
    history.some((entry) => entry.message?.toolCalls?.some((call) => call.id === "c1")),
    false,
  );

  const second = await runProgrammaticCompaction(runtime, options);
  assert.equal(second.removedToolCallCount, 0, "重复执行不再有可移除的工具记录");
  assert.equal(placeholders().length, 1, "占位幂等");
});

test("T-V21 步骤 1/2 合并：只有成对移除生效时 level1Applied 也为真", async () => {
  // 工具入参与结果都很短、没有 reasoning：合并前步骤 1 没有任何改动，返回 false。
  const entries = [
    createRuntimeUserEntry("u1", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("", [{ id: "c1", name: "Read", input: { path: "a.ts" } }]),
    createRuntimeToolResultEntry("c1", "Read", "ok", false),
    createRuntimeUserEntry("u2", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("done"),
  ];
  const runtime = compactionRuntime({ protectedMessages: 2, fieldCapChars: CAP }, entries);
  const events = [];
  const context = {
    events,
    turnTraceContext: { traceId: "t", turnId: "u" },
    force: true,
    forcedTrigger: "manual",
    model: { properties: { contextWindow: 1_000_000, supportsMidConversationSystem: false } },
    modelStepIndex: 0,
    phase: "standalone_turn",
    turnRequestState: { entries: runtime.messageHistory.entries, outputTokenContinuationCount: 0 },
  };
  const applied = await microcompactIfNeeded.call(
    runtime,
    { traceId: "t", turnId: "u" },
    events,
    undefined,
    context,
  );
  assert.equal(applied, true);
  assert.equal(
    runtime.messageHistory.entries.some(
      (entry) => entry.message?.role === "tool" && entry.message.toolCallId === "c1",
    ),
    false,
  );
});

test("History 消息路径 helper 按活跃分支可见序号生成 canonical 路径", async () => {
  const now = Date.now();
  const sessionId = "sess_path";
  const mk = (index, role, text) => ({
    info: {
      id: `msg_${index}`,
      sessionID: sessionId,
      role,
      time: { created: now + index },
    },
    parts: [
      { id: `p_${index}`, sessionID: sessionId, messageID: `msg_${index}`, type: "text", text },
    ],
  });
  const persisted = [mk(1, "user", "问题"), mk(2, "assistant", "回答")];
  const paths = await resolveHistoryMessagePaths({
    sessionStore: {
      listSessions: async () => [{ id: sessionId, time: { updated: now } }],
      messages: async () => persisted,
    },
    sessionId,
    messageIds: ["msg_1", "msg_2"],
  });
  assert.equal(paths.get("msg_1"), `/sessions/${sessionId}/messages/0001.user.md`);
  assert.equal(paths.get("msg_2"), `/sessions/${sessionId}/messages/0002.assistant.md`);

  // 带 revert 的会话没有稳定活跃分支，返回无路径变体。
  const reverted = await resolveHistoryMessagePaths({
    sessionStore: {
      listSessions: async () => [
        { id: sessionId, time: { updated: now }, revert: { messageID: "msg_2" } },
      ],
      messages: async () => persisted,
    },
    sessionId,
    messageIds: ["msg_1", "msg_2"],
  });
  assert.equal(reverted.size, 0);
  // 会话不在树中时静默返回空映射。
  const missing = await resolveHistoryMessagePaths({
    sessionStore: {
      listSessions: async () => [],
      messages: async () => persisted,
    },
    sessionId,
    messageIds: ["msg_1"],
  });
  assert.equal(missing.size, 0);
});

test("步骤4 批次规划：贪心装满，单条超限也独立成批", () => {
  const candidates = [
    { index: 0, role: "user", text: "a", tokens: 6_000 },
    { index: 1, role: "assistant", text: "b", tokens: 4_000 },
    { index: 2, role: "user", text: "c", tokens: 12_000 },
    { index: 3, role: "assistant", text: "d", tokens: 1_000 },
  ];
  const batches = planAgentSummaryBatches(candidates, 10_000);
  assert.deepEqual(
    batches.map((batch) => batch.candidates.map((candidate) => candidate.index)),
    [[0, 1], [2], [3]],
  );
});

test("步骤4 候选 token 按 usage 校准 scale 折算，且不叠加固定开销", () => {
  const entries = [
    createRuntimeUserEntry("a".repeat(300), realUserRuntimeMetadata(), "m1"),
    createRuntimeUserEntry("b".repeat(300), realUserRuntimeMetadata(), "m2"),
  ];
  const raw = collectAgentSummaryCandidates(entries, 0);
  assert.equal(raw.length, 2);
  assert.equal(raw[0].tokens, 100);
  const calibrated = collectAgentSummaryCandidates(entries, 0, {
    scale: 2,
    fixedLocalTokens: 500,
  });
  assert.deepEqual(
    calibrated.map((candidate) => candidate.tokens),
    [200, 200],
  );
  assert.equal(planAgentSummaryBatches(raw, 250).length, 1, "未校准时两条 100 token 可合并一批");
  assert.equal(
    planAgentSummaryBatches(calibrated, 250).length,
    2,
    "校准后每条 200 token，必须拆成两批",
  );
});

async function priorSummaryFixture(withNewMessages = true) {
  const now = Date.now();
  const sessionId = "sess_summary_repeat";
  const summaryMessage = {
    info: {
      id: "msg_s",
      sessionID: sessionId,
      role: "user",
      time: { created: now },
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
        id: "prt_s_text",
        sessionID: sessionId,
        messageID: "msg_s",
        type: "text",
        text: "旧摘要内容",
        synthetic: true,
      },
      {
        id: "prt_s_cmp",
        sessionID: sessionId,
        messageID: "msg_s",
        type: "compaction",
      },
    ],
  };
  const mk = (id, role, text, created) => ({
    info: { id, sessionID: sessionId, role, time: { created } },
    parts: [{ id: `prt_${id}`, sessionID: sessionId, messageID: id, type: "text", text }],
  });
  const persisted = withNewMessages
    ? [
        summaryMessage,
        mk("msg_3", "user", "新问题", now + 1),
        mk("msg_4", "assistant", "新回答", now + 2),
        mk("msg_5", "user", "最近问题", now + 3),
      ]
    : [summaryMessage, mk("msg_5", "user", "最近问题", now + 1)];

  const { MessageHistoryImpl } = await import("../src/agent/message-history.js");
  const { hydrateMessageHistoryFromSession } =
    await import("../src/agent/session-history-hydrator.js");
  const history = new MessageHistoryImpl();
  await hydrateMessageHistoryFromSession({
    artifactStore: undefined,
    history,
    messages: persisted,
  });
  const runtime = compactionRuntime({ protectedMessages: 1 }, []);
  runtime.messageHistory = history;
  runtime.sessionId = sessionId;
  runtime.sessionStore = {
    getSession: async () => ({ id: sessionId, revert: undefined }),
    messages: async () => [...persisted],
    removeMessage: async ({ messageID }) => {
      const index = persisted.findIndex((message) => message.info.id === messageID);
      if (index >= 0) persisted.splice(index, 1);
    },
    persistMessage: async (message) => {
      persisted.push({ info: message, parts: [] });
    },
    persistPart: async (part) => {
      persisted.find((message) => message.info.id === part.messageID)?.parts.push(part);
    },
  };
  runtime.artifactStore = undefined;
  runtime.readFileState = { clear() {} };
  runtime.clearDeferredHistoryHydration = () => {};
  runtime.persistMessage = runtime.sessionStore.persistMessage;
  runtime.persistPart = runtime.sessionStore.persistPart;
  runtime.getTools = () => [{ name: "History" }];
  runtime.getSessionModelSelection = () => ({ providerId: "p", modelId: "m" });
  runtime.config = { ...runtime.config, agentName: "test-agent", taskType: "interactive" };
  const requested = [];
  const summaryModel = {
    providerId: "p",
    modelId: "m",
    properties: { contextWindow: 100_000, supportsMidConversationSystem: false },
    options: {},
    optionSpecs: {},
    generateText: async (request) => {
      requested.push(request);
      return {
        finishReason: "stop",
        text: "新摘要正文",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      };
    },
    streamText: () => {
      throw new Error("stream unavailable");
    },
  };
  return { runtime, persisted, history, requested, summaryModel, sessionId };
}

test("步骤4 二次总结：旧摘要作为 prior_summary 与新消息合并进新摘要并替换旧边界", async () => {
  const { runtime, persisted, history, requested, summaryModel } = await priorSummaryFixture();
  const summaryEntry = history
    .borrowReadOnlyRuntimeEntries()
    .find((entry) => entry.metadata?.source === "compact_summary");
  assert.ok(summaryEntry, "水合后的摘要消息带 compact_summary 来源标记");
  const events = [];
  const outcome = await runAgentSummary(runtime, {
    entries: history.borrowReadOnlyRuntimeEntries(),
    events,
    model: { properties: { contextWindow: 100_000 } },
    tools: [{ name: "History" }],
    protectedMessages: 1,
    baselineTokens: 80,
    preTokenCount: 300,
    aggregateTokens: 50_000,
    trigger: CompactTrigger.Manual,
    phase: CompactPhase.StandaloneTurn,
    compactReason: CompactReason.UserRequested,
    traceContext: { traceId: "t", turnId: "u" },
    summaryModel,
  });
  assert.equal(outcome.status, "applied");
  assert.equal(outcome.batchesPlanned, 1);
  assert.equal(outcome.summarizedMessageCount, 3, "旧摘要 + 两条新原始消息");
  assert.equal(requested.length, 1);
  const content = String(requested[0].messages[1].content);
  assert.ok(content.includes("kind=prior_summary"), "旧摘要带 prior_summary 标记");
  assert.ok(content.includes("旧摘要内容"), "旧摘要进入新一轮总结请求");
  assert.ok(content.includes("新问题") && content.includes("新回答"), "新原始消息同批进入");
  assert.equal(content.split("旧摘要内容").length - 1, 1, "旧摘要只出现一次，不重复总结");
  const boundaryMessage = persisted.find((message) => message.info.id === outcome.summaryMessageId);
  const compactionPart = boundaryMessage.parts.find((part) => part.type === "compaction");
  assert.equal(compactionPart.compactBoundary.lastSummarizedMessageId, "msg_4");
  assert.equal(compactionPart.compactBoundary.preservedSegment.headMessageId, "msg_5");
  assert.equal(compactionPart.compactBoundary.preservedSegment.tailMessageId, "msg_5");
  const afterEntries = runtime.messageHistory.borrowReadOnlyRuntimeEntries();
  assert.ok(
    afterEntries.some(
      (entry) =>
        entry.metadata?.source === "compact_summary" &&
        String(entry.message?.content ?? "").includes("新摘要正文"),
    ),
    "新摘要成为唯一活跃摘要",
  );
  assert.ok(
    !afterEntries.some((entry) => String(entry.message?.content ?? "").includes("旧摘要内容")),
    "旧摘要消息被新边界替换，不留下死摘要",
  );
  assert.ok(afterEntries.some((entry) => entry.sourceMessageId === "msg_5"));
});

test("步骤4 二次总结：旧摘要单批达到基线时保留全部活跃原始消息", async () => {
  const { runtime, persisted, history, requested, summaryModel } = await priorSummaryFixture();
  const outcome = await runAgentSummary(runtime, {
    entries: history.borrowReadOnlyRuntimeEntries(),
    events: [],
    model: { properties: { contextWindow: 100_000 } },
    tools: [{ name: "History" }],
    protectedMessages: 1,
    baselineTokens: 80,
    preTokenCount: 300,
    aggregateTokens: 5,
    trigger: CompactTrigger.Manual,
    phase: CompactPhase.StandaloneTurn,
    compactReason: CompactReason.UserRequested,
    traceContext: { traceId: "t", turnId: "u" },
    summaryModel,
  });
  assert.equal(outcome.status, "applied");
  assert.equal(outcome.batchesProcessed, 1);
  assert.equal(outcome.summarizedMessageCount, 1, "只处理旧摘要一批");
  assert.equal(requested.length, 1);
  const boundaryMessage = persisted.find((message) => message.info.id === outcome.summaryMessageId);
  const compactionPart = boundaryMessage.parts.find((part) => part.type === "compaction");
  assert.equal(compactionPart.compactBoundary.lastSummarizedMessageId, undefined);
  assert.equal(compactionPart.compactBoundary.preservedSegment.headMessageId, "msg_3");
  assert.equal(compactionPart.compactBoundary.preservedSegment.tailMessageId, "msg_5");
  const afterEntries = runtime.messageHistory.borrowReadOnlyRuntimeEntries();
  assert.ok(afterEntries.some((entry) => entry.sourceMessageId === "msg_3"));
  assert.ok(afterEntries.some((entry) => entry.sourceMessageId === "msg_4"));
  assert.ok(afterEntries.some((entry) => entry.sourceMessageId === "msg_5"));
  assert.ok(
    !afterEntries.some((entry) => String(entry.message?.content ?? "").includes("旧摘要内容")),
  );
});

test("步骤4：只有旧摘要而没有新的原始候选时跳过，不重复生成摘要", async () => {
  const { runtime, persisted, history, requested, summaryModel } = await priorSummaryFixture(false);
  const outcome = await runAgentSummary(runtime, {
    entries: history.borrowReadOnlyRuntimeEntries(),
    events: [],
    model: { properties: { contextWindow: 100_000 } },
    tools: [{ name: "History" }],
    protectedMessages: 1,
    baselineTokens: 80,
    preTokenCount: 300,
    aggregateTokens: 50_000,
    trigger: CompactTrigger.Manual,
    phase: CompactPhase.StandaloneTurn,
    compactReason: CompactReason.UserRequested,
    traceContext: { traceId: "t", turnId: "u" },
    summaryModel,
  });
  assert.equal(outcome.status, "skipped");
  assert.equal(outcome.reason, "no_new_candidates");
  assert.equal(requested.length, 0, "不发起模型请求");
  assert.equal(persisted.length, 2, "不落新摘要边界");
});

async function summaryFixture() {
  const now = Date.now();
  const sessionId = "sess_summary";
  const mk = (index, role, text) => ({
    info: {
      id: `msg_${index}`,
      sessionID: sessionId,
      role,
      time: { created: now + index },
    },
    parts: [
      { id: `prt_${index}`, sessionID: sessionId, messageID: `msg_${index}`, type: "text", text },
    ],
  });
  const persisted = [
    mk(1, "user", "第一问 " + "x".repeat(400)),
    mk(2, "assistant", "第一答 " + "x".repeat(400)),
    mk(3, "user", "第二问"),
    mk(4, "assistant", "第二答"),
  ];
  const entries = [
    createRuntimeUserEntry("第一问 " + "x".repeat(400), realUserRuntimeMetadata(), "msg_1"),
    createRuntimeAssistantEntry(
      "第一答 " + "x".repeat(400),
      undefined,
      undefined,
      undefined,
      undefined,
      "msg_2",
    ),
    createRuntimeUserEntry("第二问", realUserRuntimeMetadata(), "msg_3"),
    createRuntimeAssistantEntry("第二答", undefined, undefined, undefined, undefined, "msg_4"),
  ];
  const runtime = compactionRuntime({ protectedMessages: 2 }, []);
  const { MessageHistoryImpl } = await import("../src/agent/message-history.js");
  const impl = new MessageHistoryImpl();
  impl.addEntries(entries);
  runtime.messageHistory = impl;
  runtime.sessionId = sessionId;
  runtime.sessionStore = {
    getSession: async () => ({ id: sessionId, revert: undefined }),
    messages: async () => [...persisted],
    removeMessage: async ({ messageID }) => {
      const index = persisted.findIndex((message) => message.info.id === messageID);
      if (index >= 0) persisted.splice(index, 1);
    },
    persistMessage: async (message) => {
      persisted.push({ info: message, parts: [] });
    },
    persistPart: async (part) => {
      persisted.find((message) => message.info.id === part.messageID)?.parts.push(part);
    },
  };
  runtime.artifactStore = undefined;
  runtime.readFileState = { clear() {} };
  runtime.clearDeferredHistoryHydration = () => {};
  runtime.persistMessage = runtime.sessionStore.persistMessage;
  runtime.persistPart = runtime.sessionStore.persistPart;
  runtime.getTools = () => [{ name: "History" }];
  runtime.getSessionModelSelection = () => ({ providerId: "p", modelId: "m" });
  runtime.config = {
    ...runtime.config,
    agentName: "test-agent",
    taskType: "interactive",
  };
  const requested = [];
  const summaryModel = {
    providerId: "p",
    modelId: "m",
    properties: { contextWindow: 100_000, supportsMidConversationSystem: false },
    options: {},
    optionSpecs: {},
    generateText: async (request) => {
      requested.push(request);
      return {
        finishReason: "stop",
        text: "摘要正文",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      };
    },
    streamText: () => {
      throw new Error("stream unavailable");
    },
  };
  return { runtime, persisted, entries, requested, summaryModel, sessionId };
}

test("步骤4 AGENT 总结：分批调模型、持久化 model 摘要边界并保留未总结段", async () => {
  const { runtime, persisted, entries, requested, summaryModel } = await summaryFixture();
  const events = [];
  const outcome = await runAgentSummary(runtime, {
    entries,
    events,
    model: { properties: { contextWindow: 100_000 } },
    tools: [{ name: "History" }],
    protectedMessages: 2,
    baselineTokens: 80,
    preTokenCount: 300,
    aggregateTokens: 500,
    trigger: CompactTrigger.Manual,
    phase: CompactPhase.StandaloneTurn,
    compactReason: CompactReason.UserRequested,
    traceContext: { traceId: "t", turnId: "u" },
    summaryModel,
  });
  assert.equal(outcome.status, "applied");
  assert.equal(outcome.batchesPlanned, 1);
  assert.equal(outcome.batchesProcessed, 1);
  assert.equal(outcome.summarizedMessageCount, 2);
  assert.equal(requested.length, 1, "只发起一批无工具摘要请求");
  assert.deepEqual(requested[0].tools, [], "摘要请求显式不带工具");
  assert.equal(requested[0].messages[0].role, "system");
  assert.ok(String(requested[0].messages[1].content).includes("第一问"));
  assert.ok(String(requested[0].messages[1].content).includes("role=user history=none"));
  assert.equal(persisted.length, 5, "落盘一条摘要消息");
  const boundaryMessage = persisted.find((message) => message.info.id === outcome.summaryMessageId);
  const compactionPart = boundaryMessage.parts.find((part) => part.type === "compaction");
  assert.equal(compactionPart.compactBoundary.summarySource, "model");
  assert.equal(compactionPart.compactBoundary.lastSummarizedMessageId, "msg_2");
  assert.equal(compactionPart.compactBoundary.summarizedMessageCount, 2);
  assert.equal(compactionPart.compactBoundary.preservedSegment.headMessageId, "msg_3");
  assert.equal(compactionPart.compactBoundary.preservedSegment.tailMessageId, "msg_4");
  assert.equal(compactionPart.compactBoundary.truePostCompactTokenCount !== undefined, true);
  const summaryTextPart = boundaryMessage.parts.find((part) => part.type === "text");
  assert.match(summaryTextPart.text, /### 批次 1/);
  assert.ok(events.some((event) => event.type === "compact_boundary"));
  assert.ok(runtime.messageHistory.entries.length <= 3, "按冷恢复路径重建运行历史");
});

test("步骤4 AGENT 总结：模型返回工具调用或空文本时不落边界、不改运行历史", async () => {
  const { runtime, persisted, entries, summaryModel } = await summaryFixture();
  const badModel = {
    ...summaryModel,
    generateText: async () => ({
      finishReason: "tool-calls",
      text: "",
      toolCalls: [{ id: "tc1", name: "Read", input: {} }],
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    }),
  };
  const events = [];
  const outcome = await runAgentSummary(runtime, {
    entries,
    events,
    model: { properties: { contextWindow: 100_000 } },
    tools: [{ name: "History" }],
    protectedMessages: 2,
    baselineTokens: 80,
    preTokenCount: 300,
    aggregateTokens: 500,
    trigger: CompactTrigger.Manual,
    phase: CompactPhase.StandaloneTurn,
    compactReason: CompactReason.UserRequested,
    traceContext: { traceId: "t", turnId: "u" },
    summaryModel: badModel,
  });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.reason, "summary_result_contains_tool_calls");
  assert.equal(persisted.length, 4, "失败不落摘要消息");
  assert.equal(events.length, 0);
  assert.equal(runtime.messageHistory.entries.length, 4, "运行历史不变");
});

test("步骤4 AGENT 总结：持久化摘要失败时清理已落盘消息并恢复运行历史", async () => {
  const { runtime, persisted, entries, summaryModel } = await summaryFixture();
  const originalPersistPart = runtime.persistPart;
  let partCount = 0;
  runtime.persistPart = async (part, traceContext) => {
    partCount += 1;
    if (partCount >= 2) throw new Error("disk full");
    return originalPersistPart(part, traceContext);
  };
  const events = [];
  const outcome = await runAgentSummary(runtime, {
    entries,
    events,
    model: { properties: { contextWindow: 100_000 } },
    tools: [{ name: "History" }],
    protectedMessages: 2,
    baselineTokens: 80,
    preTokenCount: 300,
    aggregateTokens: 500,
    trigger: CompactTrigger.Manual,
    phase: CompactPhase.StandaloneTurn,
    compactReason: CompactReason.UserRequested,
    traceContext: { traceId: "t", turnId: "u" },
    summaryModel,
  });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.reason, "persist_failed");
  assert.equal(persisted.length, 4, "已落盘的摘要消息被清理");
  assert.equal(events.length, 0, "不写边界事件");
  assert.equal(runtime.messageHistory.entries.length, 4, "运行历史恢复到摘要前");
});

test("策略解析与 strict schema 支持 AGENT 总结两字段，非法值回落并记问题", () => {
  const ok = resolveContextCompression(
    { agentSummaryEnabled: true, agentSummaryAggregateTokens: 5_000 },
    100_000,
  );
  assert.equal(ok.policy.agentSummaryEnabled, true);
  assert.equal(ok.policy.agentSummaryAggregateTokens, 5_000);
  assert.deepEqual(ok.issues, []);
  const bad = resolveContextCompression(
    { agentSummaryEnabled: "yes", agentSummaryAggregateTokens: 999 },
    100_000,
  );
  assert.equal(bad.policy.agentSummaryEnabled, false);
  assert.equal(bad.policy.agentSummaryAggregateTokens, 50_000);
  assert.equal(bad.issues.length, 2);
});

test("水合恢复 sourceMessageId，但合成/附件条目不携带", async () => {
  const { MessageHistoryImpl } = await import("../src/agent/message-history.js");
  const { hydrateMessageHistoryFromSession } =
    await import("../src/agent/session-history-hydrator.js");
  const now = Date.now();
  const sessionId = "sess_src";
  const persisted = [
    {
      info: {
        id: "u1",
        sessionID: sessionId,
        role: "user",
        time: { created: now },
      },
      parts: [{ id: "p1", sessionID: sessionId, messageID: "u1", type: "text", text: "真实问题" }],
    },
    {
      info: {
        id: "a1",
        sessionID: sessionId,
        role: "assistant",
        time: { created: now + 1 },
      },
      parts: [{ id: "p2", sessionID: sessionId, messageID: "a1", type: "text", text: "真实回答" }],
    },
  ];
  const history = new MessageHistoryImpl();
  await hydrateMessageHistoryFromSession({
    artifactStore: undefined,
    history,
    messages: persisted,
  });
  const entries = history.borrowReadOnlyRuntimeEntries();
  const userEntry = entries.find((entry) => entry.message?.role === "user");
  const assistantEntry = entries.find((entry) => entry.message?.role === "assistant");
  assert.equal(userEntry.sourceMessageId, "u1");
  assert.equal(assistantEntry.sourceMessageId, "a1");
});

test("流水线步骤4：开启 AGENT 总结时在步骤3后执行并停止，不再进入步骤5", async () => {
  const { runtime, persisted, entries, requested, summaryModel } = await summaryFixture();
  const events = [];
  const compression = resolveContextCompression(
    {
      compressThreshold: { value: 65, unit: "percent" },
      baselineThreshold: { value: 20, unit: "percent" },
      protectedMessages: 2,
      fieldCapChars: 2_000,
      agentSummaryEnabled: true,
      agentSummaryAggregateTokens: 1_000,
    },
    1_000,
  );
  const result = await runCompactionPipeline({
    runtime,
    entries,
    events,
    model: { properties: { contextWindow: 1_000, supportsMidConversationSystem: false } },
    traceContext: { traceId: "t", turnId: "u" },
    tools: [{ name: "History" }],
    compression,
    useMidConversationSystem: false,
    trigger: CompactTrigger.Manual,
    phase: CompactPhase.StandaloneTurn,
    compactReason: CompactReason.UserRequested,
    agentSummaryModel: summaryModel,
  });
  assert.equal(result.changed, true);
  assert.equal(result.textTruncationApplied, false, "文本未超单字段上限");
  assert.equal(result.summaryApplied, true);
  assert.equal(result.truncationApplied, false, "步骤4成功后不执行步骤5");
  assert.equal(result.summary.batchesProcessed, 1);
  assert.equal(requested.length, 1);
  assert.equal(persisted.length, 5);
  const boundaryMessage = persisted.find(
    (message) =>
      message.info.id ===
      result.entries.find((entry) => entry.message?.role === "user")?.sourceMessageId,
  );
  assert.equal(events.filter((event) => event.type === "compact_boundary").length, 1);
  assert.ok(
    boundaryMessage === undefined || boundaryMessage.info.semantics?.kind === "compact_summary",
  );
});

test("流水线步骤4：总结调用失败时丢弃摘要并继续步骤5兜底", async () => {
  const { runtime, persisted, entries, summaryModel } = await summaryFixture();
  runtime.config = {
    ...runtime.config,
    contextCompression: {
      compressThreshold: { value: 65, unit: "percent" },
      baselineThreshold: { value: 5, unit: "percent" },
      protectedMessages: 2,
      fieldCapChars: 2_000,
      agentSummaryEnabled: true,
      agentSummaryAggregateTokens: 1_000,
    },
  };
  const failingModel = {
    ...summaryModel,
    generateText: async () => {
      throw new Error("summary api failed");
    },
  };
  const events = [];
  const compression = resolveContextCompression(
    {
      compressThreshold: { value: 65, unit: "percent" },
      baselineThreshold: { value: 5, unit: "percent" },
      protectedMessages: 2,
      fieldCapChars: 2_000,
      agentSummaryEnabled: true,
      agentSummaryAggregateTokens: 1_000,
    },
    1_000,
  );
  const result = await runCompactionPipeline({
    runtime,
    entries,
    events,
    model: { properties: { contextWindow: 1_000, supportsMidConversationSystem: false } },
    traceContext: { traceId: "t", turnId: "u" },
    tools: [{ name: "History" }],
    compression,
    useMidConversationSystem: false,
    trigger: CompactTrigger.Manual,
    phase: CompactPhase.StandaloneTurn,
    compactReason: CompactReason.UserRequested,
    agentSummaryModel: failingModel,
  });
  assert.equal(result.summaryApplied, false);
  assert.ok(
    result.entries.some((entry) =>
      String(entry.message?.content ?? entry.content ?? "").includes("消息被截断"),
    ),
    "步骤5写回截断提示",
  );
  assert.equal(persisted.length, 5, "只落步骤5的截断边界");
  const boundaryMessage = persisted.at(-1);
  assert.equal(
    boundaryMessage.parts.find((part) => part.type === "compaction")?.compactBoundary.summarySource,
    "model",
  );
  assert.ok(
    boundaryMessage.parts.find((part) => part.type === "text")?.text.includes("消息被截断"),
  );
  assert.equal(events.filter((event) => event.type === "compact_boundary").length, 1);
});

test("流水线步骤5：持久化路径重建历史后重跑步骤1–3，发出去的仍是压缩后的内容", async () => {
  const now = Date.now();
  const sessionId = "sess_replay";
  const REASONING = "推理原文。".repeat(60);
  const LONG_TEXT = "回答正文。".repeat(500);
  const BIG = "工具结果原文。".repeat(400);
  const part = (index, extra) => ({
    id: `prt_${index}`,
    sessionID: sessionId,
    messageID: `msg_${index}`,
    ...extra,
  });
  const textPart = (index, text) => part(index, { type: "text", text });
  const toolPart = (index, callID) =>
    part(index, {
      type: "tool",
      callID,
      tool: "Read",
      state: { status: "completed", input: { path: "a.txt" }, output: BIG },
    });
  const info = (index, role) => ({
    id: `msg_${index}`,
    sessionID: sessionId,
    role,
    time: { created: now + index },
  });
  const older = Array.from({ length: 12 }, (_, i) => i + 1);
  const messages = [
    ...older.map((i) => ({
      info: info(i, i % 2 === 1 ? "user" : "assistant"),
      parts: [textPart(i, "早期消息 " + i)],
    })),
    // 保护区里的 4 条持久化消息：展开成运行时条目是 6 条（工具结果各占一条）。
    {
      info: info(13, "assistant"),
      parts: [part(13, { type: "reasoning", text: REASONING }), textPart(13, LONG_TEXT)],
    },
    { info: info(14, "assistant"), parts: [toolPart(14, "c1")] },
    { info: info(15, "assistant"), parts: [toolPart(15, "c2")] },
    { info: info(16, "assistant"), parts: [textPart(16, "收尾")] },
  ];
  const entries = [
    ...older.map((i) =>
      i % 2 === 1
        ? createRuntimeUserEntry("早期消息 " + i, realUserRuntimeMetadata(), `msg_${i}`)
        : createRuntimeAssistantEntry(
            "早期消息 " + i,
            undefined,
            undefined,
            undefined,
            undefined,
            `msg_${i}`,
          ),
    ),
    createRuntimeAssistantEntry(
      LONG_TEXT,
      undefined,
      [{ type: "reasoning", text: REASONING }],
      undefined,
      undefined,
      "msg_13",
    ),
    createRuntimeAssistantEntry(
      "",
      [{ id: "c1", name: "Read", input: { path: "a.txt" } }],
      undefined,
      undefined,
      undefined,
      "msg_14",
    ),
    createRuntimeToolResultEntry("c1", "Read", BIG, false, "msg_14"),
    createRuntimeAssistantEntry(
      "",
      [{ id: "c2", name: "Read", input: { path: "a.txt" } }],
      undefined,
      undefined,
      undefined,
      "msg_15",
    ),
    createRuntimeToolResultEntry("c2", "Read", BIG, false, "msg_15"),
    createRuntimeAssistantEntry("收尾", undefined, undefined, undefined, undefined, "msg_16"),
  ];
  const runtime = compactionRuntime({ protectedMessages: 4 }, []);
  const { MessageHistoryImpl } = await import("../src/agent/message-history.js");
  const impl = new MessageHistoryImpl();
  impl.addEntries(entries);
  runtime.messageHistory = impl;
  runtime.sessionId = sessionId;
  runtime.sessionStore = {
    getSession: async () => ({ id: sessionId, revert: undefined }),
    messages: async () => [...messages],
    removeMessage: async ({ messageID }) => {
      const index = messages.findIndex((message) => message.info.id === messageID);
      if (index >= 0) messages.splice(index, 1);
    },
    persistMessage: async (message) => {
      messages.push({ info: message, parts: [] });
    },
    persistPart: async (p) => {
      messages.find((message) => message.info.id === p.messageID)?.parts.push(p);
    },
  };
  runtime.artifactStore = undefined;
  runtime.readFileState = { clear() {} };
  runtime.clearDeferredHistoryHydration = () => {};
  runtime.persistMessage = runtime.sessionStore.persistMessage;
  runtime.persistPart = runtime.sessionStore.persistPart;
  runtime.getTools = () => [{ name: "History" }];
  runtime.config = { ...runtime.config, agentName: "test-agent", taskType: "interactive" };

  // 窗口 2000、初始阈值 100：保护区里的原始消息远超初始阈值，步骤 1–3 压完仍超，步骤 5 按保护区
  // 条数保留最后 4 条持久化消息并从库重建历史。
  const compression = resolveContextCompression(
    {
      compressThreshold: { value: 90, unit: "percent" },
      baselineThreshold: { value: 5, unit: "percent" },
      protectedMessages: 4,
      fieldCapChars: 100,
    },
    2_000,
  );
  const result = await runCompactionPipeline({
    runtime,
    entries,
    events: [],
    model: { properties: { contextWindow: 2_000, supportsMidConversationSystem: false } },
    traceContext: { traceId: "t", turnId: "u" },
    tools: [{ name: "History" }],
    compression,
    useMidConversationSystem: false,
    trigger: CompactTrigger.Manual,
    phase: CompactPhase.StandaloneTurn,
    compactReason: CompactReason.UserRequested,
  });

  assert.equal(result.truncation?.applied, true, "步骤 5 执行");
  assert.equal(result.truncation?.rebuiltFromStore, true, "走的是落边界后重建历史的持久化路径");
  assert.ok(
    messages.some((message) => message.parts.some((p) => p.type === "compaction")),
    "截断边界已落库",
  );
  assert.equal(result.textTruncationApplied, true, "步骤 5 之前步骤 3 截断过保护区外的长文本");
  assert.equal(
    result.postTokenCount < result.truncation.postTokenCount,
    true,
    "重建后的占用高于压缩后，重跑步骤 1–3 把它压回去",
  );
  const serialized = JSON.stringify(result.entries);
  // 修复前：重建把原始消息原样读回，被移除的推理和被截断的长文本回到发出去的请求里。
  assert.equal(serialized.includes(REASONING), false, "重跑步骤 1：保护区外的推理仍被移除");
  assert.equal(serialized.includes(LONG_TEXT), false, "重跑步骤 3：保护区外的长文本仍是截断后的");
});

test("流水线步骤4：系统提示词加工具定义超过初始阈值时抛固定开销错误", async () => {
  const { runtime, persisted, entries, summaryModel } = await summaryFixture();
  const compression = resolveContextCompression(
    {
      compressThreshold: { value: 65, unit: "percent" },
      baselineThreshold: { value: 100, unit: "tokens" },
      protectedMessages: 2,
      fieldCapChars: 2_000,
      agentSummaryEnabled: true,
    },
    1_000,
  );
  // 阈值校验会把过低的 token 值回落默认，这里改用 5% 的 1,000 窗口（初始阈值 50）。
  const resolved = {
    ...compression,
    baselineTokens: 50,
    compressTokens: 650,
    policy: { ...compression.policy, agentSummaryEnabled: true },
  };
  await assert.rejects(
    () =>
      runCompactionPipeline({
        runtime,
        entries,
        events: [],
        model: { properties: { contextWindow: 1_000, supportsMidConversationSystem: false } },
        traceContext: { traceId: "t", turnId: "u" },
        tools: [{ name: "Big", description: "d".repeat(10_000), inputSchema: {} }],
        compression: resolved,
        useMidConversationSystem: false,
        trigger: CompactTrigger.Manual,
        phase: CompactPhase.StandaloneTurn,
        compactReason: CompactReason.UserRequested,
        agentSummaryModel: summaryModel,
      }),
    (error) => error.context?.providerCode === "context_compression_overhead_exceeded",
  );
  assert.equal(persisted.length, 4, "固定开销检查失败不改持久化");
});

test("闲置且占用达到压缩阈值时按占用触发，不退回仅步骤 1 的闲置路径", () => {
  const entries = [
    createRuntimeUserEntry("u1", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("", [{ id: "c1", name: "Read", input: { content: BIG } }]),
    createRuntimeToolResultEntry("c1", "Read", BIG, false),
    createRuntimeUserEntry("u2", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("done"),
  ];
  const compression = resolveContextCompression({ idleMinutes: 60 }, 1_000);
  const evaluation = evaluateAutoCompressionTrigger({
    compression,
    entries,
    tools: [{ name: "History" }],
    lastAssistantCompletedAtMs: Date.now() - 61 * 60_000,
  });
  assert.equal(evaluation?.trigger, MicrocompactTrigger.TokenPressure);

  const small = evaluateAutoCompressionTrigger({
    compression,
    entries: [createRuntimeUserEntry("hi", realUserRuntimeMetadata())],
    tools: [],
    lastAssistantCompletedAtMs: Date.now() - 61 * 60_000,
  });
  assert.equal(small?.trigger, MicrocompactTrigger.TimeBased);
});

test("重水合清除持久化 assistant usage 锚点，避免 rewind 后把大历史估小并跳过压缩", async () => {
  const { MessageHistoryImpl } = await import("../src/agent/message-history.js");
  const { hydrateMessageHistoryFromSession } =
    await import("../src/agent/session-history-hydrator.js");
  const sessionId = "sess_rewind_stale_usage";
  const now = Date.now();
  const mkUser = (id, text) => ({
    info: { id, sessionID: sessionId, role: "user", time: { created: now } },
    parts: [{ id: `p_${id}`, sessionID: sessionId, messageID: id, type: "text", text }],
  });
  const mkAssistant = (id, text, tokens) => ({
    info: {
      id,
      sessionID: sessionId,
      role: "assistant",
      time: { created: now, completed: now },
      modelId: "m",
      providerId: "p",
      ...(tokens ? { tokens } : {}),
    },
    parts: [{ id: `p_${id}`, sessionID: sessionId, messageID: id, type: "text", text }],
  });
  const staleTokens = {
    input: 50,
    output: 10,
    total: 60,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  };
  const persisted = [];
  for (let index = 0; index < 8; index += 1) {
    persisted.push(
      mkUser(`u${index}`, "x".repeat(500)),
      mkAssistant(`a${index}`, "x".repeat(500), index === 7 ? staleTokens : undefined),
    );
  }
  const history = new MessageHistoryImpl();
  await hydrateMessageHistoryFromSession({
    artifactStore: undefined,
    history,
    messages: persisted,
  });
  const entries = history.borrowReadOnlyRuntimeEntries();
  const assistantEntries = entries.filter(
    (entry) => entry.kind !== "attachment" && entry.message.role === "assistant",
  );
  assert.ok(assistantEntries.length > 0);
  assert.ok(
    assistantEntries.every((entry) => !entry.tokens || entry.tokens.input === 0),
    "重水合后 assistant usage 清零，不再充当旧分支校准锚点",
  );
  assert.equal(persisted.at(-1).info.tokens.input, 50, "原始持久化消息的 usage 不被改写");

  const compression = resolveContextCompression(
    {
      compressThreshold: { value: 65, unit: "percent" },
      baselineThreshold: { value: 30, unit: "percent" },
      protectedMessages: 2,
      fieldCapChars: 200,
    },
    1_000,
  );
  const evaluation = evaluateAutoCompressionTrigger({
    compression,
    entries,
    tools: [{ name: "History" }],
    lastAssistantCompletedAtMs: Date.now(),
  });
  assert.equal(evaluation?.tokenCalibration, undefined, "不再使用旧 usage 计算校准比例");
  assert.equal(evaluation?.trigger, MicrocompactTrigger.TokenPressure);
});

// ┈┈ 校准口径与比例缓存 ┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈

function reminderHeavyEntries(realInputTokens) {
  const entries = [{ message: { role: "system", content: "系统提示" } }];
  entries.push(createRuntimeUserEntry("起始问题", realUserRuntimeMetadata()));
  for (let step = 0; step < 40; step += 1) {
    // 每步一条较大的提醒附件：提醒类内容在投影里没有来源条目。
    entries.push(systemReminderAttachmentEntry("todo_reminder", "待办提醒".repeat(300)));
    entries.push(
      createRuntimeAssistantEntry("调用 " + step, [{ id: "c" + step, name: "Read", input: {} }]),
    );
    entries.push(createRuntimeToolResultEntry("c" + step, "Read", "结果".repeat(100), false));
  }
  entries.push(
    createRuntimeAssistantEntry(
      "好的",
      undefined,
      undefined,
      undefined,
      usageTokens(realInputTokens, 50),
    ),
  );
  entries.push(createRuntimeToolResultEntry("cx", "Bash", "ok", false));
  return entries;
}

test("T-V15 提醒类内容不再把校准后的估算压低：逐条目总量等于投影总量，估算不低于锚点真实用量", async () => {
  const { buildProviderRequestMessages } =
    await import("../src/runtime/helpers/provider-request-messages.js");
  const { estimateMessageTokens } = await import("../src/compact/manual.js");
  // 锚点请求本地估算约 3.8 万；真实用量 4 万对应约 1.04 的比例，落在合理区间内才会被采用。
  const REAL = 40_000;
  const entries = reminderHeavyEntries(REAL);
  const toolLocal = 1_000;
  const { tokenCounts, calibration } = estimateEntryTokenCountsWithUsage(entries, false, toolLocal);
  const entryTotal = tokenCounts.reduce((sum, count) => sum + count, 0);
  const projection = buildProviderRequestMessages({
    entries,
    applyCacheControl: false,
    useMidConversationSystem: false,
  });
  const projectionTotal = projection.messages.reduce(
    (sum, message) => sum + estimateMessageTokens([message]),
    0,
  );
  assert.equal(entryTotal, projectionTotal, "逐条目总量必须覆盖全部投影消息");
  const calibrated = Math.ceil((entryTotal + toolLocal) * calibration.scale);
  assert.ok(
    calibrated >= REAL,
    `校准后的估算 (${calibrated}) 不应低于上一次请求的真实用量 (${REAL})`,
  );
});

test("T-V16 没有新鲜 usage 锚点时沿用校准比例缓存，且只允许把估算抬高", async () => {
  const { resolveUsableTokenCalibrationCache, tokenCalibrationCacheKey } =
    await import("../src/compact/usage-token-calibration.js");
  const tools = [{ name: "Read", description: "读取", inputSchema: {} }];
  const key = tokenCalibrationCacheKey({ providerId: "p", modelId: "m", tools });
  const cache = { ...key, scale: 1.4, fixedLocalTokens: 500 };
  assert.deepEqual(resolveUsableTokenCalibrationCache(cache, key), {
    scale: 1.4,
    fixedLocalTokens: 500,
  });
  assert.equal(
    resolveUsableTokenCalibrationCache(cache, { ...key, modelKey: "p/other" }),
    undefined,
    "换了模型就不能沿用",
  );
  assert.deepEqual(
    resolveUsableTokenCalibrationCache(cache, { ...key, toolsKey: "changed" }, 900),
    { scale: 1.4, fixedLocalTokens: 900 },
    "工具面变了仍沿用比例，固定开销换成当前值（冷启动时 MCP 握手超时会改工具集）",
  );
  assert.deepEqual(
    resolveUsableTokenCalibrationCache(cache, { ...key, toolsKey: "changed" }),
    { scale: 1.4, fixedLocalTokens: 500 },
    "不传当前固定开销时沿用缓存里的值",
  );

  // 没有任何带 usage 的 assistant；本地估算约 8.3 万，阈值 10 万。
  const entries = [
    createRuntimeUserEntry("x".repeat(250_000), realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("ok"),
  ];
  const compression = {
    policy: { idleMinutes: 0 },
    compressTokens: 100_000,
    baselineTokens: 30_000,
  };
  assert.equal(
    evaluateAutoCompressionTrigger({ compression, entries, tools: [] }),
    undefined,
    "无锚点也无缓存时按本地估算，未到阈值",
  );
  const raised = evaluateAutoCompressionTrigger({
    compression,
    entries,
    tools: [],
    fallbackCalibration: { scale: 1.4, fixedLocalTokens: 500 },
  });
  assert.equal(raised?.trigger, MicrocompactTrigger.TokenPressure, "缓存比例抬高后触发");
  assert.equal(raised.calibrationFromCache, true);
  const localTotal = estimateEntryTokenCounts(entries, undefined).reduce((sum, n) => sum + n, 0);
  let estimate;
  const lowered = evaluateAutoCompressionTrigger({
    compression,
    entries,
    tools: [],
    fallbackCalibration: { scale: 0.5, fixedLocalTokens: 0 },
    onEstimate: (value) => {
      estimate = value;
    },
  });
  assert.equal(lowered, undefined);
  assert.equal(estimate?.estimatedTokenCount, localTotal, "缓存把估算压低时退回本地估算");
});

test("T-V17 自动入口：有新鲜锚点时刷新缓存；回滚重建后没有锚点时用缓存而不是裸估算", async () => {
  const { currentTokenCalibrationCacheKey } =
    await import("../src/runtime/methods/context-token-calibration-cache.js");
  const model = {
    providerId: "bigmodel-api",
    modelId: "glm",
    properties: { contextWindow: 1_000_000, supportsMidConversationSystem: false },
  };
  const tools = [{ name: "History" }, { name: "Read" }];
  const config = {
    compressThreshold: { value: 30, unit: "percent" },
    baselineThreshold: { value: 10, unit: "percent" },
  };
  const makeRuntime = (entries) => {
    const runtime = compactionRuntime(config, entries);
    runtime.config.compact = { enabled: true };
    runtime.getTools = () => tools;
    return runtime;
  };
  const runAuto = async (runtime) => {
    const events = [];
    await microcompactIfNeeded.call(runtime, { traceId: "t", turnId: "u" }, events, undefined, {
      events,
      turnTraceContext: { traceId: "t", turnId: "u" },
      model,
      modelStepIndex: 0,
      phase: "pre_request",
      turnRequestState: {
        entries: runtime.messageHistory.entries,
        outputTokenContinuationCount: 0,
      },
    });
    return events;
  };

  // 1) 新鲜锚点：真实用量 33 万，本地估算约 23.3 万（比例约 1.4，合理区间内）；触发并把比例写进缓存。
  const anchored = [
    createRuntimeUserEntry("y".repeat(700_000), realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("答", undefined, undefined, undefined, usageTokens(330_000, 10)),
    createRuntimeToolResultEntry("k", "Read", "ok", false),
  ];
  const runtimeA = makeRuntime(anchored);
  await runAuto(runtimeA);
  const key = runtimeA.contextTokenCalibrationCache;
  const expectedKey = currentTokenCalibrationCacheKey(model, tools);
  assert.equal(key?.modelKey, expectedKey.modelKey);
  assert.equal(key?.toolsKey, expectedKey.toolsKey);
  assert.ok(key.scale > 1.3 && key.scale < 1.5, "缓存保存的是刚算出的比例");

  // 2) 回滚重建：条目上没有 usage，内容是压缩前的原始历史；裸估算约 26.7 万，低于 30 万阈值。
  const rewound = [
    createRuntimeUserEntry("z".repeat(800_000), realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("ok"),
  ];
  await runAuto(makeRuntime(rewound));
  assert.equal(
    evaluateAutoCompressionTrigger({
      compression: resolveContextCompression(config, 1_000_000),
      entries: rewound,
      tools,
    }),
    undefined,
    "没有缓存时裸估算（约 26.7 万）不触发",
  );
  const cached = evaluateAutoCompressionTrigger({
    compression: resolveContextCompression(config, 1_000_000),
    entries: rewound,
    tools,
    fallbackCalibration: { scale: key.scale, fixedLocalTokens: key.fixedLocalTokens },
  });
  assert.equal(cached?.trigger, MicrocompactTrigger.TokenPressure, "缓存比例让回滚后的历史触发");
  assert.equal(cached.calibrationFromCache, true);

  // 3) 带缓存的运行时走完整个自动入口：触发后由流水线处理，不报错。
  const runtimeC = makeRuntime(rewound);
  runtimeC.contextTokenCalibrationCache = key;
  const events = await runAuto(runtimeC);
  assert.ok(Array.isArray(events));
  assert.equal(runtimeC.contextTokenCalibrationCache, key, "没有新鲜锚点时缓存保持不变");
});

test("T-V20 校准比例离群丢弃：区间外的新鲜比例不采用、不写缓存，已落盘的异常比例不沿用", async () => {
  const {
    TOKEN_CALIBRATION_SCALE_MAX,
    TOKEN_CALIBRATION_SCALE_MIN,
    isTokenCalibrationScaleInBand,
    resolveTokenEstimateCalibration,
    resolveUsableTokenCalibrationCache,
    tokenCalibrationCacheKey,
  } = await import("../src/compact/usage-token-calibration.js");
  const { estimateToolDefinitionTokens } =
    await import("../src/compact/usage-token-calibration.js");
  assert.ok(isTokenCalibrationScaleInBand(0.8), "实测常见的比例在区间内");
  assert.ok(isTokenCalibrationScaleInBand(TOKEN_CALIBRATION_SCALE_MAX));
  assert.equal(
    isTokenCalibrationScaleInBand(3.2272736623397997),
    false,
    "sess_091f10a8 落盘的比例",
  );
  assert.equal(isTokenCalibrationScaleInBand(0.1), false, "明显偏小的比例同样不采用");

  const tools = [{ name: "Read", description: "读取", inputSchema: {} }];
  const toolLocal = estimateToolDefinitionTokens(tools);
  const base = [
    { message: { role: "system", content: "系统" } },
    createRuntimeUserEntry("问题", realUserRuntimeMetadata()),
  ];
  const previousLocal =
    estimateEntryTokenCounts(base).reduce((sum, count) => sum + count, 0) + toolLocal;
  const rejected = [];
  const run = (input) =>
    estimateEntryTokenCountsWithUsage(
      [
        ...base,
        createRuntimeAssistantEntry("答", undefined, undefined, undefined, usageTokens(input, 5)),
      ],
      false,
      toolLocal,
      (scale) => rejected.push(scale),
    );
  // 本地估算只有十来个 token，向上取整保证算出的比例不因取整掉到区间外。
  const outlierInput = Math.ceil(previousLocal * 3.2272736623397997);
  const { calibration } = run(outlierInput);
  assert.equal(calibration, undefined, "区间外的比例不产生校准");
  assert.deepEqual(rejected, [outlierInput / previousLocal], "被丢弃时回调带上比例");
  const inBandInput = Math.ceil(previousLocal * TOKEN_CALIBRATION_SCALE_MIN);
  const accepted = run(inBandInput).calibration;
  assert.ok(accepted, "区间下限附近的比例照常采用");
  assert.equal(accepted.scale, inBandInput / previousLocal);

  // 已落盘的异常比例：修复前 sess_091f10a8 保存的就是 3.23，重启后不能继续沿用。
  const key = tokenCalibrationCacheKey({ providerId: "p", modelId: "m", tools });
  const poisoned = { ...key, scale: 3.2272736623397997, fixedLocalTokens: toolLocal };
  assert.equal(resolveUsableTokenCalibrationCache(poisoned, key), undefined);
  assert.deepEqual(
    resolveUsableTokenCalibrationCache({ ...key, scale: 0.85, fixedLocalTokens: 7 }, key),
    {
      scale: 0.85,
      fixedLocalTokens: 7,
    },
  );

  // 纯函数入口与运行时入口行为一致。
  const { buildProviderRequestMessages } =
    await import("../src/runtime/helpers/provider-request-messages.js");
  const projection = buildProviderRequestMessages({
    entries: [...base, createRuntimeAssistantEntry("答")],
    applyCacheControl: false,
    useMidConversationSystem: false,
  });
  assert.equal(
    resolveTokenEstimateCalibration({
      projection,
      toolDefinitionLocalTokens: toolLocal,
      anchorProjectionIndex: projection.sourceEntries.length - 1,
      anchorInputTokens: outlierInput,
    }),
    undefined,
  );

  // 自动入口：离群锚点不刷新缓存，估算退回本地估算；固定开销检查不再被放大的比例拦下。
  const model = {
    providerId: "bigmodel-api",
    modelId: "glm",
    properties: { contextWindow: 1_000_000, supportsMidConversationSystem: false },
  };
  const bigTools = [{ name: "BigTool", description: "d".repeat(900), inputSchema: {} }];
  const config = {
    compressThreshold: { value: 30, unit: "percent" },
    baselineThreshold: { value: 10, unit: "percent" },
  };
  const anchored = [
    createRuntimeUserEntry("问题", realUserRuntimeMetadata()),
    createRuntimeAssistantEntry("答", undefined, undefined, undefined, usageTokens(900_000, 5)),
    createRuntimeToolResultEntry("k", "Read", "ok", false),
  ];
  const runtime = compactionRuntime(config, anchored);
  runtime.config.compact = { enabled: true };
  runtime.getTools = () => bigTools;
  const warnings = [];
  runtime.logger = {
    debug() {},
    error() {},
    info() {},
    warn: (message, context) => warnings.push({ message, context }),
  };
  await microcompactIfNeeded.call(runtime, { traceId: "t", turnId: "u" }, [], undefined, {
    events: [],
    turnTraceContext: { traceId: "t", turnId: "u" },
    model,
    modelStepIndex: 0,
    phase: "pre_request",
    turnRequestState: { entries: runtime.messageHistory.entries, outputTokenContinuationCount: 0 },
  });
  assert.equal(runtime.contextTokenCalibrationCache, undefined, "离群比例不写入缓存");
  assert.ok(
    warnings.some((entry) => entry.context?.event === "context_token_calibration.anchor_rejected"),
    "丢弃时记一条 warn",
  );
  // 修复前这条请求的固定开销被放大到 115,766、超过初始阈值 100,000 而直接报错。
  let rejectedByOverhead;
  try {
    applyRequestSideContextCompression(
      fakeRuntime(config),
      fakeState(1_000_000),
      anchored,
      bigTools,
      false,
    );
  } catch (error) {
    rejectedByOverhead = error;
  }
  assert.equal(rejectedByOverhead, undefined, "离群比例不再让固定开销检查报错");
});
