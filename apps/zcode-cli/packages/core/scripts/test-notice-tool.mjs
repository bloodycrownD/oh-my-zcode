#!/usr/bin/env node
/**
 * Notice 便签工具验收：契约与上限、read/write 语义、注册与只读边界、
 * 每轮提醒体的构造与来源登记、真 SQLite 持久化
 * （docs/iterations/notice/spec.md T-N1..T-N4）。
 *
 * 运行：`pnpm run test:notice-tool`（在 apps/zcode-cli/packages/core 目录）
 */

import assert from "node:assert/strict";
import { test } from "node:test";

const {
  CoreErrorType,
  NOTICE_MAX_CHARS,
  NOTICE_TOOL_NAME,
  NoticeInputJsonSchema,
  NoticeInputSchema,
  NoticeOutputJsonSchema,
  NoticeOutputSchema,
  SESSION_ENTRY_NOTICE,
} = await import("@zcode/contracts");
const { SYSTEM_REMINDER_PER_REQUEST_SOURCES } = await import("../src/system-reminder/source.js");
const { noticeToolEntry } = await import("../src/tool/handlers/notice.js");
const { builtInTools, registerBuiltInTools } = await import("../src/tool/handlers/index.js");
const { READ_ONLY_TOOLS } = await import("../src/tool/scheduler.js");
const { validateJsonSchemaValue } = await import("../src/tool/json-schema.js");
const { buildNoticeReminderBody } = await import("../src/runtime/helpers/runtime-reminders.js");
const { systemReminderRuntimeMetadata, isRuntimeAttachmentEntry } =
  await import("../src/agent/message-history.js");

const BASE_TIME = 1_700_000_000_000;

function makeStore(initial = []) {
  const entries = [...initial];
  const writes = [];
  return {
    entries,
    writes,
    sessionEntries: async (input) =>
      entries.filter(
        (entry) => entry.sessionID === input.sessionID && (!input.type || entry.type === input.type),
      ),
    saveSessionEntry: async (entry) => {
      writes.push(entry);
      entries.push(entry);
    },
  };
}

function contextFor(store, options = {}) {
  return {
    sessionStore: store,
    abortSignal: options.abortSignal ?? new AbortController().signal,
    toolCallId: options.toolCallId ?? "call_notice",
    sessionId: options.sessionId ?? "sess_notice",
  };
}

const entry = (sessionId, content, id) => ({
  id,
  sessionID: sessionId,
  type: SESSION_ENTRY_NOTICE,
  touchSession: false,
  time: { created: BASE_TIME, updated: BASE_TIME },
  data: { content },
});

// ─── T-N1 契约与上限 ───────────────────────────────────────────

test("T-N1 契约：action 只读/写入两种，content 上限 4000，超过即拒绝", async () => {
  assert.equal(NOTICE_MAX_CHARS, 4_000);
  assert.equal(noticeToolEntry.metadata.name, NOTICE_TOOL_NAME);
  assert.deepEqual(NoticeInputSchema.shape.action.options, ["read", "write"]);

  NoticeInputSchema.parse({ action: "read" });
  NoticeInputSchema.parse({ action: "write" });
  NoticeInputSchema.parse({ action: "write", content: "x".repeat(NOTICE_MAX_CHARS) });
  assert.equal(NoticeInputSchema.safeParse({ action: "write", content: "x".repeat(NOTICE_MAX_CHARS + 1) }).success, false);
  assert.equal(NoticeInputSchema.safeParse({ action: "purge" }).success, false);

  assert.ok(validateJsonSchemaValue(NoticeInputJsonSchema, { action: "write", content: "a" }));
  assert.ok(validateJsonSchemaValue(NoticeOutputJsonSchema, { action: "read", content: "", charCount: 0, summary: "s" }));
});

// ─── T-N2 read / write 语义 ────────────────────────────────────

test("T-N2 读写：初始为空，write 整份覆盖并落 runtime/notice，read 返回最后一份，空串清空", async () => {
  const store = makeStore();
  const context = contextFor(store);

  const first = NoticeOutputSchema.parse(await noticeToolEntry.handler({ action: "read" }, context));
  assert.equal(first.content, "");
  assert.equal(first.charCount, 0);
  assert.match(first.summary, /empty/);

  await noticeToolEntry.handler({ action: "write", content: "写代码使用 either" }, context);
  await noticeToolEntry.handler({ action: "write", content: "2. 提交前跑 lint" }, context);
  assert.equal(store.writes.length, 2);
  for (const saved of store.writes) {
    assert.equal(saved.type, SESSION_ENTRY_NOTICE);
    assert.equal(saved.sessionID, "sess_notice");
    assert.equal(saved.touchSession, false, "写便签不刷新会话的最近时间");
  }

  const latest = await noticeToolEntry.handler({ action: "read" }, context);
  assert.equal(NoticeOutputSchema.parse(latest).content, "2. 提交前跑 lint");

  await noticeToolEntry.handler({ action: "write", content: "" }, context);
  const cleared = NoticeOutputSchema.parse(await noticeToolEntry.handler({ action: "read" }, context));
  assert.equal(cleared.content, "");
  assert.match(cleared.summary, /empty/);
});

test("T-N2 隔离与校验：便签按 session 隔离；write 缺少 content 报 InvalidInput；store 不支持 entry 报配置错误", async () => {
  const store = makeStore([entry("sess_other", "别人的便签", "e_other")]);
  const own = await noticeToolEntry.handler({ action: "read" }, contextFor(store));
  assert.equal(own.content, "", "读不到别的会话的便签");

  await assert.rejects(
    noticeToolEntry.handler({ action: "write" }, contextFor(store)),
    (error) => error?.type === CoreErrorType.InvalidInput && error.recoverable === true,
  );

  const bare = contextFor({});
  await assert.rejects(
    noticeToolEntry.handler({ action: "read" }, bare),
    (error) => error?.type === CoreErrorType.ConfigurationError,
  );
});

// ─── T-N3 注册与安全边界 ───────────────────────────────────────

test("T-N3 注册：进入 builtInTools，低风险、不需确认、非只读、会话作用域", () => {
  assert.ok(builtInTools.includes(noticeToolEntry));
  assert.ok(!READ_ONLY_TOOLS.has(NOTICE_TOOL_NAME));
  assert.equal(noticeToolEntry.metadata.needsApproval, false);
  assert.equal(noticeToolEntry.metadata.riskLevel, "low");
  assert.equal(noticeToolEntry.metadata.sideEffectScope, "session");
  assert.equal(noticeToolEntry.permission.needsApproval, false);
  assert.deepEqual([...noticeToolEntry.permission.alwaysAllowPatternSources], ["toolName"]);
  const registered = [];
  registerBuiltInTools({ register: (entry) => registered.push(entry.metadata.name) });
  assert.ok(registered.includes(NOTICE_TOOL_NAME));
  const filtered = [];
  registerBuiltInTools(
    { register: (entry) => filtered.push(entry.metadata.name) },
    { disallowedTools: [NOTICE_TOOL_NAME] },
  );
  assert.ok(!filtered.includes(NOTICE_TOOL_NAME));
  assert.match(noticeToolEntry.metadata.description, /TodoWrite/, "描述要说明进度用 TodoWrite");
});

// ─── T-N4 每轮提醒体 ───────────────────────────────────────────

test("T-N4 提醒：来源 notice 按需逐轮；空便签不产出提醒体，非空时说明加原文", async () => {
  assert.ok(SYSTEM_REMINDER_PER_REQUEST_SOURCES.includes("notice"));
  const { getSystemReminderDescriptor } = await import(
    "../src/system-reminder/source.js"
  );
  const descriptor = getSystemReminderDescriptor("notice");
  assert.ok(descriptor);
  assert.ok(!descriptor.preCreatedAtOrigin);

  assert.equal(buildNoticeReminderBody(""), "");
  assert.equal(buildNoticeReminderBody("   \n  "), "");
  const body = buildNoticeReminderBody("1. 写代码使用 either");
  assert.ok(body.startsWith("This is the notice you wrote for this session."));
  assert.ok(body.endsWith("\n\n1. 写代码使用 either"));

  const attachment = {
    kind: "attachment",
    content: body,
    metadata: systemReminderRuntimeMetadata("notice"),
  };
  assert.ok(isRuntimeAttachmentEntry(attachment));
  assert.equal(attachment.metadata.source, "notice");
});

// ─── 真 SQLite 持久化 ──────────────────────────────────────────

test("真 SQLite：写入后按 sessionID + type 读回，写入不改动会话的 updated", async () => {
  const { openStartupSqliteSessionStore } = await import(
    new URL("../../adapters/src/storage/session-store/sqlite-session-store.ts", import.meta.url).href
  );
  const store = openStartupSqliteSessionStore({ dbPath: ":memory:" });
  try {
    await store.createSession({
      id: "sess_sql_notice",
      projectID: "prj_sql",
      taskType: "interactive",
      slug: "sql-notice",
      directory: "D:/sql",
      path: "D:/sql/notice",
      title: "SQLite notice",
      version: "0.0.0",
      time: { created: BASE_TIME, updated: BASE_TIME },
    });
    await noticeToolEntry.handler(
      { action: "write", content: "便签 A" },
      contextFor(store, { sessionId: "sess_sql_notice" }),
    );
    await noticeToolEntry.handler(
      { action: "write", content: "便签 B" },
      contextFor(store, { sessionId: "sess_sql_notice" }),
    );

    const read = await noticeToolEntry.handler(
      { action: "read" },
      contextFor(store, { sessionId: "sess_sql_notice" }),
    );
    assert.equal(read.content, "便签 B");

    const rows = await store.sessionEntries({ sessionID: "sess_sql_notice", type: SESSION_ENTRY_NOTICE });
    assert.equal(rows.length, 2);
    assert.deepEqual(
      rows.map((row) => row.data.content),
      ["便签 A", "便签 B"],
    );
    const session = await store.getSession("sess_sql_notice");
    assert.equal(session.time.updated, BASE_TIME, "写便签不应刷新会话的最近时间");
  } finally {
    store.close();
  }
});
