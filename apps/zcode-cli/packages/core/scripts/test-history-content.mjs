#!/usr/bin/env node
/**
 * History 虚拟文件系统文件内容渲染验收（docs/iterations/history-tool/spec.md，T-H5）。
 *
 * 覆盖：
 *   - 消息文件头字段（# Message 0001 · user、messageId、role、createdAt）；
 *   - 工具调用/结果呈现工具名、输入、输出；
 *   - ignored / system-reminder / synthetic / reasoning 等 part 不进入文件；
 *   - full 模式不做预览截断；
 *   - 会话/分支 meta 字段齐全与 discarded 说明文字。
 *
 * 运行方式：`tsx --test scripts/test-history-content.mjs`
 */

import assert from "node:assert/strict";
import { test } from "node:test";

const { renderSessionMeta, renderBranchMeta, renderMessageFile } = await import(
  "../src/session-context/history-content.js"
);

const SESSION_ID = "sess_0123456789abcdef";
const CREATED = Date.UTC(2026, 11, 18, 10, 0, 0);
const UPDATED = Date.UTC(2026, 11, 18, 11, 0, 0);
const ARCHIVED = Date.UTC(2026, 11, 18, 12, 0, 0);

const SESSION = {
  id: SESSION_ID,
  projectID: "proj_1",
  workspaceID: "ws_1",
  parentID: "sess_parent",
  taskType: "fork",
  slug: "target",
  directory: "D:/proj/target",
  path: "/workspace/target",
  title: "Target session",
  version: "1.0.0",
  time: { created: CREATED, updated: UPDATED, archived: ARCHIVED },
  revert: {
    messageID: "msg_revert",
    targetMessageID: "msg_target",
    branchCutAfterMessageID: "msg_cut",
    branchGeneration: 2,
  },
};

let partSeq = 0;
function part(type, fields = {}) {
  partSeq += 1;
  return {
    id: `prt_${partSeq}`,
    sessionID: SESSION_ID,
    messageID: "msg_placeholder",
    type,
    ...fields,
  };
}

function textPart(text, extra = {}) {
  return part("text", { text, ...extra });
}

function userMessage(id, parts, extra = {}) {
  return {
    info: {
      id,
      sessionID: SESSION_ID,
      role: "user",
      time: { created: CREATED },
      agent: "default",
      ...extra,
    },
    parts,
  };
}

test("消息文件头字段与 LF 行尾", () => {
  const rendered = renderMessageFile(userMessage("msg_1", [textPart("Hello")]), 1);
  const lines = rendered.split("\n");
  assert.equal(lines[0], "# Message 0001 · user");
  assert.equal(lines[1], "");
  assert.equal(lines[2], "- messageId: msg_1");
  assert.equal(lines[3], "- role: user");
  assert.equal(lines[4], `- createdAt: ${new Date(CREATED).toISOString()}`);
  assert.equal(lines[6], "Hello");
  assert.ok(!rendered.includes("\r"), "rendered message file must use LF");

  const padded = renderMessageFile(
    {
      info: {
        id: "msg_10",
        sessionID: SESSION_ID,
        role: "assistant",
        time: { created: UPDATED },
        parentID: "msg_1",
        mode: "normal",
        agent: "default",
        path: { cwd: "D:/proj/target", root: "D:/proj/target" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [textPart("Reply")],
    },
    10,
  );
  assert.match(padded, /^# Message 0010 · assistant\n/);
  assert.match(padded, /- role: assistant/);

  const wide = renderMessageFile(userMessage("msg_10000", [textPart("Wide")]), 10000);
  assert.match(wide, /^# Message 10000 · user\n/);
});

test("工具调用/结果呈现工具名、输入、输出，且不截断长正文", () => {
  const longText = `TEXT_START_${"x".repeat(12_000)}_TEXT_END`;
  const longOutput = `OUTPUT_START_${"y".repeat(9_000)}_OUTPUT_END`;
  const message = {
    info: {
      id: "msg_2",
      sessionID: SESSION_ID,
      role: "assistant",
      time: { created: CREATED },
      parentID: "msg_1",
      mode: "normal",
      agent: "default",
      path: { cwd: "D:/proj/target", root: "D:/proj/target" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [
      textPart(longText),
      part("tool", {
        callID: "call_1",
        tool: "Bash",
        state: {
          status: "completed",
          input: { command: "echo hi" },
          output: longOutput,
          title: "echo hi",
          metadata: {},
          time: { start: CREATED, end: CREATED + 1 },
        },
      }),
      part("tool", {
        callID: "call_2",
        tool: "Read",
        state: {
          status: "error",
          input: { filePath: "missing.txt" },
          error: "ENOENT: missing.txt",
          time: { start: CREATED, end: CREATED + 1 },
        },
      }),
    ],
  };

  const rendered = renderMessageFile(message, 2);
  assert.match(rendered, /^# Message 0002 · assistant\n/);
  assert.ok(rendered.includes(longText), "long text part must not be preview-truncated");
  assert.ok(rendered.includes(longOutput), "long tool output must not be preview-truncated");
  assert.ok(!rendered.includes("...[truncated]"));
  assert.match(rendered, /Tool Bash completed/);
  assert.match(rendered, /input: \{"command":"echo hi"\}/);
  assert.match(rendered, /output: OUTPUT_START_/);
  assert.match(rendered, /Tool Read error/);
  assert.match(rendered, /input: \{"filePath":"missing\.txt"\}/);
  assert.match(rendered, /error: ENOENT: missing\.txt/);
});

test("被过滤的 part 不进入消息文件", () => {
  const message = userMessage("msg_3", [
    textPart("VISIBLE_MARKER"),
    textPart("IGNORED_MARKER", { ignored: true }),
    textPart("<system-reminder>REMINDER_MARKER</system-reminder>"),
    textPart("SYNTHETIC_MARKER", { synthetic: true, metadata: { source: "todo_reminder" } }),
    part("reasoning", { text: "REASONING_MARKER", time: { start: CREATED } }),
    part("timeline", { display: "separator", status: "completed" }),
    part("snapshot", { snapshot: "SNAPSHOT_MARKER" }),
    part("step-start", {}),
    textPart("DUPLICATED_MARKER", { id: "prt_dup" }),
    textPart("DUPLICATED_MARKER", { id: "prt_dup" }),
  ]);

  const rendered = renderMessageFile(message, 3);
  assert.ok(rendered.includes("VISIBLE_MARKER"));
  assert.equal(rendered.split("DUPLICATED_MARKER").length - 1, 1, "duplicate part id must dedupe");
  for (const marker of [
    "IGNORED_MARKER",
    "REMINDER_MARKER",
    "SYNTHETIC_MARKER",
    "REASONING_MARKER",
    "SNAPSHOT_MARKER",
  ]) {
    assert.ok(!rendered.includes(marker), `${marker} must be filtered out`);
  }
});

test("会话 meta 字段齐全、时间 ISO 8601 与 missingParentId", () => {
  const rendered = renderSessionMeta({
    session: SESSION,
    activeMessageCount: 7,
    hiddenMessageCount: 2,
    missingParent: true,
  });
  assert.equal(
    rendered,
    [
      "# Session meta",
      "",
      `- id: ${SESSION_ID}`,
      "- title: Target session",
      "- parentId: sess_parent",
      "- taskType: fork",
      "- workspaceId: ws_1",
      "- directory: D:/proj/target",
      "- path: /workspace/target",
      `- createdAt: ${new Date(CREATED).toISOString()}`,
      `- updatedAt: ${new Date(UPDATED).toISOString()}`,
      `- archivedAt: ${new Date(ARCHIVED).toISOString()}`,
      "- branchGeneration: 2",
      "- messageCount: 7",
      "- hiddenMessageCount: 2",
      "- missingParentId: sess_parent",
    ].join("\n"),
  );
  assert.ok(!rendered.includes("\r"));

  const minimal = {
    ...SESSION,
    parentID: undefined,
    workspaceID: undefined,
    path: undefined,
    revert: undefined,
    time: { created: CREATED, updated: UPDATED },
  };
  const plain = renderSessionMeta({
    session: minimal,
    activeMessageCount: 0,
    hiddenMessageCount: 0,
    missingParent: false,
  });
  assert.match(plain, /- parentId: none/);
  assert.match(plain, /- workspaceId: none/);
  assert.match(plain, /- path: none/);
  assert.match(plain, /- archivedAt: none/);
  assert.match(plain, /- branchGeneration: 0/);
  assert.ok(!plain.includes("missingParentId"));
});

test("分支 meta：活跃分支与 discarded 说明文字", () => {
  const active = renderBranchMeta({ session: SESSION, branch: "active", messageCount: 4 });
  assert.equal(
    active,
    [
      "# Branch meta",
      "",
      "- generation: 2",
      "- active: true",
      "- kind: active",
      "- messageCount: 4",
      "- rewindTargetMessageId: msg_target",
      "- branchCutAfterMessageId: msg_cut",
    ].join("\n"),
  );
  assert.ok(!active.includes("残留消息"));

  const discarded = renderBranchMeta({ session: SESSION, branch: "discarded", messageCount: 3 });
  assert.match(discarded, /- generation: none/);
  assert.match(discarded, /- active: false/);
  assert.match(discarded, /- kind: discarded/);
  assert.match(discarded, /- messageCount: 3/);
  assert.match(discarded, /残留消息，无法还原为具体历史 rewind 代次/);

  const noRevert = {
    ...SESSION,
    revert: undefined,
  };
  const fresh = renderBranchMeta({ session: noRevert, branch: "active", messageCount: 0 });
  assert.match(fresh, /- generation: 0/);
  assert.match(fresh, /- rewindTargetMessageId: none/);
  assert.match(fresh, /- branchCutAfterMessageId: none/);
});
