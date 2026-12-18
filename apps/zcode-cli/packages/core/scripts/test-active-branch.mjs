#!/usr/bin/env node
/**
 * 活跃分支裁断（按 session.revert）验收。
 *
 * 覆盖：
 *   - revertOptionsFromSession 字段映射与无 revert 空选项；
 *   - 无 revert 原样返回，discarded 为空；
 *   - rewindTargetMessageId + keptMessageIDs + branchCutAfterMessageId 组合的活跃/残留划分；
 *   - 自定义 getMessageId 的索引条目路径；
 *   - isHiddenHistoryMessage 只命中 model-only 的 user 消息；
 *   - ReadSessionContext handler 带 revert 时不返回已回滚消息，无 revert 输出与直接构建一致。
 */

import assert from "node:assert/strict";
import { test } from "node:test";

const {
  activeSessionMessagesForSession,
  discardedSessionMessagesForSession,
  isHiddenHistoryMessage,
  revertOptionsFromSession,
} = await import("../src/session-context/active-branch.js");
const { buildSessionContextMaterial } =
  await import("../src/session-context/read-session-context.js");
const { readSessionContextToolEntry } =
  await import("../src/tool/handlers/read-session-context.js");
const readSessionContextHandler = readSessionContextToolEntry.handler;

const SESSION_ID = "sess_0123456789abcdef";
const BASE_SESSION = {
  id: SESSION_ID,
  title: "Target session",
  directory: "D:/proj/target",
};

let partSeq = 0;
function textPart(text) {
  partSeq += 1;
  return {
    id: `prt_${partSeq}`,
    sessionID: SESSION_ID,
    messageID: "msg_placeholder",
    type: "text",
    text,
  };
}

function userMessage(id, text, extra = {}) {
  return {
    info: {
      id,
      sessionID: SESSION_ID,
      role: "user",
      time: { created: 1_700_000_000_000 },
      agent: "default",
      ...extra,
    },
    parts: [textPart(text)],
  };
}

function assistantMessage(id, text, extra = {}) {
  return {
    info: {
      id,
      sessionID: SESSION_ID,
      role: "assistant",
      time: { created: 1_700_000_000_000 },
      parentID: "msg_parent",
      agent: "default",
      ...extra,
    },
    parts: [textPart(text)],
  };
}

function idsOf(messages) {
  return messages.map((message) => message.info.id);
}

function messagesWithIds(ids) {
  return ids.map((id, index) =>
    userMessage(id, `message ${id}`, {
      time: { created: 1_700_000_000_000 + index },
    }),
  );
}

test("revertOptionsFromSession 映射持久化 revert 字段，无 revert 返回空选项", () => {
  assert.deepEqual(revertOptionsFromSession(BASE_SESSION), {});
  assert.deepEqual(revertOptionsFromSession(undefined), {});

  const session = {
    ...BASE_SESSION,
    revert: {
      messageID: "msg_4",
      targetMessageID: "msg_3",
      createdMessageID: "msg_9",
      keptMessageIDs: ["msg_1", "msg_2"],
      branchCutAfterMessageID: "msg_5",
      branchGeneration: 2,
    },
  };
  assert.deepEqual(revertOptionsFromSession(session), {
    branchCutAfterMessageId: "msg_5",
    rewindCreatedMessageId: "msg_9",
    rewindKeptMessageIds: ["msg_1", "msg_2"],
    rewindTargetMessageId: "msg_3",
  });
});

test("无 revert 时活跃消息原样返回，discarded 为空", () => {
  const messages = messagesWithIds(["msg_1", "msg_2", "msg_3", "msg_4"]);
  const active = activeSessionMessagesForSession(messages, BASE_SESSION);
  assert.deepEqual(idsOf(active), ["msg_1", "msg_2", "msg_3", "msg_4"]);
  assert.deepEqual(
    active.map((message) => message.info.id),
    messages.map((message) => message.info.id),
  );
  assert.deepEqual(discardedSessionMessagesForSession(messages, BASE_SESSION), []);
  assert.equal(messages.length, 4);
});

test("rewind 组合选项只保留活跃消息且顺序正确，discarded 保持存储顺序", () => {
  const messages = messagesWithIds([
    "msg_1",
    "msg_2",
    "msg_3",
    "msg_4",
    "msg_5",
    "msg_6",
    "msg_7",
    "msg_8",
  ]);
  const session = {
    ...BASE_SESSION,
    revert: {
      messageID: "msg_5",
      targetMessageID: "msg_5",
      keptMessageIDs: ["msg_1", "msg_2", "msg_3"],
      branchCutAfterMessageID: "msg_6",
      branchGeneration: 1,
    },
  };

  assert.deepEqual(idsOf(activeSessionMessagesForSession(messages, session)), [
    "msg_1",
    "msg_2",
    "msg_3",
    "msg_7",
    "msg_8",
  ]);
  assert.deepEqual(idsOf(discardedSessionMessagesForSession(messages, session)), [
    "msg_4",
    "msg_5",
    "msg_6",
  ]);

  // 不要求条目带 info，自定义 getMessageId 同样走唯一裁断实现。
  const indexEntries = messages.map((message) => ({ id: message.info.id }));
  const getMessageId = (entry) => entry.id;
  assert.deepEqual(
    activeSessionMessagesForSession(indexEntries, session, getMessageId).map((entry) => entry.id),
    ["msg_1", "msg_2", "msg_3", "msg_7", "msg_8"],
  );
  assert.deepEqual(
    discardedSessionMessagesForSession(indexEntries, session, getMessageId).map(
      (entry) => entry.id,
    ),
    ["msg_4", "msg_5", "msg_6"],
  );
});

test("isHiddenHistoryMessage 只命中 model-only 的 user 消息", () => {
  assert.equal(
    isHiddenHistoryMessage(userMessage("msg_1", "hidden", { visibility: "model-only" })),
    true,
  );
  assert.equal(
    isHiddenHistoryMessage(userMessage("msg_2", "visible", { visibility: "user-visible" })),
    false,
  );
  assert.equal(isHiddenHistoryMessage(userMessage("msg_3", "default")), false);
  assert.equal(
    isHiddenHistoryMessage(
      assistantMessage("msg_4", "assistant", { visibility: "model-only" }),
    ),
    false,
  );
});

function sessionStoreFor(session, messages) {
  return {
    getSession: async (id) => (id === session.id ? session : null),
    messages: async () => messages,
  };
}

async function runHandler(session, messages, input) {
  const context = {
    sessionStore: sessionStoreFor(session, messages),
    abortSignal: new AbortController().signal,
    toolCallId: "call_test",
  };
  Object.defineProperty(context, "model", {
    get() {
      throw new Error("ReadSessionContext must not use a model");
    },
  });
  return readSessionContextHandler(input, context);
}

test("ReadSessionContext handler 带 revert 时不返回已回滚消息", async () => {
  const messages = [
    userMessage("msg_1", "keyword kept one"),
    assistantMessage("msg_2", "keyword kept two"),
    userMessage("msg_3", "keyword rolled back three"),
    assistantMessage("msg_4", "keyword rolled back four"),
    userMessage("msg_5", "keyword new branch five"),
  ];
  const session = {
    ...BASE_SESSION,
    revert: {
      messageID: "msg_3",
      targetMessageID: "msg_3",
      keptMessageIDs: ["msg_1", "msg_2"],
      branchCutAfterMessageID: "msg_4",
      branchGeneration: 1,
    },
  };

  const output = await runHandler(session, messages, {
    sessionId: SESSION_ID,
    query: "keyword",
    limit: 10,
  });
  assert.equal(output.status, "success");
  assert.equal(output.messageCount, 3);
  assert.equal(output.matchCount, 3);
  assert.equal(output.selectedMessageCount, 3);
  assert.match(output.content, /\[1\] user msg_1/);
  assert.match(output.content, /\[2\] assistant msg_2/);
  assert.match(output.content, /\[3\] user msg_5/);
  assert.doesNotMatch(output.content, /rolled back three/);
  assert.doesNotMatch(output.content, /rolled back four/);
  assert.doesNotMatch(output.content, /msg_3|msg_4/);
});

test("无 revert 会话的 ReadSessionContext 输出与直接构建保持一致", async () => {
  const messages = [
    userMessage("msg_1", "keyword one"),
    assistantMessage("msg_2", "keyword two"),
    userMessage("msg_3", "keyword three"),
    assistantMessage("msg_4", "keyword four"),
    userMessage("msg_5", "keyword five"),
  ];

  const baseline = buildSessionContextMaterial({
    messages,
    session: BASE_SESSION,
    strategy: "relevant",
    query: "keyword",
  });
  assert.equal(baseline.ok, true);

  const output = await runHandler(BASE_SESSION, messages, {
    sessionId: SESSION_ID,
    query: "keyword",
  });
  assert.equal(output.status, "success");
  assert.equal(output.content, baseline.content);
  assert.equal(output.messageCount, baseline.messageCount);
  assert.equal(output.selectedMessageCount, baseline.selectedMessageCount);
  assert.equal(output.matchCount, baseline.matchCount);
  assert.equal(output.truncated, baseline.truncated);
  assert.equal(output.nextCursor, baseline.nextCursor);
  assert.deepEqual(output.references, baseline.references);
  assert.equal(output.messageCount, 5);
  assert.match(output.content, /msg_5/);
});
