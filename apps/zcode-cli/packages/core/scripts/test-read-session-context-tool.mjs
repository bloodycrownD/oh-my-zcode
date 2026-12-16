#!/usr/bin/env node
/**
 * ReadSessionContext 原始检索改造验收（docs/iterations/session-context-raw-search/spec.md）。
 *
 * 覆盖：
 *   - 关键词 AND / 大小写 / 正则 / 非法正则 / 缺 query；
 *   - context 邻居扩展（不重复未来命中）、beforeMessageId/afterMessageId 范围与未知锚点；
 *   - limit + nextCursor/cursor 分页、matchCount、预算截断与游标不回环；
 *   - handoff 尾部回取 / beforeMessageId / afterMessageId / 空范围，且不依赖 query；
 *   - handler 不触碰 context.model（getter 抛错守卫）、not_found、读取异常、model-only 与
 *     system-reminder 过滤、输出通过公开 schema 校验；
 *   - 提醒文案已改为关键词检索语义。
 *
 * 运行方式：`tsx --test scripts/test-read-session-context-tool.mjs`
 */

import assert from "node:assert/strict";
import { test } from "node:test";

const { buildSessionContextMaterial, formatReadSessionContextModelContent } =
  await import("../src/session-context/read-session-context.js");
const { readSessionContextToolEntry } =
  await import("../src/tool/handlers/read-session-context.js");
const readSessionContextHandler = readSessionContextToolEntry.handler;
const { buildReferencedSessionContextReminderBody } =
  await import("../src/session-context/references.js");
const { ReadSessionContextInputJsonSchema, ReadSessionContextOutputJsonSchema } =
  await import("@zcode/contracts");

const SESSION_ID = "sess_0123456789abcdef";
const SESSION = {
  id: SESSION_ID,
  title: "Target session",
  directory: "D:/proj/target",
};

let partSeq = 0;
function textPart(text, extra = {}) {
  partSeq += 1;
  return {
    id: `prt_${partSeq}`,
    sessionID: SESSION_ID,
    messageID: "msg_placeholder",
    type: "text",
    text,
    ...extra,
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

function build(messages, input = {}) {
  return buildSessionContextMaterial({
    messages,
    session: SESSION,
    strategy: "relevant",
    ...input,
  });
}

function sessionStoreFor(messages, session = SESSION) {
  return {
    getSession: async (id) => (session && id === session.id ? session : null),
    messages: async () => messages,
  };
}

async function runHandler(input, messages, extraContext = {}) {
  const context = {
    sessionStore: sessionStoreFor(messages),
    abortSignal: new AbortController().signal,
    toolCallId: "call_test",
    ...extraContext,
  };
  if (!Object.prototype.hasOwnProperty.call(extraContext, "model")) {
    // 新实现不应触碰模型；被访问即抛错。
    Object.defineProperty(context, "model", {
      get() {
        throw new Error("ReadSessionContext must not use a model");
      },
    });
  }
  const output = await readSessionContextHandler(input, context);
  // 公开 schema 校验 + formatModelContent 解析校验。
  const modelContent = readSessionContextToolEntry.formatModelContent(output);
  return { output, modelContent };
}

test("关键词 AND 匹配、大小写不敏感与无命中提示", () => {
  const messages = [
    userMessage("msg_1", "Hello Magic Context world"),
    assistantMessage("msg_2", "magic context updated"),
    userMessage("msg_3", "unrelated text"),
  ];

  const matched = build(messages, { query: "magic CONTEXT", limit: 10 });
  assert.equal(matched.ok, true);
  assert.equal(matched.matchCount, 2);
  assert.equal(matched.selectedMessageCount, 2);
  assert.equal(matched.truncated, false);
  assert.match(matched.content, /\[1\] user msg_1/);
  assert.match(matched.content, /\[2\] assistant msg_2/);
  assert.doesNotMatch(matched.content, /unrelated text/);
  assert.deepEqual(
    matched.references.map((ref) => [ref.messageId, ref.reason]),
    [
      ["msg_1", "match"],
      ["msg_2", "match"],
    ],
  );

  const none = build(messages, { query: "magic missing" });
  assert.equal(none.ok, true);
  assert.equal(none.matchCount, 0);
  assert.equal(none.selectedMessageCount, 0);
  assert.equal(none.truncated, false);
  assert.match(none.content, /No messages matched query "magic missing"/);

  const caseSensitive = build(messages, { query: "MAGIC", caseSensitive: true });
  assert.equal(caseSensitive.matchCount, 0);
});

test("正则检索、非法正则与缺少 query 的失败语义", () => {
  const messages = [userMessage("msg_1", "magic   context"), userMessage("msg_2", "magicXcontext")];
  const regex = build(messages, { query: "magic\\s+context", regex: true });
  assert.equal(regex.ok, true);
  assert.equal(regex.matchCount, 1);
  assert.match(regex.content, /\[1\] user msg_1/);

  const invalid = build(messages, { query: "[unclosed", regex: true });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /Invalid regular expression/);

  const missingQuery = build(messages, { query: "  " });
  assert.equal(missingQuery.ok, false);
  assert.match(missingQuery.error, /query is required/);

  const badCursor = build(messages, { query: "magic", cursor: "bad-token" });
  assert.equal(badCursor.ok, false);
  assert.match(badCursor.error, /Invalid cursor/);
});

test("limit + nextCursor/cursor 分页遍历全部命中", () => {
  const messages = Array.from({ length: 15 }, (_, index) =>
    userMessage(`msg_${index + 1}`, `needle item ${index + 1}`),
  );

  const page1 = build(messages, { query: "needle", limit: 5 });
  assert.equal(page1.ok, true);
  assert.equal(page1.matchCount, 15);
  assert.equal(page1.selectedMessageCount, 5);
  assert.equal(page1.truncated, true);
  assert.ok(page1.nextCursor);
  assert.match(page1.content, /\[1\] user msg_1/);
  assert.match(page1.content, /\[5\] user msg_5/);
  assert.doesNotMatch(page1.content, /needle item 6/);

  const page2 = build(messages, { query: "needle", limit: 5, cursor: page1.nextCursor });
  assert.equal(page2.ok, true);
  assert.equal(page2.selectedMessageCount, 5);
  assert.equal(page2.truncated, true);
  assert.ok(page2.nextCursor);
  assert.notEqual(page2.nextCursor, page1.nextCursor);
  assert.match(page2.content, /\[6\] user msg_6/);
  assert.match(page2.content, /\[10\] user msg_10/);
  assert.doesNotMatch(page2.content, /\[5\] user msg_5/);

  const page3 = build(messages, { query: "needle", limit: 5, cursor: page2.nextCursor });
  assert.equal(page3.ok, true);
  assert.equal(page3.selectedMessageCount, 5);
  assert.equal(page3.truncated, false);
  assert.equal(page3.nextCursor, undefined);
  assert.match(page3.content, /\[15\] user msg_15/);
});

test("context 邻居扩展与相邻命中不重复作为上下文", () => {
  const messages = [
    userMessage("msg_1", "intro"),
    userMessage("msg_2", "needle one"),
    userMessage("msg_3", "middle"),
    userMessage("msg_4", "needle two"),
    userMessage("msg_5", "tail"),
  ];

  const page1 = build(messages, { query: "needle", limit: 1, context: 1 });
  assert.equal(page1.matchCount, 2);
  assert.equal(page1.nextCursor, "rsct:match:1");
  assert.match(page1.content, /\[1\] user msg_1/);
  assert.match(page1.content, /\[2\] user msg_2/);
  assert.match(page1.content, /\[3\] user msg_3/);
  assert.doesNotMatch(page1.content, /needle two/);
  assert.doesNotMatch(page1.content, /\[5\]/);
  assert.deepEqual(
    page1.references.map((ref) => [ref.messageId, ref.reason]),
    [
      ["msg_1", "context"],
      ["msg_2", "match"],
      ["msg_3", "context"],
    ],
  );

  const page2 = build(messages, {
    query: "needle",
    limit: 1,
    context: 1,
    cursor: page1.nextCursor,
  });
  assert.equal(page2.nextCursor, undefined);
  assert.equal(page2.truncated, false);
  assert.match(page2.content, /needle two/);
  assert.match(page2.content, /\[3\] user msg_3/);
  assert.match(page2.content, /\[5\] user msg_5/);
  assert.doesNotMatch(page2.content, /\[2\] user msg_2/);

  // 相邻两个命中：第一页的 context 不应把第二页的命中提前带入。
  const adjacentMessages = [
    userMessage("msg_1", "intro"),
    userMessage("msg_2", "needle first"),
    userMessage("msg_3", "needle second"),
    userMessage("msg_4", "tail"),
  ];
  const adjacent = build(adjacentMessages, { query: "needle", limit: 1, context: 1 });
  assert.match(adjacent.content, /needle first/);
  assert.doesNotMatch(adjacent.content, /needle second/);
  assert.match(adjacent.content, /\[1\] user msg_1/);
});

test("beforeMessageId/afterMessageId 限定范围与未知锚点失败", () => {
  const messages = [
    userMessage("msg_1", "needle one"),
    userMessage("msg_2", "noise"),
    userMessage("msg_3", "needle three"),
    userMessage("msg_4", "needle four"),
  ];

  const afterOnly = build(messages, { query: "needle", afterMessageId: "msg_1" });
  assert.equal(afterOnly.matchCount, 2);
  assert.doesNotMatch(afterOnly.content, /needle one/);
  assert.match(afterOnly.content, /needle three/);

  const beforeOnly = build(messages, { query: "needle", beforeMessageId: "msg_4" });
  assert.equal(beforeOnly.matchCount, 2);
  assert.match(beforeOnly.content, /needle one/);
  assert.doesNotMatch(beforeOnly.content, /needle four/);

  const both = build(messages, {
    query: "needle",
    afterMessageId: "msg_1",
    beforeMessageId: "msg_4",
  });
  assert.equal(both.matchCount, 1);
  assert.match(both.content, /needle three/);

  const unknown = build(messages, { query: "needle", afterMessageId: "msg_missing" });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /Message msg_missing was not found/);
});

test("预算截断、truncated 与游标不回环", () => {
  const long1 = userMessage("msg_1", `needle ${"a".repeat(5000)}`);
  const long2 = userMessage("msg_2", `needle ${"b".repeat(5000)}`);
  const messages = [long1, long2];

  // maxTokens=1 → 4 字符 → clamp 到 4000 字符预算。
  const first = build(messages, { query: "needle", outputCharBudget: 4000, limit: 10 });
  assert.equal(first.ok, true);
  assert.equal(first.matchCount, 2);
  assert.equal(first.truncated, true);
  assert.ok(first.content.length <= 4000, `content length ${first.content.length} exceeds budget`);
  assert.match(first.content, /\.\.\.\[truncated\]/);
  assert.ok(first.nextCursor);
  assert.notEqual(first.nextCursor, "rsct:match:0");

  const second = build(messages, {
    query: "needle",
    outputCharBudget: 4000,
    limit: 10,
    cursor: first.nextCursor,
  });
  assert.equal(second.ok, true);
  assert.equal(second.selectedMessageCount, 1);
  assert.notEqual(second.nextCursor, first.nextCursor);
  assert.match(second.content, /needle bbb/);
});

test("handoff 尾部回取、beforeMessageId/afterMessageId 续读与空范围", () => {
  const messages = Array.from({ length: 25 }, (_, index) =>
    userMessage(`msg_${index + 1}`, `message body ${index + 1}`),
  );

  const tail = build(messages, { strategy: "handoff" });
  assert.equal(tail.ok, true);
  assert.equal(tail.selectedMessageCount, 20);
  assert.equal(tail.truncated, true);
  assert.match(tail.content, /\[6\] user msg_6/);
  assert.match(tail.content, /\[25\] user msg_25/);
  assert.doesNotMatch(tail.content, /\[5\] user msg_5/);
  assert.match(tail.content, /beforeMessageId="msg_6"/);
  assert.ok(tail.references.every((ref) => ref.reason === "handoff"));
  assert.equal(tail.matchCount, undefined);

  const before = build(messages, { strategy: "handoff", beforeMessageId: "msg_16", limit: 10 });
  assert.equal(before.ok, true);
  // 1..15 中取最近 10 条：msg_6..msg_15
  assert.equal(before.selectedMessageCount, 10);
  assert.equal(before.truncated, true);
  assert.match(before.content, /\[6\] user msg_6/);
  assert.match(before.content, /\[15\] user msg_15/);
  assert.match(before.content, /beforeMessageId="msg_6"/);

  const beforeAll = build(messages, { strategy: "handoff", beforeMessageId: "msg_6" });
  assert.equal(beforeAll.ok, true);
  assert.equal(beforeAll.selectedMessageCount, 5);
  assert.equal(beforeAll.truncated, false);
  assert.match(beforeAll.content, /\[1\] user msg_1/);
  assert.doesNotMatch(beforeAll.content, /beforeMessageId=/);

  const after = build(messages, { strategy: "handoff", afterMessageId: "msg_5", limit: 3 });
  assert.equal(after.ok, true);
  assert.equal(after.selectedMessageCount, 3);
  assert.equal(after.truncated, true);
  assert.match(after.content, /\[6\] user msg_6/);
  assert.match(after.content, /\[8\] user msg_8/);
  assert.match(after.content, /afterMessageId="msg_8"/);

  const afterToEnd = build(messages, {
    strategy: "handoff",
    afterMessageId: "msg_22",
    limit: 10,
  });
  assert.equal(afterToEnd.ok, true);
  assert.equal(afterToEnd.selectedMessageCount, 3);
  assert.equal(afterToEnd.truncated, false);
  assert.match(afterToEnd.content, /\[25\] user msg_25/);

  const emptyRange = build(messages, {
    strategy: "handoff",
    afterMessageId: "msg_5",
    beforeMessageId: "msg_6",
  });
  assert.equal(emptyRange.ok, true);
  assert.equal(emptyRange.selectedMessageCount, 0);
  assert.match(emptyRange.content, /No readable messages were found in the selected range/);

  const handlesQuery = build(messages, { strategy: "handoff", query: "zzz-no-match" });
  assert.equal(handlesQuery.ok, true);
  assert.equal(handlesQuery.selectedMessageCount, 20);

  const unknownAnchor = build(messages, { strategy: "handoff", beforeMessageId: "msg_missing" });
  assert.equal(unknownAnchor.ok, false);
  assert.match(unknownAnchor.error, /Message msg_missing was not found/);
});

test("忽略 model-only 用户消息、system-reminder 与不可读 part", () => {
  const modelOnly = userMessage("msg_1", "needle in model only", { visibility: "model-only" });
  const reminder = userMessage("msg_2", "<system-reminder>needle</system-reminder>");
  const reasoningOnly = {
    info: {
      id: "msg_3",
      sessionID: SESSION_ID,
      role: "assistant",
      time: { created: 1_700_000_000_000 },
      parentID: "msg_parent",
      agent: "default",
    },
    parts: [
      {
        id: "prt_reasoning",
        sessionID: SESSION_ID,
        messageID: "msg_3",
        type: "reasoning",
        text: "needle hidden reasoning",
      },
    ],
  };
  const visible = userMessage("msg_4", "needle visible");

  const result = build([modelOnly, reminder, reasoningOnly, visible], { query: "needle" });
  assert.equal(result.ok, true);
  assert.equal(result.matchCount, 1);
  assert.match(result.content, /\[4\] user msg_4/);
  assert.doesNotMatch(result.content, /needle in model only/);
  assert.doesNotMatch(result.content, /needle hidden reasoning/);
  assert.doesNotMatch(result.content, /system-reminder/);
  assert.equal(result.messageCount, 4);
  assert.equal(result.readableMessageCount, 1); // 仅 msg_4 有可读正文

  const onlyUnreadable = build([modelOnly, reminder, reasoningOnly], { query: "needle" });
  assert.equal(onlyUnreadable.ok, true);
  assert.equal(onlyUnreadable.selectedMessageCount, 0);
  assert.match(onlyUnreadable.content, /No readable transcript content/);
});

test("handler 输出契约、not_found、读取异常与不触碰模型", async () => {
  const messages = [
    userMessage("msg_1", "alpha keyword"),
    assistantMessage("msg_2", "beta keyword"),
  ];

  const search = await runHandler({ sessionId: SESSION_ID, query: "keyword", limit: 1 }, messages);
  assert.equal(search.output.status, "success");
  assert.equal(search.output.source, "local");
  assert.equal(search.output.strategy, "relevant");
  assert.equal(search.output.matchCount, 2);
  assert.equal(search.output.selectedMessageCount, 1);
  assert.equal(search.output.truncated, true);
  assert.ok(search.output.nextCursor);
  assert.match(search.modelContent, /ReadSessionContext returned local context/);
  assert.match(search.modelContent, /Matched messages: 2\./);
  assert.match(search.modelContent, /Next cursor:/);

  const handoff = await runHandler({ sessionId: SESSION_ID, strategy: "handoff" }, messages);
  assert.equal(handoff.output.status, "success");
  assert.equal(handoff.output.strategy, "handoff");
  assert.equal(handoff.output.query, undefined);
  assert.equal(handoff.output.selectedMessageCount, 2);
  assert.match(handoff.modelContent, /Strategy: handoff/);

  const notFound = await runHandler({ sessionId: "sess_missing", query: "keyword" }, messages);
  assert.equal(notFound.output.status, "not_found");
  assert.equal(notFound.output.source, "none");

  const missingQuery = await runHandler({ sessionId: SESSION_ID }, messages);
  assert.equal(missingQuery.output.status, "failed");
  assert.match(missingQuery.output.error, /query is required/);
  assert.match(missingQuery.modelContent, /ReadSessionContext failed/);

  const badRegex = await runHandler({ sessionId: SESSION_ID, query: "(", regex: true }, messages);
  assert.equal(badRegex.output.status, "failed");
  assert.match(badRegex.output.error, /Invalid regular expression/);

  const failingContext = {
    sessionStore: {
      getSession: async () => SESSION,
      messages: async () => {
        throw new Error("disk read exploded");
      },
    },
    abortSignal: new AbortController().signal,
    toolCallId: "call_fail",
  };
  const failedRead = await readSessionContextHandler(
    { sessionId: SESSION_ID, query: "keyword" },
    failingContext,
  );
  assert.equal(failedRead.status, "failed");
  assert.equal(failedRead.error, "disk read exploded");
  assert.equal(failedRead.source, "none");
});

test("对外 JSON Schema 暴露新检索参数与输出字段", () => {
  for (const key of [
    "sessionId",
    "strategy",
    "query",
    "regex",
    "caseSensitive",
    "context",
    "limit",
    "beforeMessageId",
    "afterMessageId",
    "cursor",
    "maxTokens",
  ]) {
    assert.ok(key in ReadSessionContextInputJsonSchema.properties, `input schema missing ${key}`);
  }
  assert.ok(!(ReadSessionContextInputJsonSchema.required ?? []).includes("query"));
  for (const key of ["matchCount", "nextCursor", "source", "references"]) {
    assert.ok(key in ReadSessionContextOutputJsonSchema.properties, `output schema missing ${key}`);
  }
  const sourceEnum = ReadSessionContextOutputJsonSchema.properties.source.enum;
  assert.ok(sourceEnum.includes("local"));
  assert.ok(!sourceEnum.includes("lite"));
});

test("提醒文案与工具描述使用关键词检索语义", () => {
  const reminder = buildReferencedSessionContextReminderBody(
    "please check #sess_b8505f26-4dc2-4d85-9937-7e5367789a92",
  );
  assert.ok(reminder);
  assert.match(reminder, /short search keywords in query/);
  assert.match(reminder, /raw matched messages without model summarization/);
  assert.match(reminder, /nextCursor/);

  const instructions = readSessionContextToolEntry.metadata.modelInstructions.join("\n");
  assert.match(instructions, /not a natural-language question/);
  assert.match(instructions, /every keyword/);
  assert.match(instructions, /strategy='handoff'/);
  assert.doesNotMatch(readSessionContextToolEntry.metadata.description, /summar/i);
});

test("formatReadSessionContextModelContent 对 not_found 与 failed 的文案", () => {
  assert.equal(
    formatReadSessionContextModelContent({
      status: "not_found",
      sessionId: "sess_x",
      strategy: "relevant",
      source: "none",
      content: "no",
      messageCount: 0,
      truncated: false,
    }),
    "Session sess_x was not found.",
  );
  const failed = formatReadSessionContextModelContent({
    status: "failed",
    sessionId: "sess_x",
    strategy: "relevant",
    source: "none",
    content: "Could not run.",
    messageCount: 0,
    truncated: false,
    error: "boom",
  });
  assert.match(failed, /ReadSessionContext failed for sess_x\./);
  assert.match(failed, /Error: boom/);
});
