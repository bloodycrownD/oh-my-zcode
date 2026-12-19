#!/usr/bin/env node
/**
 * History 虚拟文件系统工具验收：list/read/glob/grep 纯实现、History handler、
 * 注册/安全边界与真 SQLite 集成（docs/iterations/history-tool/spec.md T-H1、T-H6..T-H15）。
 *
 * 运行：`pnpm run test:history-tool`（在 apps/zcode-cli/packages/core 目录）
 */

import assert from "node:assert/strict";
import { test } from "node:test";

const {
  CoreErrorType,
  HISTORY_OUTPUT_MAX_BYTES,
  HISTORY_TOOL_NAME,
  HistoryGlobParamSchema,
  HistoryGrepParamSchema,
  HistoryInputJsonSchema,
  HistoryInputSchema,
  HistoryListParamSchema,
  HistoryOutputJsonSchema,
  HistoryOutputSchema,
  HistoryReadParamSchema,
} = await import("@zcode/contracts");
const { listHistory, readHistory, globHistory, grepHistory } =
  await import("../src/session-context/history-search.js");
const { formatHistoryModelContent } = await import("../src/session-context/history-format.js");
const { validateJsonSchemaValue } = await import("../src/tool/json-schema.js");
const { renderMessageFile } = await import("../src/session-context/history-content.js");
const { historyToolEntry } = await import("../src/tool/handlers/history.js");
const { buildReferencedSessionContextReminderBody } =
  await import("../src/session-context/references.js");
const { executeTurnCommand } = await import("../src/runtime/methods/turn.ts");
const { builtInTools, registerBuiltInTools } = await import("../src/tool/handlers/index.js");
const { READ_ONLY_TOOLS } = await import("../src/tool/scheduler.js");
const { EXPLORE_AGENT_ALLOWED_TOOLS, EXPLORE_AGENT_EMBEDDED_SEARCH_ALLOWED_TOOLS } =
  await import("../src/subagent/explore-tools.js");
const { workflowActorToolPolicy } = await import(
  new URL("../../bootstrap/src/app/workflow-actor-tools.ts", import.meta.url).href
);

const historyHandler = historyToolEntry.handler;
const BASE_TIME = 1_700_000_000_000;

function utf8Bytes(text) {
  return Buffer.byteLength(text, "utf8");
}

function assertWithinBudget(output, modelContent) {
  const jsonBytes = utf8Bytes(JSON.stringify(output));
  const modelBytes = utf8Bytes(modelContent);
  assert.ok(jsonBytes <= HISTORY_OUTPUT_MAX_BYTES, `JSON output ${jsonBytes} exceeds budget`);
  assert.ok(modelBytes <= HISTORY_OUTPUT_MAX_BYTES, `model content ${modelBytes} exceeds budget`);
}

// ── 夹具 ──────────────────────────────────────────────────────────────────

function sessionInfo(id, options = {}) {
  const { parentID, taskType = "interactive", title = id, updated = BASE_TIME, revert } = options;
  const info = {
    id,
    projectID: "prj_test",
    taskType,
    slug: id,
    directory: "D:/proj",
    path: `D:/proj/${id}`,
    title,
    version: "0.0.0",
    time: { created: BASE_TIME, updated },
  };
  if (parentID !== undefined) info.parentID = parentID;
  if (revert !== undefined) info.revert = revert;
  return info;
}

let partCounter = 0;
function textPart(sessionId, messageId, text) {
  partCounter += 1;
  return {
    id: `prt_${partCounter}`,
    sessionID: sessionId,
    messageID: messageId,
    type: "text",
    text,
  };
}

function messageWithParts(sessionId, role, id, parts, extra = {}) {
  const { parentID, ...rest } = extra;
  const created = BASE_TIME + 1_000;
  const info = {
    id,
    sessionID: sessionId,
    role,
    time: role === "assistant" ? { created, completed: created + 100 } : { created },
    agent: "zcode-agent",
    ...rest,
  };
  if (role === "assistant") {
    Object.assign(info, {
      parentID: parentID ?? "msg_parent",
      mode: "build",
      path: { cwd: "D:/proj", root: "D:/proj" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    });
  }
  return { info, parts };
}

function textMessage(sessionId, role, id, text, extra = {}) {
  return messageWithParts(sessionId, role, id, [textPart(sessionId, id, text)], extra);
}

function makeStore(data, calls = { listSessions: [], messages: [] }) {
  return {
    listSessions: async (input) => {
      calls.listSessions.push(input);
      return data.sessions;
    },
    messages: async (input) => {
      calls.messages.push(input);
      return data.messagesBySession[input.sessionID] ?? [];
    },
  };
}

function makeLoader(data) {
  return {
    loadSessions: async () => data.sessions,
    loadMessages: async (sessionId) => data.messagesBySession[sessionId] ?? [],
  };
}

/** 多个关键词分别检索后合并（替代原正则的交替语法）。 */
async function grepUnion(run, patterns) {
  const seen = new Map();
  for (const pattern of patterns) {
    const output = await run(pattern);
    const matches = output.matches ?? output.output.matches;
    for (const match of matches) seen.set(`${match.path}:${match.line}`, match);
  }
  return [...seen.values()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line,
  );
}

async function runHistory(input, data, options = {}) {
  const calls = { listSessions: [], messages: [] };
  const context = {
    sessionStore: options.sessionStore ?? makeStore(data, calls),
    abortSignal: options.abortSignal ?? new AbortController().signal,
    toolCallId: options.toolCallId ?? "call_test",
    sessionId: options.sessionId ?? "sess_root",
  };
  let modelAccesses = 0;
  Object.defineProperty(context, "model", {
    get() {
      modelAccesses += 1;
      throw new Error("History must not use a model");
    },
  });
  const output = await historyHandler(input, context);
  const parsed = HistoryOutputSchema.parse(output);
  const modelContent = historyToolEntry.formatModelContent(output);
  assert.equal(modelAccesses, 0, "History must not touch context.model");
  return { output, parsed, modelContent, calls };
}

function standardData() {
  const sessions = [
    sessionInfo("sess_root", { updated: BASE_TIME + 300, title: "Root session" }),
    sessionInfo("sess_other", { updated: BASE_TIME + 400, title: "Other root" }),
    sessionInfo("sess_orphan", {
      parentID: "sess_missing_parent",
      taskType: "subagent_child",
      updated: BASE_TIME + 350,
      title: "Orphan session",
    }),
    sessionInfo("sess_child", {
      parentID: "sess_root",
      taskType: "subagent_child",
      updated: BASE_TIME + 220,
      title: "Child worker",
    }),
    sessionInfo("sess_side", {
      parentID: "sess_root",
      taskType: "selection_side_chat",
      updated: BASE_TIME + 180,
      title: "Side chat",
    }),
    sessionInfo("sess_grandchild", {
      parentID: "sess_child",
      taskType: "workflow_child",
      updated: BASE_TIME + 140,
      title: "Grandchild worker",
    }),
    sessionInfo("sess_fork", {
      parentID: "sess_root",
      taskType: "fork",
      updated: BASE_TIME + 260,
      title: "Fork branch",
    }),
  ];
  const messagesBySession = {
    sess_root: [
      textMessage("sess_root", "user", "msg_root_1", "root first question alpha"),
      messageWithParts(
        "sess_root",
        "assistant",
        "msg_root_2",
        [
          textPart("sess_root", "msg_root_2", "root first answer beta"),
          {
            id: "prt_reasoning_std",
            sessionID: "sess_root",
            messageID: "msg_root_2",
            type: "reasoning",
            text: "needle hidden reasoning",
          },
          {
            id: "prt_ignored_std",
            sessionID: "sess_root",
            messageID: "msg_root_2",
            type: "text",
            text: "needle ignored text",
            ignored: true,
          },
        ],
        { parentID: "msg_root_1" },
      ),
      textMessage("sess_root", "user", "msg_root_hidden", "hidden model only needle", {
        visibility: "model-only",
      }),
      textMessage("sess_root", "user", "msg_root_3", "root second question needle"),
      textMessage(
        "sess_root",
        "assistant",
        "msg_root_4",
        "line before\nroot second answer needle with more\nline after one\nline after two",
      ),
    ],
    sess_other: [
      textMessage("sess_other", "user", "msg_other_1", "other session zebra"),
      textMessage("sess_other", "assistant", "msg_other_2", "other answer"),
    ],
    sess_orphan: [textMessage("sess_orphan", "user", "msg_orphan_1", "orphan message")],
    sess_child: [
      textMessage("sess_child", "user", "msg_child_1", "child talking grape"),
      textMessage("sess_child", "assistant", "msg_child_2", "child answer"),
    ],
    sess_side: [textMessage("sess_side", "user", "msg_side_1", "side chat melon")],
    sess_grandchild: [textMessage("sess_grandchild", "user", "msg_grand_1", "grandchild plum")],
    sess_fork: [textMessage("sess_fork", "user", "msg_fork_1", "fork content kiwi")],
  };
  return { sessions, messagesBySession };
}

// ── T-H1 输入 schema ──────────────────────────────────────────────────────

test("T-H1 输入 schema 校验：四种 action 合法 param、拒绝非法输入、无 cursor/maxTokens 且 JSON Schema 与 runtime 一致", () => {
  const runtimeValid = (input) => HistoryInputSchema.safeParse(input).success;
  const schemaValid = (input) => validateJsonSchemaValue(input, HistoryInputJsonSchema).valid;
  const assertBothValid = (input, label) => {
    assert.equal(runtimeValid(input), true, `${label}: runtime parse should pass`);
    assert.equal(schemaValid(input), true, `${label}: JSON Schema should pass`);
  };
  const assertBothInvalid = (input, label) => {
    assert.equal(runtimeValid(input), false, `${label}: runtime parse should reject`);
    assert.equal(schemaValid(input), false, `${label}: JSON Schema should reject`);
  };

  // 模型侧 schema 是单一 object：顶层不得出现 oneOf（提供方对顶层 oneOf 不可靠，实测模型会把 param 传成字符串）。
  assert.equal(HistoryInputJsonSchema.type, "object");
  assert.equal(HistoryInputJsonSchema.oneOf, undefined);
  assert.deepEqual(HistoryInputJsonSchema.required, ["action", "param"]);
  assert.equal(HistoryInputJsonSchema.additionalProperties, false);
  assert.deepEqual(HistoryInputJsonSchema.properties.action.enum, ["read", "list", "glob", "grep"]);
  const modelParam = HistoryInputJsonSchema.properties.param;
  assert.equal(modelParam.type, "object");
  assert.equal(modelParam.additionalProperties, false);
  assert.deepEqual(Object.keys(modelParam.properties).sort(), [
    "-A",
    "-B",
    "-C",
    "-i",
    "-n",
    "glob",
    "head_limit",
    "limit",
    "mode",
    "offset",
    "output_mode",
    "path",
    "pattern",
  ]);
  for (const forbidden of ["cursor", "nextCursor", "maxTokens"]) {
    assert.ok(!(forbidden in HistoryInputJsonSchema.properties));
    assert.ok(!(forbidden in modelParam.properties));
  }
  const branches = HistoryInputSchema.options;
  assert.equal(branches.length, 4);
  const paramKeySets = {};
  for (const branch of branches) {
    const action = branch.shape.action.value;
    paramKeySets[action] = Object.keys(branch.shape.param.shape);
  }
  assert.deepEqual(paramKeySets.list, ["path", "limit", "offset"]);
  assert.deepEqual(paramKeySets.read, ["path", "offset", "limit"]);
  assert.deepEqual(paramKeySets.glob, ["pattern", "path", "limit", "offset"]);
  assert.deepEqual(paramKeySets.grep, [
    "pattern",
    "mode",
    "path",
    "glob",
    "output_mode",
    "-i",
    "-n",
    "-A",
    "-B",
    "-C",
    "head_limit",
    "offset",
  ]);
  // 模型侧只约束结构与取值范围并集，跨 action 的字段由运行时校验拒绝。
  assert.equal(schemaValid({ action: "list", param: { path: "/self", pattern: "x" } }), true);
  assert.equal(runtimeValid({ action: "list", param: { path: "/self", pattern: "x" } }), false);
  assert.equal(
    schemaValid({ action: "read", param: { path: "/self/meta.md", limit: 5000 } }),
    true,
  );
  assert.equal(schemaValid({ action: "list", param: { path: "/self", limit: 5001 } }), false);
  assert.equal(schemaValid({ action: "list", param: { path: "/self", cursor: "x" } }), false);
  assert.equal(schemaValid({ action: "list", param: "/self" }), false);
  assert.equal(schemaValid({ action: "purge", param: {} }), false);

  assertBothValid({ action: "list", param: {} }, "list minimal");
  assertBothValid(
    { action: "list", param: { path: "/self", limit: 1000, offset: 0 } },
    "list full",
  );
  assertBothValid({ action: "read", param: { path: "/self/meta.md" } }, "read minimal");
  assertBothValid(
    {
      action: "read",
      param: { path: "/sessions/sess_a/messages/0001.user.md", offset: 1, limit: 5000 },
    },
    "read full",
  );
  assertBothValid({ action: "glob", param: { pattern: "**/*.md" } }, "glob minimal");
  assertBothValid(
    {
      action: "glob",
      param: { pattern: "a".repeat(1000), path: "/sessions", limit: 1000, offset: 5 },
    },
    "glob full",
  );
  assertBothValid({ action: "grep", param: { pattern: "needle" } }, "grep minimal");
  assertBothValid(
    {
      action: "grep",
      param: {
        pattern: "n".repeat(4000),
        path: "/sessions",
        glob: "**/meta.md",
        output_mode: "count",
        "-i": true,
        "-n": false,
        "-A": 10,
        "-B": 10,
        "-C": 10,
        head_limit: 1000,
        offset: 0,
      },
    },
    "grep full",
  );

  const invalidCases = [
    [{ action: "list", param: {}, extra: true }, "unknown top-level field"],
    [{ action: "list", param: { path: "/", filter: "x" } }, "unknown param field"],
    [{ action: "list", param: {}, cursor: "abc" }, "top-level cursor"],
    [{ action: "read", param: { path: "/x" }, maxTokens: 100 }, "top-level maxTokens"],
    [{ action: "list", param: { cursor: "abc" } }, "param cursor"],
    [{ action: "grep", param: { pattern: "x", maxTokens: 100 } }, "param maxTokens"],
    [{ action: "grep", param: { pattern: "x", nextCursor: "abc" } }, "param nextCursor"],
    [{ action: "grep", param: { pattern: "x", context: 1 } }, "grep unsupported context key"],
    [{ action: "list" }, "missing param"],
    [{ param: {} }, "missing action"],
    [{ action: "read", param: {} }, "read missing path"],
    [{ action: "glob", param: {} }, "glob missing pattern"],
    [{ action: "grep", param: {} }, "grep missing pattern"],
    [{ action: "search", param: {} }, "unknown action"],
    [{ action: "list", param: { limit: 0 } }, "list limit below min"],
    [{ action: "list", param: { limit: 1001 } }, "list limit above max"],
    [{ action: "list", param: { offset: -1 } }, "list offset negative"],
    [{ action: "list", param: { limit: 1.5 } }, "list limit non-integer"],
    [{ action: "read", param: { path: "/x", offset: 0 } }, "read offset below min"],
    [{ action: "read", param: { path: "/x", limit: 0 } }, "read limit below min"],
    [{ action: "read", param: { path: "/x", limit: 5001 } }, "read limit above max"],
    [{ action: "glob", param: { pattern: "" } }, "glob empty pattern"],
    [{ action: "glob", param: { pattern: "a".repeat(1001) } }, "glob pattern too long"],
    [{ action: "glob", param: { pattern: "*", limit: 0 } }, "glob limit below min"],
    [{ action: "glob", param: { pattern: "*", limit: 1001 } }, "glob limit above max"],
    [{ action: "glob", param: { pattern: "*", offset: -1 } }, "glob offset negative"],
    [{ action: "grep", param: { pattern: "" } }, "grep empty pattern"],
    [{ action: "grep", param: { pattern: "a".repeat(4001) } }, "grep pattern too long"],
    [{ action: "grep", param: { pattern: "x", output_mode: "json" } }, "grep invalid output_mode"],
    [{ action: "grep", param: { pattern: "x", "-i": "yes" } }, "grep -i not boolean"],
    [{ action: "grep", param: { pattern: "x", "-n": 1 } }, "grep -n not boolean"],
    [{ action: "grep", param: { pattern: "x", "-A": 11 } }, "grep -A above max"],
    [{ action: "grep", param: { pattern: "x", "-B": -1 } }, "grep -B negative"],
    [{ action: "grep", param: { pattern: "x", "-C": 1.5 } }, "grep -C non-integer"],
    [{ action: "grep", param: { pattern: "x", head_limit: 0 } }, "grep head_limit below min"],
    [{ action: "grep", param: { pattern: "x", head_limit: 1001 } }, "grep head_limit above max"],
    [{ action: "grep", param: { pattern: "x", offset: -1 } }, "grep offset negative"],
  ];
  // 模型侧 schema 取各 action 的并集，按 action 才成立的必填项与上限只在运行时校验里拒绝。
  const runtimeOnlyInvalid = new Set([
    "read missing path",
    "glob missing pattern",
    "grep missing pattern",
    "list limit above max",
    "read offset below min",
    "glob limit above max",
    "glob pattern too long",
  ]);
  for (const [input, label] of invalidCases) {
    if (runtimeOnlyInvalid.has(label)) {
      assert.equal(runtimeValid(input), false, `${label}: runtime parse should reject`);
      assert.equal(schemaValid(input), true, `${label}: merged JSON Schema should accept`);
      continue;
    }
    assertBothInvalid(input, label);
  }
});

// ── T-H6 list ─────────────────────────────────────────────────────────────

test("T-H6 list：目录条目、排序、分页与文件当目录报错", async () => {
  const data = standardData();

  const root = await runHistory({ action: "list", param: {} }, data);
  assert.equal(root.output.status, "success");
  assert.equal(root.output.source, "local");
  assert.equal(root.output.truncated, false);
  assert.equal(root.output.totalCount, 1);
  assert.equal(root.output.nextOffset, undefined);
  assert.deepEqual(
    root.output.entries.map((entry) => [entry.name, entry.kind, entry.path]),
    [["sessions", "directory", "/sessions"]],
  );
  assert.equal(root.modelContent, "/sessions/");
  assert.deepEqual(root.calls.listSessions, [{ includeArchived: true }]);

  const sessionsDir = await runHistory({ action: "list", param: { path: "/sessions" } }, data);
  assert.deepEqual(
    sessionsDir.output.entries.map((entry) => entry.path),
    ["/sessions/sess_other", "/sessions/sess_orphan", "/sessions/sess_root"],
  );
  assert.ok(!("file" in sessionsDir.output.entries[0]));
  assert.match(sessionsDir.output.entries[1].summary, /Orphan session/);
  assert.match(sessionsDir.output.entries[1].summary, /missing parent/);

  const sessionDir = await runHistory(
    { action: "list", param: { path: "/sessions/sess_root" } },
    data,
  );
  assert.deepEqual(
    sessionDir.output.entries.map((entry) => entry.name),
    ["meta.md", "messages", "branches", "children", "forks"],
  );
  assert.deepEqual(
    sessionDir.output.entries.map((entry) => entry.kind),
    ["file", "directory", "directory", "directory", "directory"],
  );

  const messagesDir = await runHistory(
    { action: "list", param: { path: "/sessions/sess_root/messages" } },
    data,
  );
  assert.deepEqual(
    messagesDir.output.entries.map((entry) => entry.name),
    ["0001.user.md", "0002.assistant.md", "0003.user.md", "0004.assistant.md"],
  );
  assert.deepEqual(
    messagesDir.output.entries.map((entry) => entry.path),
    [
      "/sessions/sess_root/messages/0001.user.md",
      "/sessions/sess_root/messages/0002.assistant.md",
      "/sessions/sess_root/messages/0003.user.md",
      "/sessions/sess_root/messages/0004.assistant.md",
    ],
  );
  assert.equal(messagesDir.output.entries[0].summary, "user msg_root_1");
  assert.equal(messagesDir.output.entries[3].summary, "assistant msg_root_4");
  assert.equal(messagesDir.output.totalCount, 4);

  const branches = await runHistory(
    { action: "list", param: { path: "/sessions/sess_root/branches" } },
    data,
  );
  assert.deepEqual(
    branches.output.entries.map((entry) => [entry.name, entry.summary]),
    [["gen-0000", "active"]],
  );

  const children = await runHistory(
    { action: "list", param: { path: "/sessions/sess_root/children" } },
    data,
  );
  assert.deepEqual(
    children.output.entries.map((entry) => entry.path),
    ["/sessions/sess_root/children/sess_child", "/sessions/sess_root/children/sess_side"],
  );

  const forks = await runHistory(
    { action: "list", param: { path: "/sessions/sess_root/forks" } },
    data,
  );
  assert.deepEqual(
    forks.output.entries.map((entry) => entry.path),
    ["/sessions/sess_root/forks/sess_fork"],
  );

  const grandchild = await runHistory(
    { action: "list", param: { path: "/sessions/sess_root/children/sess_child/children" } },
    data,
  );
  assert.deepEqual(
    grandchild.output.entries.map((entry) => entry.path),
    ["/sessions/sess_root/children/sess_child/children/sess_grandchild"],
  );

  const page1 = await runHistory(
    { action: "list", param: { path: "/sessions/sess_root/messages", limit: 2, offset: 0 } },
    data,
  );
  assert.equal(page1.output.entries.length, 2);
  assert.equal(page1.output.totalCount, 4);
  assert.equal(page1.output.truncated, true);
  assert.equal(page1.output.nextOffset, 2);
  assert.match(page1.modelContent, /共 4 条，继续用 offset=2/);

  const page2 = await runHistory(
    { action: "list", param: { path: "/sessions/sess_root/messages", limit: 2, offset: 2 } },
    data,
  );
  assert.deepEqual(
    page2.output.entries.map((entry) => entry.name),
    ["0003.user.md", "0004.assistant.md"],
  );
  assert.equal(page2.output.truncated, false);
  assert.equal(page2.output.nextOffset, undefined);

  const selfList = await runHistory({ action: "list", param: { path: "/self/messages" } }, data, {
    sessionId: "sess_grandchild",
  });
  assert.deepEqual(
    selfList.output.entries.map((entry) => entry.path),
    ["/sessions/sess_root/children/sess_child/children/sess_grandchild/messages/0001.user.md"],
  );

  const fileAsDir = await runHistory(
    { action: "list", param: { path: "/sessions/sess_root/meta.md" } },
    data,
  );
  assert.equal(fileAsDir.output.status, "failed");
  assert.equal(fileAsDir.output.source, "none");
  assert.match(fileAsDir.output.error, /not a directory/i);
  assert.match(fileAsDir.modelContent, /^History list failed: /);

  const missing = await runHistory(
    { action: "list", param: { path: "/sessions/sess_missing" } },
    data,
  );
  assert.equal(missing.output.status, "not_found");
  assert.equal(missing.output.source, "none");
});

// ── T-H7 read ─────────────────────────────────────────────────────────────

test("T-H7 read：行 offset/limit、行号、续读拼接、not_found 与目录失败", async () => {
  const data = standardData();
  const filePath = "/sessions/sess_root/messages/0004.assistant.md";

  const full = await runHistory({ action: "read", param: { path: filePath } }, data);
  assert.equal(full.output.status, "success");
  assert.equal(full.output.source, "local");
  assert.equal(full.output.path, filePath);
  assert.equal(full.output.startLine, 1);
  assert.equal(full.output.endLine, 10);
  assert.equal(full.output.totalLines, 10);
  assert.equal(full.output.totalCount, 10);
  assert.equal(full.output.truncated, false);
  assert.equal(full.output.nextOffset, undefined);
  const fullLines = full.output.content.split("\n");
  assert.equal(fullLines.length, 10);
  assert.equal(fullLines[0], "# Message 0004 · assistant");
  assert.equal(fullLines[6], "line before");
  assert.equal(fullLines[7], "root second answer needle with more");
  assert.equal(fullLines[9], "line after two");
  assert.match(full.modelContent, /^History read .* \(lines 1-10 of 10\)/);
  assert.ok(full.modelContent.includes("1\t# Message 0004 · assistant"));
  assert.ok(full.modelContent.includes("8\troot second answer needle with more"));
  assert.doesNotMatch(full.modelContent, /继续用 offset=/);

  const meta = await runHistory(
    { action: "read", param: { path: "/sessions/sess_root/meta.md" } },
    data,
  );
  assert.match(meta.output.content, /- id: sess_root/);
  assert.match(meta.output.content, /- messageCount: 4/);
  assert.match(meta.output.content, /- hiddenMessageCount: 1/);
  assert.match(meta.output.content, /- branchGeneration: 0/);

  const page1 = await runHistory(
    { action: "read", param: { path: filePath, offset: 3, limit: 4 } },
    data,
  );
  assert.equal(page1.output.startLine, 3);
  assert.equal(page1.output.endLine, 6);
  assert.equal(page1.output.totalLines, 10);
  assert.equal(page1.output.truncated, true);
  assert.equal(page1.output.nextOffset, 7);
  assert.equal(page1.output.content, fullLines.slice(2, 6).join("\n"));
  assert.match(page1.modelContent, /共 10 行，继续用 offset=7/);

  const page2 = await runHistory(
    { action: "read", param: { path: filePath, offset: page1.output.nextOffset, limit: 4 } },
    data,
  );
  assert.equal(page2.output.startLine, 7);
  assert.equal(page2.output.endLine, 10);
  assert.equal(page2.output.truncated, false);
  assert.equal(page2.output.nextOffset, undefined);
  assert.equal(`${page1.output.content}\n${page2.output.content}`, fullLines.slice(2).join("\n"));

  const shortPage = await runHistory(
    { action: "read", param: { path: filePath, offset: 7, limit: 2 } },
    data,
  );
  assert.equal(shortPage.output.startLine, 7);
  assert.equal(shortPage.output.endLine, 8);
  assert.equal(shortPage.output.truncated, true);
  assert.equal(shortPage.output.nextOffset, 9);

  const beyond = await runHistory(
    { action: "read", param: { path: filePath, offset: 99, limit: 5 } },
    data,
  );
  assert.equal(beyond.output.status, "success");
  assert.equal(beyond.output.content, "");
  assert.equal(beyond.output.startLine, 99);
  assert.equal(beyond.output.endLine, 98);
  assert.equal(beyond.output.totalLines, 10);
  assert.equal(beyond.output.truncated, false);
  assert.equal(beyond.output.nextOffset, undefined);
  assert.match(beyond.modelContent, /no lines at offset 99 of 10/);

  const missingSession = await runHistory(
    { action: "read", param: { path: "/sessions/sess_missing/meta.md" } },
    data,
  );
  assert.equal(missingSession.output.status, "not_found");
  assert.equal(missingSession.output.source, "none");
  assert.equal(missingSession.output.path, "/sessions/sess_missing/meta.md");

  const missingOrdinal = await runHistory(
    { action: "read", param: { path: "/sessions/sess_root/messages/0009.user.md" } },
    data,
  );
  assert.equal(missingOrdinal.output.status, "not_found");

  const wrongRole = await runHistory(
    { action: "read", param: { path: "/sessions/sess_root/messages/0001.assistant.md" } },
    data,
  );
  assert.equal(wrongRole.output.status, "not_found");

  const dirRead = await runHistory(
    { action: "read", param: { path: "/sessions/sess_root/messages" } },
    data,
  );
  assert.equal(dirRead.output.status, "failed");
  assert.match(dirRead.output.error, /not a file/i);

  const relative = await runHistory(
    { action: "read", param: { path: "sessions/sess_root/meta.md" } },
    data,
  );
  assert.equal(relative.output.status, "failed");
  assert.match(relative.output.error, /absolute/i);

  const traversal = await runHistory(
    { action: "read", param: { path: "/sessions/../meta.md" } },
    data,
  );
  assert.equal(traversal.output.status, "failed");

  const selfRead = await runHistory({ action: "read", param: { path: "/self/meta.md" } }, data, {
    sessionId: "sess_child",
  });
  assert.equal(selfRead.output.status, "success");
  assert.equal(selfRead.output.path, "/sessions/sess_root/children/sess_child/meta.md");
});

// ── T-H8 glob ─────────────────────────────────────────────────────────────

test("T-H8 glob：*、**、?、起点目录、跨 children/forks/branches 与分页", async () => {
  const data = standardData();

  const messagesGlob = await runHistory(
    { action: "glob", param: { path: "/sessions/sess_root/messages", pattern: "*.md" } },
    data,
  );
  assert.equal(messagesGlob.output.status, "success");
  assert.equal(messagesGlob.output.totalCount, 4);
  assert.equal(messagesGlob.output.truncated, false);
  assert.deepEqual(messagesGlob.output.paths, [
    "/sessions/sess_root/messages/0001.user.md",
    "/sessions/sess_root/messages/0002.assistant.md",
    "/sessions/sess_root/messages/0003.user.md",
    "/sessions/sess_root/messages/0004.assistant.md",
  ]);

  const question = await runHistory(
    { action: "glob", param: { path: "/sessions/sess_root/messages", pattern: "000?.user.md" } },
    data,
  );
  assert.deepEqual(question.output.paths, [
    "/sessions/sess_root/messages/0001.user.md",
    "/sessions/sess_root/messages/0003.user.md",
  ]);

  const absolute = await runHistory(
    { action: "glob", param: { path: "/", pattern: "/sessions/sess_*/meta.md" } },
    data,
  );
  assert.deepEqual(absolute.output.paths, [
    "/sessions/sess_orphan/meta.md",
    "/sessions/sess_other/meta.md",
    "/sessions/sess_root/meta.md",
  ]);

  const direct = await runHistory(
    { action: "glob", param: { path: "/sessions/sess_root", pattern: "*" } },
    data,
  );
  assert.deepEqual(direct.output.paths, ["/sessions/sess_root/meta.md"]);

  const forkGlob = await runHistory(
    { action: "glob", param: { path: "/sessions/sess_root", pattern: "**/sess_fork/**" } },
    data,
  );
  assert.deepEqual(forkGlob.output.paths, [
    "/sessions/sess_root/forks/sess_fork/messages/0001.user.md",
    "/sessions/sess_root/forks/sess_fork/meta.md",
  ]);

  const grandchildGlob = await runHistory(
    {
      action: "glob",
      param: { path: "/sessions/sess_root", pattern: "**/sess_grandchild/meta.md" },
    },
    data,
  );
  assert.deepEqual(grandchildGlob.output.paths, [
    "/sessions/sess_root/children/sess_child/children/sess_grandchild/meta.md",
  ]);

  const page1 = await runHistory(
    {
      action: "glob",
      param: { path: "/sessions/sess_root/messages", pattern: "*.md", limit: 2, offset: 0 },
    },
    data,
  );
  assert.equal(page1.output.paths.length, 2);
  assert.equal(page1.output.totalCount, 4);
  assert.equal(page1.output.truncated, true);
  assert.equal(page1.output.nextOffset, 2);
  assert.match(page1.modelContent, /共 4 条，继续用 offset=2/);

  const page2 = await runHistory(
    {
      action: "glob",
      param: { path: "/sessions/sess_root/messages", pattern: "*.md", limit: 2, offset: 2 },
    },
    data,
  );
  assert.deepEqual(page2.output.paths, [
    "/sessions/sess_root/messages/0003.user.md",
    "/sessions/sess_root/messages/0004.assistant.md",
  ]);
  assert.equal(page2.output.truncated, false);
  assert.equal(page2.output.nextOffset, undefined);

  const beyond = await runHistory(
    {
      action: "glob",
      param: { path: "/sessions/sess_root/messages", pattern: "*.md", offset: 9, limit: 2 },
    },
    data,
  );
  assert.deepEqual(beyond.output.paths, []);
  assert.equal(beyond.output.totalCount, 4);
  assert.equal(beyond.output.truncated, false);

  const fileBase = await runHistory(
    { action: "glob", param: { path: "/sessions/sess_root/meta.md", pattern: "*" } },
    data,
  );
  assert.equal(fileBase.output.status, "failed");
  assert.match(fileBase.output.error, /not a directory/i);

  const missingBase = await runHistory(
    { action: "glob", param: { path: "/sessions/sess_missing", pattern: "*" } },
    data,
  );
  assert.equal(missingBase.output.status, "not_found");
});

// ── T-H9 grep ─────────────────────────────────────────────────────────────

test("T-H9 grep：正则、-i、排序与三种 output_mode", async () => {
  const data = standardData();
  const messagesPath = "/sessions/sess_root/messages";

  const content = await runHistory(
    { action: "grep", param: { path: messagesPath, pattern: "needle" } },
    data,
  );
  assert.equal(content.output.status, "success");
  assert.equal(content.output.source, "local");
  assert.equal(content.output.truncated, false);
  assert.equal(content.output.totalCount, 2);
  assert.ok(!("files" in content.output));
  assert.deepEqual(
    content.output.matches.map((match) => [match.path, match.line, match.text]),
    [
      ["/sessions/sess_root/messages/0003.user.md", 7, "root second question needle"],
      ["/sessions/sess_root/messages/0004.assistant.md", 8, "root second answer needle with more"],
    ],
  );
  assert.ok(!("before" in content.output.matches[0]));
  assert.ok(!("after" in content.output.matches[0]));

  const upperSensitive = await runHistory(
    { action: "grep", param: { path: messagesPath, pattern: "NEEDLE" } },
    data,
  );
  assert.equal(upperSensitive.output.status, "success");
  assert.equal(upperSensitive.output.totalCount, 0);
  assert.deepEqual(upperSensitive.output.matches, []);
  assert.equal(upperSensitive.modelContent, "No matches found.");

  const upperInsensitive = await runHistory(
    { action: "grep", param: { path: messagesPath, pattern: "NEEDLE", "-i": true } },
    data,
  );
  assert.equal(upperInsensitive.output.totalCount, 2);
  assert.equal(upperInsensitive.output.matches.length, 2);

  const regex = await runHistory(
    { action: "grep", param: { path: messagesPath, pattern: "needle%with%more", mode: "like" } },
    data,
  );
  assert.equal(regex.output.totalCount, 1);
  assert.deepEqual(
    regex.output.matches.map((match) => [match.path, match.line]),
    [["/sessions/sess_root/messages/0004.assistant.md", 8]],
  );

  const filesMode = await runHistory(
    {
      action: "grep",
      param: { path: messagesPath, pattern: "needle", output_mode: "files_with_matches" },
    },
    data,
  );
  assert.deepEqual(filesMode.output.files, [
    "/sessions/sess_root/messages/0003.user.md",
    "/sessions/sess_root/messages/0004.assistant.md",
  ]);
  assert.equal(filesMode.output.totalCount, 2);
  assert.ok(!("matches" in filesMode.output));
  assert.equal(
    filesMode.modelContent,
    "/sessions/sess_root/messages/0003.user.md\n/sessions/sess_root/messages/0004.assistant.md",
  );

  const countMode = await runHistory(
    { action: "grep", param: { path: messagesPath, pattern: "needle", output_mode: "count" } },
    data,
  );
  assert.deepEqual(countMode.output.files, [
    "/sessions/sess_root/messages/0003.user.md:1",
    "/sessions/sess_root/messages/0004.assistant.md:1",
  ]);
  assert.equal(countMode.output.totalCount, 2);
  assert.equal(
    countMode.modelContent,
    "/sessions/sess_root/messages/0003.user.md:1\n/sessions/sess_root/messages/0004.assistant.md:1",
  );

  const metaRead = await runHistory(
    { action: "read", param: { path: "/sessions/sess_root/meta.md" } },
    data,
  );
  const expectedMetaMatches = metaRead.output.content
    .split("\n")
    .filter((line) => line.includes("- ")).length;
  assert.ok(expectedMetaMatches > 1);
  const metaCount = await runHistory(
    {
      action: "grep",
      param: {
        path: "/sessions/sess_root",
        pattern: "- ",
        glob: "meta.md",
        output_mode: "count",
      },
    },
    data,
  );
  assert.deepEqual(metaCount.output.files, [`/sessions/sess_root/meta.md:${expectedMetaMatches}`]);
  assert.equal(metaCount.output.totalCount, 1);
});

test("T-H9 grep：-A/-B/-C 上下文同文件边界、glob/path 限定与 -n", async () => {
  const data = standardData();
  const messagesPath = "/sessions/sess_root/messages";

  const context = await runHistory(
    {
      action: "grep",
      param: { path: messagesPath, pattern: "needle with more", "-C": 1 },
    },
    data,
  );
  assert.equal(context.output.matches.length, 1);
  const contextMatch = context.output.matches[0];
  assert.equal(contextMatch.path, "/sessions/sess_root/messages/0004.assistant.md");
  assert.equal(contextMatch.line, 8);
  assert.equal(contextMatch.text, "root second answer needle with more");
  assert.deepEqual(contextMatch.before, ["line before"]);
  assert.deepEqual(contextMatch.after, ["line after one"]);
  assert.ok(
    context.modelContent.includes(
      "/sessions/sess_root/messages/0004.assistant.md:8: root second answer needle with more",
    ),
  );
  assert.ok(
    context.modelContent.includes("/sessions/sess_root/messages/0004.assistant.md-7- line before"),
  );
  assert.ok(
    context.modelContent.includes(
      "/sessions/sess_root/messages/0004.assistant.md-9- line after one",
    ),
  );

  const beforeAfter = await runHistory(
    {
      action: "grep",
      param: { path: messagesPath, pattern: "needle with more", "-B": 1, "-A": 2 },
    },
    data,
  );
  assert.deepEqual(beforeAfter.output.matches[0].before, ["line before"]);
  assert.deepEqual(beforeAfter.output.matches[0].after, ["line after one", "line after two"]);

  const noContext = await runHistory(
    {
      action: "grep",
      param: { path: messagesPath, pattern: "needle with more", "-A": 0, "-B": 0 },
    },
    data,
  );
  assert.ok(!("before" in noContext.output.matches[0]));
  assert.ok(!("after" in noContext.output.matches[0]));

  const fileEnd = await runHistory(
    {
      action: "grep",
      param: { path: messagesPath, pattern: "line after two", "-A": 5, "-B": 1 },
    },
    data,
  );
  assert.equal(fileEnd.output.matches.length, 1);
  assert.equal(fileEnd.output.matches[0].line, 10);
  assert.deepEqual(fileEnd.output.matches[0].before, ["line after one"]);
  assert.ok(!("after" in fileEnd.output.matches[0]));

  const noNumbers = await runHistory(
    {
      action: "grep",
      param: { path: messagesPath, pattern: "needle with more", "-C": 1, "-n": false },
    },
    data,
  );
  assert.equal(noNumbers.output.matches[0].line, 8);
  assert.ok(
    noNumbers.modelContent.includes(
      "/sessions/sess_root/messages/0004.assistant.md: root second answer needle with more",
    ),
  );
  assert.ok(
    noNumbers.modelContent.includes("/sessions/sess_root/messages/0004.assistant.md- line before"),
  );
  assert.doesNotMatch(noNumbers.modelContent, /0004\.assistant\.md:8:/);
  assert.equal(formatHistoryModelContent(noNumbers.output), noNumbers.modelContent);

  const childGrape = await runHistory(
    {
      action: "grep",
      param: { path: "/sessions/sess_root", pattern: "grape", glob: "children/**" },
    },
    data,
  );
  assert.equal(childGrape.output.totalCount, 1);
  assert.deepEqual(
    childGrape.output.matches.map((match) => [match.path, match.line, match.text]),
    [["/sessions/sess_root/children/sess_child/messages/0001.user.md", 7, "child talking grape"]],
  );

  const forkKiwi = await runHistory(
    {
      action: "grep",
      param: { path: "/", pattern: "kiwi", glob: "/sessions/sess_root/forks/**" },
    },
    data,
  );
  assert.equal(forkKiwi.output.totalCount, 1);
  assert.deepEqual(
    forkKiwi.output.matches.map((match) => match.path),
    ["/sessions/sess_root/forks/sess_fork/messages/0001.user.md"],
  );
});

test("T-H9 grep：head_limit/offset、跨会话树搜索与失败分类", async () => {
  const data = standardData();
  const messagesPath = "/sessions/sess_root/messages";

  const page1 = await runHistory(
    {
      action: "grep",
      param: {
        path: messagesPath,
        pattern: "root ",
        head_limit: 2,
        offset: 0,
      },
    },
    data,
  );
  assert.equal(page1.output.totalCount, 4);
  assert.equal(page1.output.matches.length, 2);
  assert.equal(page1.output.truncated, true);
  assert.equal(page1.output.nextOffset, 2);
  assert.match(page1.modelContent, /共 4 条，继续用 offset=2/);

  const page2 = await runHistory(
    {
      action: "grep",
      param: {
        path: messagesPath,
        pattern: "root ",
        head_limit: 2,
        offset: 2,
      },
    },
    data,
  );
  assert.equal(page2.output.matches.length, 2);
  assert.equal(page2.output.truncated, false);
  assert.equal(page2.output.nextOffset, undefined);
  assert.deepEqual(
    [...page1.output.matches, ...page2.output.matches].map((match) => [match.path, match.line]),
    [
      ["/sessions/sess_root/messages/0001.user.md", 7],
      ["/sessions/sess_root/messages/0002.assistant.md", 7],
      ["/sessions/sess_root/messages/0003.user.md", 7],
      ["/sessions/sess_root/messages/0004.assistant.md", 8],
    ],
  );

  const crossMatches = await grepUnion(
    async (pattern) => {
      const run = await runHistory({ action: "grep", param: { path: "/sessions", pattern } }, data);
      return run.output;
    },
    ["grape", "kiwi", "plum"],
  );
  const cross = { output: { matches: crossMatches } };
  assert.equal(crossMatches.length, 3);
  assert.deepEqual(
    cross.output.matches.map((match) => match.path),
    [
      "/sessions/sess_root/children/sess_child/children/sess_grandchild/messages/0001.user.md",
      "/sessions/sess_root/children/sess_child/messages/0001.user.md",
      "/sessions/sess_root/forks/sess_fork/messages/0001.user.md",
    ],
  );
  assert.ok(cross.output.matches.every((match) => match.line === 7));

  // 不再有正则：括号就是普通字符，按字面搜索。
  const literalParen = await runHistory(
    { action: "grep", param: { path: "/sessions", pattern: "(" } },
    data,
  );
  assert.equal(literalParen.output.status, "success");
  assert.equal(literalParen.output.matches.length, 0);

  const fileBase = await runHistory(
    { action: "grep", param: { path: "/sessions/sess_root/meta.md", pattern: "x" } },
    data,
  );
  assert.equal(fileBase.output.status, "failed");
  assert.match(fileBase.output.error, /not a directory/i);

  const missingBase = await runHistory(
    { action: "grep", param: { path: "/sessions/sess_missing", pattern: "x" } },
    data,
  );
  assert.equal(missingBase.output.status, "not_found");

  const noMatch = await runHistory(
    { action: "grep", param: { path: messagesPath, pattern: "no-such-text-anywhere" } },
    data,
  );
  assert.equal(noMatch.output.status, "success");
  assert.equal(noMatch.output.totalCount, 0);
  assert.deepEqual(noMatch.output.matches, []);
  assert.equal(noMatch.modelContent, "No matches found.");
});

// ── T-H10 错误、上限与确定性 ──────────────────────────────────────────────

function budgetData() {
  const bigLines = Array.from(
    { length: 1200 },
    (_, index) => `line ${index + 1} 中文 needle ${"x".repeat(70)}`,
  );
  const hugeLine = `needle ${"中".repeat(40000)}${"ab".repeat(30000)}`;
  const manyMessage = textMessage("sess_budget", "user", "msg_budget_many", bigLines.join("\n"));
  const hugeMessage = textMessage("sess_budget", "assistant", "msg_budget_single", hugeLine);
  return {
    bigLines,
    hugeLine,
    messages: [manyMessage, hugeMessage],
    data: {
      sessions: [
        sessionInfo("sess_budget", { updated: BASE_TIME + 500, title: "Budget session" }),
        sessionInfo("sess_longtitle", {
          updated: BASE_TIME + 600,
          title: "长标题".repeat(20000),
        }),
      ],
      messagesBySession: { sess_budget: [manyMessage, hugeMessage] },
    },
  };
}

test("T-H10 预算：read 分页/单行截断、list 单条摘要截断、grep 分页/单条截断", async () => {
  const { data, bigLines, hugeLine, messages } = budgetData();

  const readPath = "/sessions/sess_budget/messages/0001.user.md";
  const fullExpected = renderMessageFile(messages[0], 1);
  const firstRead = await runHistory(
    { action: "read", param: { path: readPath, offset: 1, limit: 5000 } },
    data,
  );
  assert.equal(firstRead.output.status, "success");
  assert.equal(firstRead.output.truncated, true);
  assert.ok(firstRead.output.nextOffset > 1);
  assert.ok(utf8Bytes(firstRead.output.content) <= HISTORY_OUTPUT_MAX_BYTES);
  assertWithinBudget(firstRead.output, firstRead.modelContent);
  assert.match(firstRead.modelContent, /共 \d+ 行，继续用 offset=\d+/);
  const chunks = [firstRead.output.content];
  let previousOffset = 1;
  let current = firstRead;
  let readPages = 0;
  while (current.output.truncated) {
    const nextOffset = current.output.nextOffset;
    assert.ok(Number.isInteger(nextOffset) && nextOffset > previousOffset);
    previousOffset = nextOffset;
    current = await runHistory(
      { action: "read", param: { path: readPath, offset: nextOffset, limit: 5000 } },
      data,
    );
    assert.equal(current.output.startLine, nextOffset);
    assert.equal(current.output.totalLines, firstRead.output.totalLines);
    assert.equal(current.output.truncated, current.output.nextOffset !== undefined);
    assertWithinBudget(current.output, current.modelContent);
    assert.ok(utf8Bytes(current.output.content) <= HISTORY_OUTPUT_MAX_BYTES);
    chunks.push(current.output.content);
    readPages += 1;
    assert.ok(readPages < 30, "read pagination must terminate");
  }
  assert.equal(current.output.nextOffset, undefined);
  assert.equal(chunks.join("\n"), fullExpected);
  assert.ok(readPages >= 1);

  const hugeHead = await runHistory(
    {
      action: "read",
      param: { path: "/sessions/sess_budget/messages/0002.assistant.md", offset: 1, limit: 10 },
    },
    data,
  );
  assert.equal(hugeHead.output.status, "success");
  assert.equal(hugeHead.output.endLine, 6);
  assert.equal(hugeHead.output.truncated, true);
  assert.equal(hugeHead.output.nextOffset, 7);
  assertWithinBudget(hugeHead.output, hugeHead.modelContent);

  const hugeLineRead = await runHistory(
    {
      action: "read",
      param: { path: "/sessions/sess_budget/messages/0002.assistant.md", offset: 7, limit: 10 },
    },
    data,
  );
  assert.equal(hugeLineRead.output.startLine, 7);
  assert.equal(hugeLineRead.output.endLine, 7);
  assert.equal(hugeLineRead.output.truncated, true);
  assert.equal(hugeLineRead.output.nextOffset, 8);
  assert.ok(hugeLineRead.output.content.startsWith("needle 中"));
  assert.ok(hugeLineRead.output.content.length < hugeLine.length);
  assert.ok(utf8Bytes(hugeLineRead.output.content) <= HISTORY_OUTPUT_MAX_BYTES);
  assertWithinBudget(hugeLineRead.output, hugeLineRead.modelContent);

  const afterHuge = await runHistory(
    {
      action: "read",
      param: { path: "/sessions/sess_budget/messages/0002.assistant.md", offset: 8, limit: 10 },
    },
    data,
  );
  assert.equal(afterHuge.output.status, "success");
  assert.equal(afterHuge.output.content, "");
  assert.equal(afterHuge.output.truncated, false);

  const listFirst = await runHistory(
    { action: "list", param: { path: "/sessions", limit: 1000 } },
    data,
  );
  assert.equal(listFirst.output.status, "success");
  assert.equal(listFirst.output.totalCount, 2);
  assert.equal(listFirst.output.truncated, true);
  assert.equal(listFirst.output.nextOffset, 1);
  assert.equal(listFirst.output.entries.length, 1);
  assert.equal(listFirst.output.entries[0].path, "/sessions/sess_longtitle");
  assert.ok(listFirst.output.entries[0].summary !== undefined);
  assert.ok(listFirst.output.entries[0].summary.length < "长标题".repeat(20000).length);
  assertWithinBudget(listFirst.output, listFirst.modelContent);
  assert.match(listFirst.modelContent, /共 2 条，继续用 offset=1/);

  const listSecond = await runHistory(
    { action: "list", param: { path: "/sessions", limit: 1000, offset: 1 } },
    data,
  );
  assert.equal(listSecond.output.truncated, false);
  assert.equal(listSecond.output.nextOffset, undefined);
  assert.deepEqual(
    listSecond.output.entries.map((entry) => entry.path),
    ["/sessions/sess_budget"],
  );
  assertWithinBudget(listSecond.output, listSecond.modelContent);

  const grepHuge = await runHistory(
    {
      action: "grep",
      param: {
        path: "/sessions/sess_budget/messages",
        pattern: "needle",
        glob: "0002.assistant.md",
        head_limit: 10,
      },
    },
    data,
  );
  assert.equal(grepHuge.output.status, "success");
  assert.equal(grepHuge.output.totalCount, 1);
  assert.equal(grepHuge.output.matches.length, 1);
  assert.equal(grepHuge.output.matches[0].line, 7);
  assert.ok(grepHuge.output.matches[0].text.startsWith("needle 中"));
  assert.ok(grepHuge.output.matches[0].text.length < hugeLine.length);
  assert.equal(grepHuge.output.truncated, true);
  assert.equal(grepHuge.output.nextOffset, 1);
  assertWithinBudget(grepHuge.output, grepHuge.modelContent);

  const allMatchesPath = "/sessions/sess_budget/messages";
  const expectedTotal = 1201;
  let grepPage = await runHistory(
    { action: "grep", param: { path: allMatchesPath, pattern: "needle", head_limit: 1000 } },
    data,
  );
  assert.equal(grepPage.output.totalCount, expectedTotal);
  assert.equal(grepPage.output.truncated, true);
  assert.ok(grepPage.output.matches.length > 0 && grepPage.output.matches.length < expectedTotal);
  assertWithinBudget(grepPage.output, grepPage.modelContent);
  const collected = [];
  let grepOffset = 0;
  let grepPages = 0;
  while (true) {
    assertWithinBudget(grepPage.output, grepPage.modelContent);
    assert.equal(grepPage.output.totalCount, expectedTotal);
    collected.push(...grepPage.output.matches);
    if (!grepPage.output.truncated) break;
    const nextOffset = grepPage.output.nextOffset;
    assert.equal(nextOffset, grepOffset + grepPage.output.matches.length);
    assert.ok(nextOffset > grepOffset);
    grepOffset = nextOffset;
    grepPage = await runHistory(
      {
        action: "grep",
        param: { path: allMatchesPath, pattern: "needle", head_limit: 1000, offset: grepOffset },
      },
      data,
    );
    grepPages += 1;
    assert.ok(grepPages < 30, "grep pagination must terminate");
  }
  assert.equal(grepPage.output.nextOffset, undefined);
  assert.equal(collected.length, expectedTotal);
  for (let index = 0; index < 1200; index += 1) {
    assert.equal(collected[index].path, "/sessions/sess_budget/messages/0001.user.md");
    assert.equal(collected[index].line, index + 7);
    assert.equal(collected[index].text, bigLines[index]);
  }
  assert.equal(collected[1200].path, "/sessions/sess_budget/messages/0002.assistant.md");
  assert.equal(collected[1200].line, 7);
  assert.ok(collected[1200].text.startsWith("needle 中"));
  assert.ok(collected[1200].text.length < hugeLine.length);
});

test("T-H10 预算：glob/list 累积截断与单条超长路径截断、确定性、状态分类与 schema strict", async () => {
  const sessions = [];
  for (let index = 0; index < 200; index += 1) {
    const suffix = String(index).padStart(3, "0");
    sessions.push(
      sessionInfo(`sess_${suffix}_${"b".repeat(600)}`, {
        updated: BASE_TIME + 1000 - index,
        title: `Session ${suffix}`,
      }),
    );
  }
  const bigTreeData = { sessions, messagesBySession: {} };

  const globFirst = await runHistory(
    { action: "glob", param: { path: "/", pattern: "**/meta.md", limit: 1000 } },
    bigTreeData,
  );
  assert.equal(globFirst.output.status, "success");
  assert.equal(globFirst.output.totalCount, 200);
  assert.equal(globFirst.output.truncated, true);
  assertWithinBudget(globFirst.output, globFirst.modelContent);
  const globPaths = [];
  let globOffset = 0;
  let globPage = globFirst;
  let globPages = 0;
  while (true) {
    assertWithinBudget(globPage.output, globPage.modelContent);
    assert.equal(globPage.output.totalCount, 200);
    assert.ok(globPage.output.paths.length > 0);
    globPaths.push(...globPage.output.paths);
    if (!globPage.output.truncated) break;
    const nextOffset = globPage.output.nextOffset;
    assert.equal(nextOffset, globOffset + globPage.output.paths.length);
    globOffset = nextOffset;
    globPage = await runHistory(
      {
        action: "glob",
        param: { path: "/", pattern: "**/meta.md", limit: 1000, offset: globOffset },
      },
      bigTreeData,
    );
    globPages += 1;
    assert.ok(globPages < 20);
  }
  assert.equal(globPage.output.nextOffset, undefined);
  assert.ok(globPages >= 1);
  const expectedGlobPaths = sessions.map((session) => `/sessions/${session.id}/meta.md`).sort();
  assert.equal(globPaths.length, 200);
  assert.deepEqual(globPaths, expectedGlobPaths);

  const listFirst = await runHistory(
    { action: "list", param: { path: "/sessions", limit: 1000 } },
    bigTreeData,
  );
  assert.equal(listFirst.output.totalCount, 200);
  assert.equal(listFirst.output.truncated, true);
  const listPaths = [];
  let listOffset = 0;
  let listPage = listFirst;
  let listPages = 0;
  while (true) {
    assertWithinBudget(listPage.output, listPage.modelContent);
    assert.equal(listPage.output.totalCount, 200);
    assert.ok(listPage.output.entries.length > 0);
    listPaths.push(...listPage.output.entries.map((entry) => entry.path));
    if (!listPage.output.truncated) break;
    const nextOffset = listPage.output.nextOffset;
    assert.equal(nextOffset, listOffset + listPage.output.entries.length);
    listOffset = nextOffset;
    listPage = await runHistory(
      { action: "list", param: { path: "/sessions", limit: 1000, offset: listOffset } },
      bigTreeData,
    );
    listPages += 1;
    assert.ok(listPages < 20);
  }
  assert.ok(listPages >= 1);
  assert.equal(listPaths.length, 200);
  assert.equal(new Set(listPaths).size, 200);

  const longId = `sess_${"a".repeat(103000)}`;
  const longIdData = {
    sessions: [sessionInfo(longId, { title: "Long id", updated: BASE_TIME })],
    messagesBySession: {},
  };
  const longGlob = await runHistory(
    { action: "glob", param: { path: "/", pattern: "**/meta.md", limit: 10 } },
    longIdData,
  );
  assert.equal(longGlob.output.status, "success");
  assert.equal(longGlob.output.totalCount, 1);
  assert.equal(longGlob.output.truncated, true);
  assert.equal(longGlob.output.nextOffset, 1);
  assert.equal(longGlob.output.paths.length, 1);
  assert.ok(longGlob.output.paths[0].startsWith("/sessions/sess_aaa"));
  assert.ok(longGlob.output.paths[0].length < `/sessions/${longId}/meta.md`.length);
  assertWithinBudget(longGlob.output, longGlob.modelContent);

  const data = standardData();
  const inputs = [
    { action: "list", param: { path: "/sessions/sess_root/messages", limit: 3 } },
    {
      action: "read",
      param: { path: "/sessions/sess_root/messages/0004.assistant.md", offset: 2, limit: 4 },
    },
    { action: "glob", param: { path: "/sessions/sess_root/messages", pattern: "*.md", limit: 3 } },
    {
      action: "grep",
      param: { path: "/sessions/sess_root/messages", pattern: "root", head_limit: 2 },
    },
    {
      action: "grep",
      param: {
        path: "/sessions/sess_root/messages",
        pattern: "needle",
        output_mode: "count",
        head_limit: 1,
      },
    },
  ];
  for (const input of inputs) {
    const first = await runHistory(input, data);
    const second = await runHistory(input, data);
    assert.deepEqual(first.output, second.output);
    assert.deepEqual(first.modelContent, second.modelContent);
    assert.deepEqual(HistoryOutputSchema.parse(first.output), first.output);
  }
  assert.throws(() =>
    HistoryOutputSchema.parse({
      status: "success",
      action: "list",
      source: "local",
      truncated: false,
      entries: [],
      extra: true,
    }),
  );
  assert.equal(HistoryInputJsonSchema.oneOf, undefined);
  assert.ok("entries" in HistoryOutputJsonSchema.properties);

  const cases = [
    [{ action: "list", param: { path: "/sessions/sess_missing" } }, "not_found"],
    [{ action: "list", param: { path: "/sessions/sess_root/meta.md" } }, "failed"],
    [{ action: "read", param: { path: "/sessions/sess_missing/meta.md" } }, "not_found"],
    [{ action: "read", param: { path: "/sessions/sess_root/messages" } }, "failed"],
    [{ action: "read", param: { path: "/sessions/../meta.md" } }, "failed"],
    [{ action: "glob", param: { path: "/sessions/sess_missing", pattern: "*" } }, "not_found"],
    [{ action: "glob", param: { path: "/sessions/sess_root/meta.md", pattern: "*" } }, "failed"],
    [{ action: "grep", param: { path: "/sessions/sess_missing", pattern: "x" } }, "not_found"],
    [{ action: "grep", param: { path: "/sessions/sess_root/meta.md", pattern: "x" } }, "failed"],
  ];
  for (const [input, expected] of cases) {
    const run = await runHistory(input, data);
    assert.equal(run.output.status, expected, `${input.action} ${JSON.stringify(input.param)}`);
    assert.equal(run.output.source, "none");
    assert.equal(run.output.truncated, false);
    assert.equal(run.output.nextOffset, undefined);
    assert.equal(run.output.totalCount, undefined);
    assert.ok(typeof run.output.error === "string" && run.output.error.length > 0);
    assert.match(run.modelContent, /^History (list|read|glob|grep) (not found|failed): /);
    HistoryOutputSchema.parse(run.output);
  }
});

// ── T-H11 handler ─────────────────────────────────────────────────────────

test("T-H11 handler：四种 action 的 formatModelContent、sessionStore 缺失与不触碰模型", async () => {
  const data = standardData();

  const listRun = await runHistory({ action: "list", param: { path: "/sessions" } }, data);
  assert.ok(listRun.modelContent.includes("/sessions/sess_other/"));
  assert.ok(listRun.modelContent.includes("Root session"));
  assert.ok(listRun.modelContent.includes("/sessions/sess_orphan/"));
  assert.ok(listRun.modelContent.includes("missing parent"));

  const readRun = await runHistory(
    {
      action: "read",
      param: { path: "/sessions/sess_root/messages/0004.assistant.md", offset: 1, limit: 3 },
    },
    data,
  );
  assert.match(
    readRun.modelContent,
    /^History read \/sessions\/sess_root\/messages\/0004\.assistant\.md \(lines 1-3 of 10\)/,
  );
  assert.ok(readRun.modelContent.includes("1\t# Message 0004 · assistant"));
  assert.match(readRun.modelContent, /共 10 行，继续用 offset=4/);

  const globRun = await runHistory(
    {
      action: "glob",
      param: { path: "/sessions/sess_root/messages", pattern: "*.user.md", limit: 1 },
    },
    data,
  );
  assert.equal(globRun.output.paths.length, 1);
  assert.equal(
    globRun.modelContent.startsWith("/sessions/sess_root/messages/0001.user.md\n\n共 2 条"),
    true,
  );

  const grepRun = await runHistory(
    {
      action: "grep",
      param: { path: "/sessions/sess_root/messages", pattern: "needle with more", "-C": 1 },
    },
    data,
  );
  assert.ok(
    grepRun.modelContent.includes(
      "/sessions/sess_root/messages/0004.assistant.md:8: root second answer needle with more",
    ),
  );
  assert.ok(
    grepRun.modelContent.includes("/sessions/sess_root/messages/0004.assistant.md-7- line before"),
  );
  assert.ok(
    grepRun.modelContent.includes(
      "/sessions/sess_root/messages/0004.assistant.md-9- line after one",
    ),
  );

  const filesRun = await runHistory(
    {
      action: "grep",
      param: {
        path: "/sessions/sess_root/messages",
        pattern: "needle",
        output_mode: "files_with_matches",
      },
    },
    data,
  );
  assert.equal(
    filesRun.modelContent,
    "/sessions/sess_root/messages/0003.user.md\n/sessions/sess_root/messages/0004.assistant.md",
  );

  const countRun = await runHistory(
    {
      action: "grep",
      param: { path: "/sessions/sess_root/messages", pattern: "needle", output_mode: "count" },
    },
    data,
  );
  assert.equal(
    countRun.modelContent,
    "/sessions/sess_root/messages/0003.user.md:1\n/sessions/sess_root/messages/0004.assistant.md:1",
  );

  const missingRun = await runHistory(
    { action: "list", param: { path: "/sessions/sess_missing" } },
    data,
  );
  assert.match(missingRun.modelContent, /^History list not found: /);
  const failedRun = await runHistory(
    { action: "read", param: { path: "/sessions/sess_root/messages" } },
    data,
  );
  assert.match(failedRun.modelContent, /^History read failed: /);

  assert.deepEqual(listRun.calls.listSessions[0], { includeArchived: true });
  assert.equal(listRun.calls.messages.length, 0);

  const selfRun = await runHistory({ action: "list", param: { path: "/self/messages" } }, data, {
    sessionId: "sess_other",
  });
  assert.deepEqual(
    selfRun.output.entries.map((entry) => entry.path),
    [
      "/sessions/sess_other/messages/0001.user.md",
      "/sessions/sess_other/messages/0002.assistant.md",
    ],
  );

  let modelAccesses = 0;
  const guardedContext = {
    sessionStore: makeStore(data),
    abortSignal: new AbortController().signal,
    toolCallId: "call_model_guard",
    sessionId: "sess_root",
  };
  Object.defineProperty(guardedContext, "model", {
    get() {
      modelAccesses += 1;
      throw new Error("History must not touch context.model");
    },
  });
  const guarded = await historyHandler(
    { action: "list", param: { path: "/sessions" } },
    guardedContext,
  );
  assert.equal(modelAccesses, 0);
  assert.equal(guarded.status, "success");
  HistoryOutputSchema.parse(guarded);

  await assert.rejects(
    () =>
      historyHandler(
        { action: "list", param: {} },
        {
          abortSignal: new AbortController().signal,
          toolCallId: "call_missing_store",
          sessionId: "sess_root",
        },
      ),
    (error) => {
      assert.equal(error.type, CoreErrorType.ConfigurationError);
      assert.match(error.message, /SessionStorePort is not configured for History/);
      return true;
    },
  );

  const failingStore = {
    listSessions: async () => {
      throw new Error("disk read exploded");
    },
    messages: async () => [],
  };
  const failedStoreRun = await runHistory({ action: "list", param: {} }, null, {
    sessionStore: failingStore,
  });
  assert.equal(failedStoreRun.output.status, "failed");
  assert.equal(failedStoreRun.output.source, "none");
  assert.equal(failedStoreRun.output.error, "disk read exploded");
  assert.doesNotMatch(failedStoreRun.output.error, /\n\s+at\s/);
  assert.equal(failedStoreRun.modelContent, "History list failed: disk read exploded");

  const failingMessagesStore = {
    listSessions: async () => data.sessions,
    messages: async () => {
      throw new Error("messages exploded");
    },
  };
  const failedMessagesRun = await runHistory(
    { action: "read", param: { path: "/sessions/sess_root/meta.md" } },
    null,
    { sessionStore: failingMessagesStore },
  );
  assert.equal(failedMessagesRun.output.status, "failed");
  assert.equal(failedMessagesRun.output.error, "messages exploded");
  assert.equal(failedMessagesRun.output.path, "/sessions/sess_root/meta.md");
});

// ── T-H12 注册与元数据 ────────────────────────────────────────────────────

test("T-H12 注册与元数据：builtInTools、ToolEntry 字段与 registerBuiltInTools 过滤", () => {
  assert.ok(builtInTools.includes(historyToolEntry));
  assert.ok(builtInTools.some((entry) => entry.metadata.name === HISTORY_TOOL_NAME));
  assert.equal(HISTORY_TOOL_NAME, "History");
  assert.equal(HISTORY_OUTPUT_MAX_BYTES, 102400);

  const metadata = historyToolEntry.metadata;
  assert.equal(metadata.name, HISTORY_TOOL_NAME);
  assert.equal(metadata.readOnly, true);
  assert.equal(metadata.destructive, false);
  assert.equal(metadata.concurrentSafe, true);
  assert.equal(metadata.sideEffectScope, "session");
  assert.equal(metadata.riskLevel, "low");
  assert.equal(metadata.needsApproval, false);
  assert.equal(metadata.timeoutMs, 60_000);
  assert.equal(metadata.maxOutputBytes, HISTORY_OUTPUT_MAX_BYTES);
  assert.ok(Array.isArray(metadata.modelInstructions) && metadata.modelInstructions.length > 0);
  assert.ok(typeof metadata.description === "string" && metadata.description.length > 0);

  assert.equal(historyToolEntry.permission.permission, "session.context.read");
  assert.equal(historyToolEntry.permission.riskLevel, "low");
  assert.equal(historyToolEntry.permission.sideEffectScope, "session");
  assert.equal(historyToolEntry.permission.needsApproval, false);
  assert.deepEqual(historyToolEntry.permission.patternSources, ["toolName", "input"]);
  assert.deepEqual(historyToolEntry.permission.alwaysAllowPatternSources, ["toolName"]);
  assert.equal(historyToolEntry.permission.denyPriority, "beforeAsk");

  assert.deepEqual(historyToolEntry.resultBudget, {
    maxInlineBytes: HISTORY_OUTPUT_MAX_BYTES,
    maxModelBytes: HISTORY_OUTPUT_MAX_BYTES,
    strategy: "truncate",
    preview: { maxBytes: HISTORY_OUTPUT_MAX_BYTES, direction: "head" },
  });
  assert.deepEqual(historyToolEntry.timeout, {
    defaultMs: 60_000,
    maxMs: 60_000,
    allowCallOverride: false,
  });
  assert.equal(historyToolEntry.cancellation.supported, true);
  assert.deepEqual(historyToolEntry.trace, {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  });
  assert.equal(historyToolEntry.inputSchema, HistoryInputJsonSchema);
  assert.equal(historyToolEntry.outputSchema, HistoryOutputJsonSchema);
  assert.equal(historyToolEntry.runtimeInputSchema, HistoryInputSchema);
  assert.equal(historyToolEntry.runtimeOutputSchema, HistoryOutputSchema);

  const registerWith = (options) => {
    const names = [];
    registerBuiltInTools(
      {
        register(entry) {
          names.push(entry.metadata.name);
        },
      },
      options,
    );
    return names;
  };

  const defaults = registerWith({});
  assert.ok(defaults.includes(HISTORY_TOOL_NAME));
  assert.ok(defaults.includes("Glob"));
  assert.ok(defaults.includes("Grep"));

  const embedded = registerWith({ embeddedSearchEnabled: true });
  assert.ok(embedded.includes(HISTORY_TOOL_NAME));
  assert.ok(!embedded.includes("Glob"));
  assert.ok(!embedded.includes("Grep"));

  assert.deepEqual(HistoryListParamSchema.parse({}), { path: "/", limit: 100, offset: 0 });
  assert.deepEqual(HistoryReadParamSchema.parse({ path: "/x" }), {
    path: "/x",
    offset: 1,
    limit: 2000,
  });
  assert.deepEqual(HistoryGlobParamSchema.parse({ pattern: "*" }), {
    pattern: "*",
    path: "/",
    limit: 100,
    offset: 0,
  });
  assert.deepEqual(HistoryGrepParamSchema.parse({ pattern: "x" }), {
    pattern: "x",
    mode: "literal",
    path: "/",
    output_mode: "content",
    "-i": false,
    "-n": true,
    "-A": 0,
    "-B": 0,
    "-C": 0,
    head_limit: 250,
    offset: 0,
  });
});

// ── T-H13 安全边界 ────────────────────────────────────────────────────────

test("T-H13 安全边界：READ_ONLY_TOOLS、workflow actor 禁用名单与未改动的白名单", () => {
  assert.ok(READ_ONLY_TOOLS.has(HISTORY_TOOL_NAME));
  const disallowed = workflowActorToolPolicy().toolDisallowlist;
  assert.ok(disallowed.includes(HISTORY_TOOL_NAME));
  assert.deepEqual(
    [...EXPLORE_AGENT_ALLOWED_TOOLS],
    ["Bash", "Glob", "Grep", "Read", "WebFetch", "WebSearch", "TodoWrite"],
  );
  assert.deepEqual(
    [...EXPLORE_AGENT_EMBEDDED_SEARCH_ALLOWED_TOOLS],
    ["Bash", "Read", "WebFetch", "WebSearch", "TodoWrite"],
  );
});

// ── 纯函数直调 ────────────────────────────────────────────────────────────

test("history-search 纯函数接受只读加载器，不依赖 SessionStorePort", async () => {
  const data = standardData();
  const loader = makeLoader(data);
  const listResult = await listHistory(HistoryListParamSchema.parse({ path: "/sessions" }), loader);
  assert.equal(listResult.status, "success");
  assert.equal(listResult.entries.length, 3);

  const readResult = await readHistory(
    HistoryReadParamSchema.parse({ path: "/sessions/sess_root/messages/0001.user.md" }),
    loader,
  );
  assert.equal(readResult.status, "success");
  assert.match(readResult.path ?? "", /0001\.user\.md$/);

  const globResult = await globHistory(
    HistoryGlobParamSchema.parse({ path: "/sessions/sess_root/messages", pattern: "*.md" }),
    loader,
  );
  assert.equal(globResult.paths.length, 4);

  const grepResult = await grepHistory(
    HistoryGrepParamSchema.parse({ path: "/sessions/sess_root/messages", pattern: "needle" }),
    loader,
  );
  assert.equal(grepResult.matches.length, 2);
});

// ── T-H15 真 SQLite 集成 ──────────────────────────────────────────────────

test("T-H15 真 SQLite 集成：树嵌套、revert 分支、discarded、list/read/glob/grep 与分页", async () => {
  // 直接导入 adapters 源码：test:history-tool 早于全链构建步骤，不能依赖 gitignore 的 dist 产物。
  const { openStartupSqliteSessionStore } = await import(
    new URL("../../adapters/src/storage/session-store/sqlite-session-store.ts", import.meta.url)
      .href
  );
  const store = openStartupSqliteSessionStore({ dbPath: ":memory:" });
  try {
    await store.createSession({
      id: "sess_sql_root",
      projectID: "prj_sql",
      taskType: "interactive",
      slug: "sql-root",
      directory: "D:/sql",
      path: "D:/sql/root",
      title: "SQLite root",
      version: "0.0.0",
      time: { created: BASE_TIME, updated: BASE_TIME + 400 },
    });
    await store.createSession({
      id: "sess_sql_child",
      projectID: "prj_sql",
      parentID: "sess_sql_root",
      taskType: "subagent_child",
      slug: "sql-child",
      directory: "D:/sql",
      path: "D:/sql/child",
      title: "SQLite child",
      version: "0.0.0",
      time: { created: BASE_TIME, updated: BASE_TIME + 200 },
    });
    await store.createSession({
      id: "sess_sql_fork",
      projectID: "prj_sql",
      parentID: "sess_sql_root",
      taskType: "fork",
      slug: "sql-fork",
      directory: "D:/sql",
      path: "D:/sql/fork",
      title: "SQLite fork",
      version: "0.0.0",
      time: { created: BASE_TIME, updated: BASE_TIME + 300 },
    });

    const rootMessages = [
      textMessage("sess_sql_root", "user", "sql_m1", "sqlite root first"),
      textMessage("sess_sql_root", "user", "sql_mh", "sqlite hidden note", {
        visibility: "model-only",
      }),
      textMessage("sess_sql_root", "assistant", "sql_m2", "sqlite answer one"),
      textMessage("sess_sql_root", "user", "sql_m3", "sqlite old branch"),
      textMessage("sess_sql_root", "assistant", "sql_m4", "sqlite old answer"),
      textMessage("sess_sql_root", "user", "sql_m5", "sqlite fresh branch"),
      textMessage("sess_sql_root", "assistant", "sql_m6", "sqlite fresh answer"),
    ];
    const childMessage = textMessage(
      "sess_sql_child",
      "user",
      "sql_child_m1",
      "sqlite child message",
    );
    const forkMessage = textMessage(
      "sess_sql_fork",
      "assistant",
      "sql_fork_m1",
      "sqlite fork message",
    );
    for (const message of [...rootMessages, childMessage, forkMessage]) {
      await store.saveMessage(message.info);
      for (const part of message.parts) await store.savePart(part);
    }
    await store.updateSession({
      id: "sess_sql_root",
      timeUpdated: BASE_TIME + 400,
      revert: {
        messageID: "sql_m4",
        targetMessageID: "sql_m1",
        keptMessageIDs: ["sql_m1", "sql_mh", "sql_m2"],
        branchCutAfterMessageID: "sql_m4",
        branchGeneration: 3,
      },
    });

    const runSql = async (input, sessionId = "sess_sql_root") => {
      const context = {
        sessionStore: store,
        abortSignal: new AbortController().signal,
        toolCallId: "call_sql",
        sessionId,
      };
      Object.defineProperty(context, "model", {
        get() {
          throw new Error("History must not touch context.model");
        },
      });
      const output = await historyHandler(input, context);
      const parsed = HistoryOutputSchema.parse(output);
      const modelContent = historyToolEntry.formatModelContent(output);
      assertWithinBudget(output, modelContent);
      return { output: parsed, modelContent };
    };

    const sessionsList = await runSql({ action: "list", param: { path: "/sessions" } });
    assert.equal(sessionsList.output.status, "success");
    assert.deepEqual(
      sessionsList.output.entries.map((entry) => entry.path),
      ["/sessions/sess_sql_root"],
    );

    const rootDir = await runSql({ action: "list", param: { path: "/sessions/sess_sql_root" } });
    assert.deepEqual(
      rootDir.output.entries.map((entry) => entry.name),
      ["meta.md", "messages", "branches", "children", "forks"],
    );

    const children = await runSql({
      action: "list",
      param: { path: "/sessions/sess_sql_root/children" },
    });
    assert.deepEqual(
      children.output.entries.map((entry) => entry.path),
      ["/sessions/sess_sql_root/children/sess_sql_child"],
    );

    const forks = await runSql({
      action: "list",
      param: { path: "/sessions/sess_sql_root/forks" },
    });
    assert.deepEqual(
      forks.output.entries.map((entry) => entry.path),
      ["/sessions/sess_sql_root/forks/sess_sql_fork"],
    );

    const branches = await runSql({
      action: "list",
      param: { path: "/sessions/sess_sql_root/branches" },
    });
    assert.deepEqual(
      branches.output.entries.map((entry) => entry.name),
      ["gen-0003", "discarded"],
    );

    const activeMessages = await runSql({
      action: "list",
      param: { path: "/sessions/sess_sql_root/messages" },
    });
    assert.deepEqual(
      activeMessages.output.entries.map((entry) => entry.name),
      ["0001.user.md", "0002.assistant.md", "0003.user.md", "0004.assistant.md"],
    );
    assert.deepEqual(
      activeMessages.output.entries.map((entry) => entry.summary),
      ["user sql_m1", "assistant sql_m2", "user sql_m5", "assistant sql_m6"],
    );

    const discardedMessages = await runSql({
      action: "list",
      param: { path: "/sessions/sess_sql_root/branches/discarded/messages" },
    });
    assert.deepEqual(
      discardedMessages.output.entries.map((entry) => entry.name),
      ["0001.user.md", "0002.assistant.md"],
    );
    assert.deepEqual(
      discardedMessages.output.entries.map((entry) => entry.summary),
      ["user sql_m3", "assistant sql_m4"],
    );

    const meta = await runSql({
      action: "read",
      param: { path: "/sessions/sess_sql_root/meta.md" },
    });
    assert.equal(meta.output.status, "success");
    assert.match(meta.output.content, /- messageCount: 4/);
    assert.match(meta.output.content, /- hiddenMessageCount: 1/);
    assert.match(meta.output.content, /- branchGeneration: 3/);

    const activeBranchMeta = await runSql({
      action: "read",
      param: { path: "/sessions/sess_sql_root/branches/gen-0003/meta.md" },
    });
    assert.match(activeBranchMeta.output.content, /- generation: 3/);
    assert.match(activeBranchMeta.output.content, /- active: true/);
    assert.match(activeBranchMeta.output.content, /- kind: active/);
    assert.match(activeBranchMeta.output.content, /- messageCount: 4/);

    const discardedMeta = await runSql({
      action: "read",
      param: { path: "/sessions/sess_sql_root/branches/discarded/meta.md" },
    });
    assert.match(discardedMeta.output.content, /- generation: none/);
    assert.match(discardedMeta.output.content, /- active: false/);
    assert.match(discardedMeta.output.content, /- kind: discarded/);
    assert.match(discardedMeta.output.content, /- messageCount: 2/);
    assert.match(discardedMeta.output.content, /残留消息/);

    const freshMessage = await runSql({
      action: "read",
      param: { path: "/sessions/sess_sql_root/messages/0003.user.md" },
    });
    assert.match(freshMessage.output.content, /# Message 0003 · user/);
    assert.match(freshMessage.output.content, /- messageId: sql_m5/);
    assert.match(freshMessage.output.content, /sqlite fresh branch/);

    const secondActive = await runSql({
      action: "read",
      param: { path: "/sessions/sess_sql_root/messages/0002.assistant.md" },
    });
    assert.match(secondActive.output.content, /- messageId: sql_m2/);
    assert.match(secondActive.output.content, /sqlite answer one/);

    const oldMessage = await runSql({
      action: "read",
      param: { path: "/sessions/sess_sql_root/branches/discarded/messages/0001.user.md" },
    });
    assert.match(oldMessage.output.content, /- messageId: sql_m3/);
    assert.match(oldMessage.output.content, /sqlite old branch/);

    const hiddenOrdinal = await runSql({
      action: "read",
      param: { path: "/sessions/sess_sql_root/messages/0005.user.md" },
    });
    assert.equal(hiddenOrdinal.output.status, "not_found");

    const missingMessage = await runSql({
      action: "read",
      param: { path: "/sessions/sess_sql_root/branches/discarded/messages/0003.user.md" },
    });
    assert.equal(missingMessage.output.status, "not_found");

    const selfMeta = await runSql({ action: "read", param: { path: "/self/meta.md" } });
    assert.equal(selfMeta.output.path, "/sessions/sess_sql_root/meta.md");
    const selfDiscarded = await runSql({
      action: "read",
      param: { path: "/self/branches/discarded/meta.md" },
    });
    assert.equal(selfDiscarded.output.path, "/sessions/sess_sql_root/branches/discarded/meta.md");

    const discardedGlob = await runSql({
      action: "glob",
      param: { path: "/sessions/sess_sql_root", pattern: "**/discarded/messages/*.md" },
    });
    assert.deepEqual(discardedGlob.output.paths, [
      "/sessions/sess_sql_root/branches/discarded/messages/0001.user.md",
      "/sessions/sess_sql_root/branches/discarded/messages/0002.assistant.md",
    ]);

    const oldGrep = await runSql({
      action: "grep",
      param: { path: "/sessions/sess_sql_root", pattern: "sqlite old" },
    });
    assert.equal(oldGrep.output.totalCount, 2);
    assert.deepEqual(
      oldGrep.output.matches.map((match) => [match.path, match.line, match.text]),
      [
        [
          "/sessions/sess_sql_root/branches/discarded/messages/0001.user.md",
          7,
          "sqlite old branch",
        ],
        [
          "/sessions/sess_sql_root/branches/discarded/messages/0002.assistant.md",
          7,
          "sqlite old answer",
        ],
      ],
    );

    const freshGrep = await runSql({
      action: "grep",
      param: { path: "/sessions/sess_sql_root", pattern: "fresh branch" },
    });
    assert.deepEqual(
      freshGrep.output.matches.map((match) => match.path),
      ["/sessions/sess_sql_root/messages/0003.user.md"],
    );

    const crossMatches = await grepUnion(
      async (pattern) => {
        const run = await runSql({ action: "grep", param: { path: "/sessions", pattern } });
        return run.output;
      },
      ["sqlite child", "sqlite fork"],
    );
    const crossGrep = { output: { matches: crossMatches } };
    assert.deepEqual(
      crossGrep.output.matches.map((match) => match.path),
      [
        "/sessions/sess_sql_root/children/sess_sql_child/messages/0001.user.md",
        "/sessions/sess_sql_root/forks/sess_sql_fork/messages/0001.assistant.md",
      ],
    );

    const page1 = await runSql({
      action: "list",
      param: { path: "/sessions/sess_sql_root/messages", limit: 2, offset: 0 },
    });
    assert.equal(page1.output.entries.length, 2);
    assert.equal(page1.output.totalCount, 4);
    assert.equal(page1.output.truncated, true);
    assert.equal(page1.output.nextOffset, 2);

    const page2 = await runSql({
      action: "list",
      param: { path: "/sessions/sess_sql_root/messages", limit: 2, offset: 2 },
    });
    assert.equal(page2.output.truncated, false);
    assert.equal(page2.output.nextOffset, undefined);
    assert.deepEqual(
      page2.output.entries.map((entry) => entry.name),
      ["0003.user.md", "0004.assistant.md"],
    );
  } finally {
    store.close();
  }
});

test("测试脚本登记：core 历史测试可通过 pnpm 路径执行", async () => {
  const { existsSync, readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const coreDir = new URL("../", import.meta.url);
  const corePackage = JSON.parse(readFileSync(new URL("package.json", coreDir), "utf8"));
  const rootPackage = JSON.parse(
    readFileSync(new URL("../../../../package.json", coreDir), "utf8"),
  );
  const scriptNames = [
    "test:history-tool",
    "test:history-search",
    "test:history-path",
    "test:history-content",
    "test:active-branch",
  ];
  for (const name of scriptNames) {
    const command = corePackage.scripts[name];
    assert.equal(typeof command, "string", `${name} 应登记在 core/package.json`);
    // core 未安装 tsx，pnpm run 的 PATH 里没有裸 tsx；命令必须由 node 自身解析 tsx 模块。
    const match = /^node --import tsx --test (scripts\/test-[a-z-]+\.mjs)$/.exec(command);
    assert.ok(match, `${name} 应使用 node --import tsx --test：${command}`);
    assert.equal(existsSync(fileURLToPath(new URL(match[1], coreDir))), true, `${match[1]} 应存在`);
  }
  const rootChain = rootPackage.scripts["test:v4-perf"];
  assert.equal(typeof rootChain, "string", "根 package.json 应登记 test:v4-perf");
  for (const name of scriptNames) {
    assert.ok(
      rootChain.includes(`pnpm --dir apps/zcode-cli/packages/core run ${name} `),
      `根 test:v4-perf 应调用 ${name}`,
    );
  }
});

// ── #sess_ 引用提醒 ────────────────────────────────────────────────────────

test("提醒文案指向 History 虚拟路径与关键词检索语义", () => {
  const reminder = buildReferencedSessionContextReminderBody(
    "please check #sess_b8505f26-4dc2-4d85-9937-7e5367789a92",
  );
  assert.ok(reminder);
  assert.ok(reminder.includes("sess_b8505f26-4dc2-4d85-9937-7e5367789a92"));
  assert.match(reminder, /History/);
  assert.match(reminder, /Top-level session files live under \/sessions\/<sessionId>\//);
  assert.match(reminder, /nested child and fork sessions are not directly under \/sessions\//);
  assert.match(reminder, /\/children\/<sessionId>\//);
  assert.match(reminder, /\/forks\/<sessionId>\//);
  assert.match(reminder, /\/self regardless of nesting/);
  assert.match(reminder, /\blist\b/);
  assert.match(reminder, /\bglob\b/);
  assert.match(reminder, /\bgrep\b/);
  assert.match(reminder, /\bread\b/);
  assert.match(reminder, /regular expression/i);
  assert.match(reminder, /-i/);
  assert.match(reminder, /-n/);
  assert.match(reminder, /truncated/);
  assert.match(reminder, /nextOffset/);
  assert.match(reminder, /short keywords/);
  assert.match(reminder, /not a natural-language question/);
  assert.doesNotMatch(reminder, /ReadSessionContext/);
  assert.equal(buildReferencedSessionContextReminderBody("no session reference here"), null);
});

function reminderTurnRuntime(attachments) {
  return {
    sessionId: "sess_reminder",
    turnNumber: 0,
    workingDirectory: "D:/tmp-reminder",
    rootTraceContext: { traceId: "trace-root-reminder" },
    config: { outputStyle: undefined },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    modelFactory() {
      throw new Error("reminder-test-model-creation-failed");
    },
    getSessionModelSelection() {
      return { providerId: "provider-test", modelId: "model-test" };
    },
    reserveTurnStart() {},
    releaseTurnStart() {},
    now() {
      return new Date();
    },
    lastEmittedLocalDate: undefined,
    finishActiveTurn() {
      return Promise.resolve();
    },
    beginActiveTurn(turnId, _traceContext, mode, steerable) {
      return { pendingInputs: [], steerable };
    },
    ensureSessionPersisted() {
      return Promise.resolve();
    },
    createEvent(type, info) {
      return { type, info };
    },
    appendEvent() {
      return Promise.resolve();
    },
    startTargetTurnAccounting() {
      return Promise.resolve(null);
    },
    runUserPromptSubmitHooks() {
      return Promise.resolve({ additionalContexts: [] });
    },
    injectHookAdditionalContextIntoMessageHistory() {},
    messageHistory: {
      entries: [],
      addUser(text) {
        this.entries.push({ role: "user", text });
      },
      addEntries(entries) {
        this.entries.push(...entries);
      },
      addAttachment(source, content) {
        attachments.push({ source, content });
      },
      setCacheMiss() {},
      getCacheStats() {
        return {};
      },
    },
    artifactStore: {},
    fileSystemPort: {},
    imageProcessorPort: {},
    persistPendingModelChangeTimeline() {
      return Promise.resolve();
    },
    persistUserPrompt() {
      return Promise.resolve();
    },
    injectPluginReferenceReminderFromTurn() {
      return Promise.resolve();
    },
    finishTargetTurnAccounting() {
      return Promise.resolve(null);
    },
    rebuildProjection() {
      return Promise.resolve({ pendingSteerInputs: [] });
    },
    sessionStore: {
      messages() {
        return Promise.resolve([]);
      },
    },
  };
}

test("用户消息含 #sess_xxx 时注入指向 History 的提醒，model-only 输入不注入", async () => {
  const input = "please check #sess_b8505f26-4dc2-4d85-9937-7e5367789a92";

  const visibleAttachments = [];
  await assert.rejects(
    executeTurnCommand.call(reminderTurnRuntime(visibleAttachments), input, undefined, {
      inputId: "input-reminder-visible",
      skipInputRecord: true,
    }),
  );
  assert.equal(visibleAttachments.length, 1);
  assert.equal(visibleAttachments[0].source, "referenced_session_context");
  assert.match(visibleAttachments[0].content, /History/);
  assert.ok(visibleAttachments[0].content.includes("sess_b8505f26-4dc2-4d85-9937-7e5367789a92"));

  const modelOnlyAttachments = [];
  await assert.rejects(
    executeTurnCommand.call(reminderTurnRuntime(modelOnlyAttachments), input, undefined, {
      inputId: "input-reminder-model-only",
      inputVisibility: "model-only",
      skipInputRecord: true,
    }),
  );
  assert.deepEqual(modelOnlyAttachments, []);
});

test('grep 不指定 path 时只搜当前工作区；显式写 "/" 才搜全库', async () => {
  const data = standardData();
  // 把一个根会话挪到别的工作区；它下面的子会话与分叉跟着走。
  data.sessions = data.sessions.map((session) =>
    ["sess_other", "sess_orphan"].includes(session.id)
      ? { ...session, directory: "D:/other-workspace" }
      : session,
  );
  const inOther = (output) =>
    output.matches.filter(
      (match) => match.path.includes("/sess_other/") || match.path.includes("/sess_orphan/"),
    );

  const scoped = await runHistory({ action: "grep", param: { pattern: "e" } }, data);
  assert.equal(scoped.output.status, "success");
  assert.ok(scoped.output.matches.length > 0, "当前工作区应有命中");
  assert.equal(inOther(scoped.output).length, 0, "省略 path 时不应搜到其他工作区的会话");
  assert.match(scoped.output.note, /current workspace because path was omitted/);
  assert.match(scoped.modelContent, /pass path="\/" to search every session/);

  const all = await runHistory({ action: "grep", param: { pattern: "e", path: "/" } }, data);
  assert.ok(inOther(all.output).length > 0, "显式写 / 时应搜到其他工作区");
  assert.equal(all.output.note, undefined);

  const sessionsPath = await runHistory(
    { action: "grep", param: { pattern: "e", path: "/sessions" } },
    data,
  );
  assert.ok(inOther(sessionsPath.output).length > 0, "显式写 /sessions 时应搜到其他工作区");

  // 显式指定一个别的工作区里的会话目录：照常可以搜。
  const explicit = await runHistory(
    { action: "grep", param: { pattern: "zebra", path: "/sessions/sess_other/messages" } },
    data,
  );
  assert.equal(explicit.output.totalCount, 1);
});
