#!/usr/bin/env node
/**
 * 压缩条目选择与保留段回归。
 *
 * 移植上游 core/tests/compact-preserved-inputs.test.ts 的选择/保留用例
 * （vitest → node:test），并覆盖 compact-selection / compact-session：
 *   - 自动压缩保留最近一组、手动压缩汇总全部；
 *   - prompt-too-long 重试按 token gap 丢弃较早轮次，达到上限返回 null；
 *   - compact boundary 后恢复 active messages 与 preserved segment；
 *   - 持久化保留段只选活跃分支的轮次。
 */

import assert from "node:assert/strict";
import { test } from "node:test";

const { CompactTrigger, createMessageId, createPartId, createSessionId } =
  await import("@zcode/contracts");
const { MAX_COMPACT_PROMPT_TOO_LONG_RETRIES } = await import("../src/compact/index.js");
const {
  selectCompactEntries,
  selectCompactEntriesAfterPromptTooLong,
  truncateCompactSummaryRequestEntriesAfterPromptTooLong,
} = await import("../src/runtime/helpers/compact.js");
const { selectPersistedCompactTail } =
  await import("../src/runtime/helpers/compact-preservation.js");
const { compactActiveSessionMessages } = await import("../src/agent/compact-session.js");

const TRACE = {
  traceId: "trace-compact-selection",
  spanId: "span-fixture",
  turnId: "turn-fixture",
};

function userEntry(text) {
  return { message: { role: "user", content: text }, metadata: { source: "real_user" } };
}
function assistantEntry(text) {
  return { message: { role: "assistant", content: text } };
}

test("auto compact preserves the most recent round while manual summarizes all", () => {
  const entries = [
    userEntry("u1"),
    assistantEntry("a1"),
    userEntry("u2"),
    assistantEntry("a2"),
    userEntry("u3"),
    assistantEntry("a3"),
  ];

  const auto = selectCompactEntries({ entries, trigger: CompactTrigger.Auto });
  assert.equal(auto.totalGroups, 4);
  assert.equal(auto.groupsPreserved, 1);
  assert.equal(auto.entriesForSummary.length, 5);
  assert.equal(auto.preservedEntries.length, 1);
  assert.equal(auto.preservedEntries[0].message.content, "a3");
  // 选择结果必须是克隆，不改写输入条目。
  assert.notEqual(auto.entriesForSummary[0], entries[0]);

  const manual = selectCompactEntries({ entries, trigger: CompactTrigger.Manual });
  assert.equal(manual.groupsPreserved, 0);
  assert.equal(manual.entriesForSummary.length, entries.length);
  assert.equal(manual.preservedEntries.length, 0);
});

test("prompt-too-long retry drops older rounds according to token gap and stops at retry limit", () => {
  const entries = [
    userEntry("u".repeat(4_000)),
    assistantEntry("a".repeat(4_000)),
    userEntry("v".repeat(400)),
    assistantEntry("b".repeat(400)),
    userEntry("w".repeat(40)),
    assistantEntry("c".repeat(40)),
  ];
  const cause = "request too large: 30,000 tokens > 20,000 tokens";
  const truncated = truncateCompactSummaryRequestEntriesAfterPromptTooLong({
    attempt: 0,
    cause,
    entriesForSummary: entries,
    traceContext: TRACE,
  });
  assert.ok(truncated);
  assert.ok(truncated.length < entries.length);
  // 保留 context prefix/较新的轮次；被丢弃的旧轮次不能出现在结果里。
  assert.ok(!truncated.some((entry) => entry.message.content === entries[1].message.content));

  assert.equal(
    truncateCompactSummaryRequestEntriesAfterPromptTooLong({
      attempt: MAX_COMPACT_PROMPT_TOO_LONG_RETRIES,
      cause,
      entriesForSummary: entries,
      traceContext: TRACE,
    }),
    null,
  );
});

test("selectCompactEntriesAfterPromptTooLong preserves additional recent groups", () => {
  const entries = [
    userEntry("u1"),
    assistantEntry("a".repeat(2_000)),
    userEntry("u2"),
    assistantEntry("b".repeat(2_000)),
    userEntry("u3"),
    assistantEntry("c".repeat(2_000)),
  ];
  const selection = selectCompactEntriesAfterPromptTooLong({
    currentGroupsPreserved: 1,
    entries,
    promptTooLongCause: "prompt exceeds limit: 20,000 tokens > 10,000 tokens",
    trigger: CompactTrigger.Auto,
  });
  assert.ok(selection);
  assert.ok(selection.groupsPreserved > 1);
});

test("compactActiveSessionMessages restores the preserved segment around the boundary", () => {
  const messages = [
    {
      info: { id: "m1", role: "user", time: { created: 1 } },
      parts: [{ id: "p1", type: "text", text: "old user" }],
    },
    {
      info: {
        id: "m2",
        role: "assistant",
        time: { created: 2 },
        tokens: { input: 10, output: 1, total: 11, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [{ id: "p2", type: "text", text: "kept assistant" }],
    },
    {
      info: { id: "m3", role: "user", time: { created: 3 } },
      parts: [
        {
          id: "p3",
          type: "compaction",
          compactBoundary: {
            boundaryId: "b1",
            trigger: "manual",
            phase: "post_response",
            compactReason: "manual",
            summarySource: "model",
            preCompactTokenCount: 10,
            summarizedMessageCount: 1,
            keptMessageCount: 1,
            preservedSegment: {
              headMessageId: "m2",
              tailMessageId: "m2",
              anchorMessageId: "m3",
            },
            summaryMessageIds: ["m3"],
          },
        },
        { id: "p4", type: "text", text: "summary" },
      ],
    },
    {
      info: { id: "m4", role: "assistant", time: { created: 4 } },
      parts: [{ id: "p5", type: "text", text: "post compact" }],
    },
  ];

  const active = compactActiveSessionMessages(messages, 2, true);
  assert.deepEqual(
    active.map((message) => message.info.id),
    ["m3", "m2", "m4"],
  );
  // preserved assistant 的 provider usage 已被 invalidate，避免复用旧前缀 usage。
  assert.notDeepEqual(active[1].info.tokens, messages[1].info.tokens);
  assert.equal(active[1].info.tokens.input, 0);

  const withoutPreserved = compactActiveSessionMessages(messages, 2, false);
  assert.deepEqual(
    withoutPreserved.map((message) => message.info.id),
    ["m3", "m4"],
  );
});

test("selectPersistedCompactTail selects active branch rounds instead of abandoned assistant", async () => {
  const sessionId = createSessionId("compact-retained-branch");
  const assistantId = createMessageId("kept-assistant");
  const inputId = createMessageId("kept-synthetic");
  const abandonedId = createMessageId("abandoned-assistant");
  const messages = [
    {
      info: { id: assistantId, sessionID: sessionId, role: "assistant", time: { created: 1 } },
      parts: [
        {
          id: createPartId(),
          messageID: assistantId,
          sessionID: sessionId,
          type: "text",
          text: assistantId,
        },
      ],
    },
    {
      info: { id: inputId, sessionID: sessionId, role: "user", time: { created: 2 } },
      parts: [
        {
          id: createPartId(),
          messageID: inputId,
          sessionID: sessionId,
          type: "text",
          text: inputId,
        },
      ],
    },
    {
      info: { id: abandonedId, sessionID: sessionId, role: "assistant", time: { created: 3 } },
      parts: [
        {
          id: createPartId(),
          messageID: abandonedId,
          sessionID: sessionId,
          type: "text",
          text: abandonedId,
        },
      ],
    },
  ];
  const store = {
    messages: async () => messages,
    getSession: async () => ({
      id: sessionId,
      revert: {
        targetMessageID: inputId,
        keptMessageIDs: [assistantId, inputId],
        branchCutAfterMessageID: abandonedId,
      },
    }),
  };
  const summaryMessageId = createMessageId("next-summary");
  assert.deepEqual(
    await selectPersistedCompactTail({
      sessionStore: store,
      sessionId,
      summaryMessageId,
      groupsPreserved: 1,
    }),
    {
      keptMessageCount: 2,
      preservedSegment: {
        headMessageId: assistantId,
        tailMessageId: inputId,
        anchorMessageId: summaryMessageId,
      },
    },
  );
});
