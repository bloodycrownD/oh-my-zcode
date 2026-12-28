#!/usr/bin/env node
/**
 * History 检索核心线单元测试（docs/iterations/history-tool/spec.md T-H6 / T-H7 / T-H8 / T-H9 / T-H10
 * 的纯函数层面）。直接用假 loader 提供内存里的会话与消息，不依赖 handler、SessionStorePort 或模型。
 *
 * 运行方式：在 apps/zcode-cli/packages/core 目录下
 *   node <repo>/node_modules/tsx/dist/cli.mjs --test scripts/test-history-search.mjs
 */

import assert from "node:assert/strict";
import { test } from "node:test";

const {
  HISTORY_OUTPUT_MAX_BYTES,
  HistoryGlobParamSchema,
  HistoryGrepParamSchema,
  HistoryListParamSchema,
  HistoryOutputSchema,
  HistoryReadParamSchema,
} = await import("@zcode/contracts");
const { listHistory, readHistory, globHistory, grepHistory } =
  await import("../src/session-context/history-search.js");
const { formatHistoryModelContent } = await import("../src/session-context/history-format.js");
const { renderMessageFile } = await import("../src/session-context/history-content.js");

const BASE_TIME = 1_700_000_000_000;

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

let partSeq = 0;
function textPart(sessionId, messageId, text) {
  partSeq += 1;
  return {
    id: `prt_${partSeq}`,
    sessionID: sessionId,
    messageID: messageId,
    type: "text",
    text,
  };
}

function messageWithParts(sessionId, role, id, parts, extra = {}) {
  return {
    info: {
      id,
      sessionID: sessionId,
      role,
      time: { created: BASE_TIME + 1_000 },
      agent: "zcode-agent",
      ...extra,
    },
    parts,
  };
}

function textMessage(sessionId, role, id, text, extra = {}) {
  return messageWithParts(sessionId, role, id, [textPart(sessionId, id, text)], extra);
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
      textMessage("sess_root", "user", "msg_r1", "root first question alpha"),
      messageWithParts("sess_root", "assistant", "msg_r2", [
        textPart("sess_root", "msg_r2", "root first answer beta"),
        {
          id: "prt_reasoning_std",
          sessionID: "sess_root",
          messageID: "msg_r2",
          type: "reasoning",
          text: "needle hidden reasoning",
        },
        {
          id: "prt_ignored_std",
          sessionID: "sess_root",
          messageID: "msg_r2",
          type: "text",
          text: "needle ignored text",
          ignored: true,
        },
      ]),
      textMessage("sess_root", "user", "msg_rhidden", "hidden model only needle", {
        visibility: "model-only",
      }),
      textMessage("sess_root", "user", "msg_r3", "root second question needle"),
      textMessage(
        "sess_root",
        "assistant",
        "msg_r4",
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

function revertData() {
  return {
    sessions: [
      sessionInfo("sess_rev", {
        updated: BASE_TIME + 10,
        title: "Revert session",
        revert: {
          messageID: "m4",
          targetMessageID: "m4",
          keptMessageIDs: ["m1", "m2"],
          branchCutAfterMessageID: "m4",
          branchGeneration: 2,
        },
      }),
    ],
    messagesBySession: {
      sess_rev: [
        textMessage("sess_rev", "user", "m1", "keep one"),
        textMessage("sess_rev", "assistant", "m2", "keep two"),
        textMessage("sess_rev", "user", "m3", "old branch"),
        textMessage("sess_rev", "assistant", "m4", "old answer"),
        textMessage("sess_rev", "user", "m5", "new branch"),
        textMessage("sess_rev", "assistant", "m6", "new answer"),
      ],
    },
  };
}

function makeLoader(data, calls = { loadSessions: 0, loadMessages: [] }) {
  return {
    loadSessions: async () => {
      calls.loadSessions += 1;
      return data.sessions;
    },
    loadMessages: async (sessionId) => {
      calls.loadMessages.push(sessionId);
      return data.messagesBySession[sessionId] ?? [];
    },
  };
}

function runList(data, param = {}, options = {}) {
  return listHistory(HistoryListParamSchema.parse(param), makeLoader(data), options);
}

function runRead(data, param, options = {}) {
  return readHistory(HistoryReadParamSchema.parse(param), makeLoader(data), options);
}

function runGlob(data, param, options = {}) {
  return globHistory(HistoryGlobParamSchema.parse(param), makeLoader(data), options);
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

function runGrep(data, param, options = {}) {
  return grepHistory(HistoryGrepParamSchema.parse(param), makeLoader(data), options);
}

function assertBudget(output) {
  const parsed = HistoryOutputSchema.parse(output);
  assert.deepEqual(parsed, output);
  const modelContent = formatHistoryModelContent(output);
  const jsonBytes = Buffer.byteLength(JSON.stringify(output), "utf8");
  const modelBytes = Buffer.byteLength(modelContent, "utf8");
  assert.ok(
    jsonBytes <= HISTORY_OUTPUT_MAX_BYTES,
    `JSON output ${jsonBytes} bytes exceeds ${HISTORY_OUTPUT_MAX_BYTES}`,
  );
  assert.ok(
    modelBytes <= HISTORY_OUTPUT_MAX_BYTES,
    `model content ${modelBytes} bytes exceeds ${HISTORY_OUTPUT_MAX_BYTES}`,
  );
  return modelContent;
}

function budgetData() {
  const bigLines = Array.from(
    { length: 1200 },
    (_, index) => `line ${index + 1} 中文 needle ${"x".repeat(70)}`,
  );
  const hugeLine = `needle ${"中".repeat(40000)}${"ab".repeat(30000)}`;
  const manyMessage = textMessage("sess_budget", "user", "msg_budget_many", bigLines.join("\n"));
  const hugeMessage = textMessage("sess_budget", "assistant", "msg_budget_huge", hugeLine);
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

// ── T-H6 list ─────────────────────────────────────────────────────────────

test("T-H6 list：目录条目、确定性排序、分页与失败分类", async () => {
  const data = standardData();

  const root = await runList(data);
  assert.equal(root.status, "success");
  assert.equal(root.source, "local");
  assert.equal(root.truncated, false);
  assert.equal(root.totalCount, 1);
  assert.equal(root.nextOffset, undefined);
  assert.deepEqual(root.entries, [{ path: "/sessions", name: "sessions", kind: "directory" }]);
  assert.equal(assertBudget(root), "/sessions/");

  const sessionsDir = await runList(data, { path: "/sessions" });
  assert.equal(sessionsDir.status, "success");
  assert.equal(sessionsDir.totalCount, 3);
  assert.deepEqual(
    sessionsDir.entries.map((entry) => entry.path),
    ["/sessions/sess_other", "/sessions/sess_orphan", "/sessions/sess_root"],
  );
  assert.ok(!("file" in sessionsDir.entries[0]));
  assert.match(sessionsDir.entries[1].summary, /Orphan session/);
  assert.match(sessionsDir.entries[1].summary, /missing parent/);
  assert.match(sessionsDir.entries[2].summary, /Root session/);
  const sessionsAgain = await runList(data, { path: "/sessions" });
  assert.deepEqual(sessionsAgain.entries, sessionsDir.entries);

  const sessionDir = await runList(data, { path: "/sessions/sess_root" });
  assert.deepEqual(
    sessionDir.entries.map((entry) => [entry.name, entry.kind]),
    [
      ["meta.md", "file"],
      ["messages", "directory"],
      ["branches", "directory"],
      ["children", "directory"],
      ["forks", "directory"],
    ],
  );

  const messagesDir = await runList(data, { path: "/sessions/sess_root/messages" });
  assert.equal(messagesDir.totalCount, 4);
  assert.deepEqual(
    messagesDir.entries.map((entry) => entry.name),
    ["0001.user.md", "0002.assistant.md", "0003.user.md", "0004.assistant.md"],
  );
  assert.deepEqual(
    messagesDir.entries.map((entry) => entry.summary),
    ["user msg_r1", "assistant msg_r2", "user msg_r3", "assistant msg_r4"],
  );
  assert.deepEqual(
    messagesDir.entries.map((entry) => entry.path),
    [
      "/sessions/sess_root/messages/0001.user.md",
      "/sessions/sess_root/messages/0002.assistant.md",
      "/sessions/sess_root/messages/0003.user.md",
      "/sessions/sess_root/messages/0004.assistant.md",
    ],
  );

  const branches = await runList(data, { path: "/sessions/sess_root/branches" });
  assert.deepEqual(
    branches.entries.map((entry) => [entry.name, entry.summary]),
    [["gen-0000", "active"]],
  );

  const children = await runList(data, { path: "/sessions/sess_root/children" });
  assert.deepEqual(
    children.entries.map((entry) => entry.path),
    ["/sessions/sess_root/children/sess_child", "/sessions/sess_root/children/sess_side"],
  );

  const forks = await runList(data, { path: "/sessions/sess_root/forks" });
  assert.deepEqual(
    forks.entries.map((entry) => entry.path),
    ["/sessions/sess_root/forks/sess_fork"],
  );

  const grandchild = await runList(data, {
    path: "/sessions/sess_root/children/sess_child/children",
  });
  assert.deepEqual(
    grandchild.entries.map((entry) => entry.path),
    ["/sessions/sess_root/children/sess_child/children/sess_grandchild"],
  );

  const page1 = await runList(data, {
    path: "/sessions/sess_root/messages",
    limit: 2,
    offset: 0,
  });
  assert.equal(page1.entries.length, 2);
  assert.equal(page1.totalCount, 4);
  assert.equal(page1.truncated, true);
  assert.equal(page1.nextOffset, 2);
  assert.match(assertBudget(page1), /共 4 条，继续用 offset=2/);

  const page2 = await runList(data, {
    path: "/sessions/sess_root/messages",
    limit: 2,
    offset: 2,
  });
  assert.deepEqual(
    page2.entries.map((entry) => entry.name),
    ["0003.user.md", "0004.assistant.md"],
  );
  assert.equal(page2.truncated, false);
  assert.equal(page2.nextOffset, undefined);

  const beyond = await runList(data, {
    path: "/sessions/sess_root/messages",
    limit: 2,
    offset: 99,
  });
  assert.deepEqual(beyond.entries, []);
  assert.equal(beyond.totalCount, 4);
  assert.equal(beyond.truncated, false);
  assert.equal(beyond.nextOffset, undefined);

  const selfList = await runList(
    data,
    { path: "/self/messages" },
    { selfSessionId: "sess_grandchild" },
  );
  assert.equal(selfList.status, "success");
  assert.deepEqual(
    selfList.entries.map((entry) => entry.path),
    ["/sessions/sess_root/children/sess_child/children/sess_grandchild/messages/0001.user.md"],
  );

  const fileAsDir = await runList(data, { path: "/sessions/sess_root/meta.md" });
  assert.equal(fileAsDir.status, "failed");
  assert.equal(fileAsDir.source, "none");
  assert.equal(fileAsDir.truncated, false);
  assert.equal(fileAsDir.totalCount, undefined);
  assert.match(fileAsDir.error, /not a directory/i);
  assert.match(assertBudget(fileAsDir), /^History list failed: /);

  const missing = await runList(data, { path: "/sessions/sess_missing" });
  assert.equal(missing.status, "not_found");
  assert.equal(missing.source, "none");
  assert.match(missing.error, /not found/i);

  const relative = await runList(data, { path: "sessions/sess_root" });
  assert.equal(relative.status, "failed");
  assert.match(relative.error, /absolute/i);
});

test("T-H6 list：revert 分支目录、discarded 与活跃消息编号", async () => {
  const data = revertData();

  const branches = await runList(data, { path: "/sessions/sess_rev/branches" });
  assert.deepEqual(
    branches.entries.map((entry) => [entry.name, entry.summary]),
    [
      ["gen-0002", "active"],
      ["discarded", "discarded"],
    ],
  );

  const active = await runList(data, { path: "/sessions/sess_rev/messages" });
  assert.deepEqual(
    active.entries.map((entry) => [entry.name, entry.summary]),
    [
      ["0001.user.md", "user m1"],
      ["0002.assistant.md", "assistant m2"],
      ["0003.user.md", "user m5"],
      ["0004.assistant.md", "assistant m6"],
    ],
  );

  const discarded = await runList(data, { path: "/sessions/sess_rev/branches/discarded/messages" });
  assert.deepEqual(
    discarded.entries.map((entry) => [entry.name, entry.summary]),
    [
      ["0001.user.md", "user m3"],
      ["0002.assistant.md", "assistant m4"],
    ],
  );

  const activeBranchDir = await runList(data, { path: "/sessions/sess_rev/branches/gen-0002" });
  assert.deepEqual(
    activeBranchDir.entries.map((entry) => entry.name),
    ["meta.md", "messages"],
  );

  const noDiscarded = await runList(standardData(), { path: "/sessions/sess_root/branches" });
  assert.deepEqual(
    noDiscarded.entries.map((entry) => entry.name),
    ["gen-0000"],
  );
});

// ── T-H7 read ─────────────────────────────────────────────────────────────

test("T-H7 read：行 offset/limit、行号、续读拼接、not_found 与目录失败", async () => {
  const data = standardData();
  const filePath = "/sessions/sess_root/messages/0004.assistant.md";

  const full = await runRead(data, { path: filePath });
  assert.equal(full.status, "success");
  assert.equal(full.source, "local");
  assert.equal(full.path, filePath);
  assert.equal(full.startLine, 1);
  assert.equal(full.endLine, 10);
  assert.equal(full.totalLines, 10);
  assert.equal(full.totalCount, 10);
  assert.equal(full.truncated, false);
  assert.equal(full.nextOffset, undefined);
  const fullLines = full.content.split("\n");
  assert.equal(fullLines.length, 10);
  assert.equal(fullLines[0], "# Message 0004 · assistant");
  assert.equal(fullLines[6], "line before");
  assert.equal(fullLines[7], "root second answer needle with more");
  assert.equal(fullLines[9], "line after two");
  const fullModel = assertBudget(full);
  assert.match(fullModel, /^History read .* \(lines 1-10 of 10\)/);
  assert.ok(fullModel.includes("1\t# Message 0004 · assistant"));
  assert.ok(fullModel.includes("8\troot second answer needle with more"));
  assert.doesNotMatch(fullModel, /继续用 offset=/);

  const meta = await runRead(data, { path: "/sessions/sess_root/meta.md" });
  assert.equal(meta.status, "success");
  assertBudget(meta);
  assert.match(meta.content, /- id: sess_root/);
  assert.match(meta.content, /- messageCount: 4/);
  assert.match(meta.content, /- hiddenMessageCount: 1/);
  assert.match(meta.content, /- branchGeneration: 0/);

  const page1 = await runRead(data, { path: filePath, offset: 3, limit: 4 });
  assert.equal(page1.startLine, 3);
  assert.equal(page1.endLine, 6);
  assert.equal(page1.totalLines, 10);
  assert.equal(page1.totalCount, 10);
  assert.equal(page1.truncated, true);
  assert.equal(page1.nextOffset, 7);
  assert.equal(page1.content, fullLines.slice(2, 6).join("\n"));
  assert.match(assertBudget(page1), /共 10 行，继续用 offset=7/);

  const page2 = await runRead(data, { path: filePath, offset: page1.nextOffset, limit: 4 });
  assert.equal(page2.startLine, 7);
  assert.equal(page2.endLine, 10);
  assert.equal(page2.truncated, false);
  assert.equal(page2.nextOffset, undefined);
  assert.equal(`${page1.content}\n${page2.content}`, fullLines.slice(2).join("\n"));

  const shortPage = await runRead(data, { path: filePath, offset: 7, limit: 2 });
  assert.equal(shortPage.startLine, 7);
  assert.equal(shortPage.endLine, 8);
  assert.equal(shortPage.truncated, true);
  assert.equal(shortPage.nextOffset, 9);

  const beyond = await runRead(data, { path: filePath, offset: 99, limit: 5 });
  assert.equal(beyond.status, "success");
  assert.equal(beyond.content, "");
  assert.equal(beyond.startLine, 99);
  assert.equal(beyond.endLine, 98);
  assert.equal(beyond.totalLines, 10);
  assert.equal(beyond.truncated, false);
  assert.equal(beyond.nextOffset, undefined);
  assert.match(assertBudget(beyond), /no lines at offset 99 of 10/);

  const missingSession = await runRead(data, { path: "/sessions/sess_missing/meta.md" });
  assert.equal(missingSession.status, "not_found");
  assert.equal(missingSession.source, "none");
  assert.equal(missingSession.path, "/sessions/sess_missing/meta.md");

  const missingOrdinal = await runRead(data, {
    path: "/sessions/sess_root/messages/0009.user.md",
  });
  assert.equal(missingOrdinal.status, "not_found");

  const hiddenOrdinal = await runRead(data, {
    path: "/sessions/sess_root/messages/0005.user.md",
  });
  assert.equal(hiddenOrdinal.status, "not_found");

  const wrongRole = await runRead(data, {
    path: "/sessions/sess_root/messages/0001.assistant.md",
  });
  assert.equal(wrongRole.status, "not_found");

  const dirRead = await runRead(data, { path: "/sessions/sess_root/messages" });
  assert.equal(dirRead.status, "failed");
  assert.match(dirRead.error, /not a file/i);
  assert.match(assertBudget(dirRead), /^History read failed: /);

  const relative = await runRead(data, { path: "sessions/sess_root/meta.md" });
  assert.equal(relative.status, "failed");
  assert.match(relative.error, /absolute/i);

  const traversal = await runRead(data, { path: "/sessions/../meta.md" });
  assert.equal(traversal.status, "failed");

  const selfRead = await runRead(data, { path: "/self/meta.md" }, { selfSessionId: "sess_child" });
  assert.equal(selfRead.status, "success");
  assert.equal(selfRead.path, "/sessions/sess_root/children/sess_child/meta.md");
  assert.match(selfRead.content, /- id: sess_child/);
});

test("T-H7 read：revert 分支 meta 与 discarded/active 消息文件", async () => {
  const data = revertData();

  const activeMeta = await runRead(data, {
    path: "/sessions/sess_rev/branches/gen-0002/meta.md",
  });
  assert.equal(activeMeta.status, "success");
  assertBudget(activeMeta);
  assert.match(activeMeta.content, /- generation: 2/);
  assert.match(activeMeta.content, /- active: true/);
  assert.match(activeMeta.content, /- kind: active/);
  assert.match(activeMeta.content, /- messageCount: 4/);

  const discardedMeta = await runRead(data, {
    path: "/sessions/sess_rev/branches/discarded/meta.md",
  });
  assert.equal(discardedMeta.status, "success");
  assertBudget(discardedMeta);
  assert.match(discardedMeta.content, /- generation: none/);
  assert.match(discardedMeta.content, /- active: false/);
  assert.match(discardedMeta.content, /- messageCount: 2/);
  assert.match(discardedMeta.content, /残留消息/);

  const discardedMessage = await runRead(data, {
    path: "/sessions/sess_rev/branches/discarded/messages/0001.user.md",
  });
  assert.equal(discardedMessage.status, "success");
  assert.match(discardedMessage.content, /- messageId: m3/);
  assert.match(discardedMessage.content, /old branch/);

  const activeMessage = await runRead(data, {
    path: "/sessions/sess_rev/branches/gen-0002/messages/0003.user.md",
  });
  assert.equal(activeMessage.status, "success");
  assert.match(activeMessage.content, /- messageId: m5/);
  assert.match(activeMessage.content, /new branch/);

  const missingDiscarded = await runRead(data, {
    path: "/sessions/sess_rev/branches/discarded/messages/0003.user.md",
  });
  assert.equal(missingDiscarded.status, "not_found");
});

test("T-H6/T-H7 discarded 无残留消息时按 not_found 处理", async () => {
  const data = {
    sessions: [
      sessionInfo("sess_rev_empty", {
        updated: BASE_TIME + 10,
        title: "Revert without residual",
        revert: {
          messageID: "m1",
          targetMessageID: "m1",
          keptMessageIDs: ["m1"],
          branchCutAfterMessageID: "m1",
          branchGeneration: 1,
        },
      }),
    ],
    messagesBySession: {
      sess_rev_empty: [
        textMessage("sess_rev_empty", "user", "m1", "kept one"),
        textMessage("sess_rev_empty", "assistant", "m2", "kept two"),
      ],
    },
  };

  const branches = await runList(data, { path: "/sessions/sess_rev_empty/branches" });
  assert.equal(branches.status, "success");
  assert.deepEqual(
    branches.entries.map((entry) => entry.name),
    ["gen-0001"],
  );

  const checks = [
    () => runList(data, { path: "/sessions/sess_rev_empty/branches/discarded" }),
    () => runRead(data, { path: "/sessions/sess_rev_empty/branches/discarded/meta.md" }),
    () =>
      runGlob(data, {
        path: "/sessions/sess_rev_empty/branches/discarded",
        pattern: "**/*.md",
      }),
    () =>
      runGrep(data, {
        path: "/sessions/sess_rev_empty/branches/discarded",
        pattern: "kept",
      }),
  ];
  for (const run of checks) {
    const output = await run();
    assert.equal(output.status, "not_found");
    assert.equal(output.source, "none");
    assert.match(output.error, /not found/i);
  }
});

// ── T-H8 glob ─────────────────────────────────────────────────────────────

test("T-H8 glob：*、**、?、起点目录、跨 children/forks/branches 与分页", async () => {
  const data = standardData();

  const messagesGlob = await runGlob(data, {
    path: "/sessions/sess_root/messages",
    pattern: "*.md",
  });
  assert.equal(messagesGlob.status, "success");
  assert.equal(messagesGlob.source, "local");
  assert.equal(messagesGlob.totalCount, 4);
  assert.equal(messagesGlob.truncated, false);
  assert.equal(messagesGlob.nextOffset, undefined);
  assert.deepEqual(messagesGlob.paths, [
    "/sessions/sess_root/messages/0001.user.md",
    "/sessions/sess_root/messages/0002.assistant.md",
    "/sessions/sess_root/messages/0003.user.md",
    "/sessions/sess_root/messages/0004.assistant.md",
  ]);

  const question = await runGlob(data, {
    path: "/sessions/sess_root/messages",
    pattern: "000?.user.md",
  });
  assert.deepEqual(question.paths, [
    "/sessions/sess_root/messages/0001.user.md",
    "/sessions/sess_root/messages/0003.user.md",
  ]);

  const absolute = await runGlob(data, { path: "/", pattern: "/sessions/sess_*/meta.md" });
  assert.deepEqual(absolute.paths, [
    "/sessions/sess_orphan/meta.md",
    "/sessions/sess_other/meta.md",
    "/sessions/sess_root/meta.md",
  ]);

  const direct = await runGlob(data, { path: "/sessions/sess_root", pattern: "*" });
  assert.deepEqual(direct.paths, ["/sessions/sess_root/meta.md"]);

  const childrenMeta = await runGlob(data, {
    path: "/sessions/sess_root",
    pattern: "children/*/meta.md",
  });
  assert.deepEqual(childrenMeta.paths, [
    "/sessions/sess_root/children/sess_child/meta.md",
    "/sessions/sess_root/children/sess_side/meta.md",
  ]);

  const forkGlob = await runGlob(data, {
    path: "/sessions/sess_root",
    pattern: "**/sess_fork/**",
  });
  assert.deepEqual(forkGlob.paths, [
    "/sessions/sess_root/forks/sess_fork/messages/0001.user.md",
    "/sessions/sess_root/forks/sess_fork/meta.md",
  ]);

  const grandchildGlob = await runGlob(data, {
    path: "/sessions/sess_root",
    pattern: "**/sess_grandchild/meta.md",
  });
  assert.deepEqual(grandchildGlob.paths, [
    "/sessions/sess_root/children/sess_child/children/sess_grandchild/meta.md",
  ]);

  const deepMeta = await runGlob(data, {
    path: "/sessions/sess_root",
    pattern: "**/meta.md",
  });
  assert.ok(deepMeta.paths.includes("/sessions/sess_root/meta.md"));
  assert.ok(
    deepMeta.paths.includes(
      "/sessions/sess_root/children/sess_child/children/sess_grandchild/meta.md",
    ),
  );
  assert.ok(deepMeta.paths.every((path, index, all) => index === 0 || all[index - 1] < path));

  const selfGlob = await runGlob(
    data,
    { path: "/self/messages", pattern: "*.md" },
    { selfSessionId: "sess_grandchild" },
  );
  assert.deepEqual(selfGlob.paths, [
    "/sessions/sess_root/children/sess_child/children/sess_grandchild/messages/0001.user.md",
  ]);

  const page1 = await runGlob(data, {
    path: "/sessions/sess_root/messages",
    pattern: "*.md",
    limit: 2,
    offset: 0,
  });
  assert.equal(page1.paths.length, 2);
  assert.equal(page1.totalCount, 4);
  assert.equal(page1.truncated, true);
  assert.equal(page1.nextOffset, 2);
  assert.match(assertBudget(page1), /共 4 条，继续用 offset=2/);

  const page2 = await runGlob(data, {
    path: "/sessions/sess_root/messages",
    pattern: "*.md",
    limit: 2,
    offset: 2,
  });
  assert.deepEqual(page2.paths, [
    "/sessions/sess_root/messages/0003.user.md",
    "/sessions/sess_root/messages/0004.assistant.md",
  ]);
  assert.equal(page2.truncated, false);
  assert.equal(page2.nextOffset, undefined);

  const beyond = await runGlob(data, {
    path: "/sessions/sess_root/messages",
    pattern: "*.md",
    offset: 9,
    limit: 2,
  });
  assert.deepEqual(beyond.paths, []);
  assert.equal(beyond.totalCount, 4);
  assert.equal(beyond.truncated, false);

  const fileBase = await runGlob(data, {
    path: "/sessions/sess_root/meta.md",
    pattern: "*",
  });
  assert.equal(fileBase.status, "failed");
  assert.match(fileBase.error, /not a directory/i);

  const missingBase = await runGlob(data, {
    path: "/sessions/sess_missing",
    pattern: "*",
  });
  assert.equal(missingBase.status, "not_found");

  const again = await runGlob(data, { path: "/sessions/sess_root", pattern: "**/meta.md" });
  assert.deepEqual(again.paths, deepMeta.paths);
});

// ── T-H9 grep ─────────────────────────────────────────────────────────────

test("T-H9 grep：正则、-i、排序与三种 output_mode", async () => {
  const data = standardData();
  const messagesPath = "/sessions/sess_root/messages";
  const path1 = "/sessions/sess_root/messages/0001.user.md";
  const path2 = "/sessions/sess_root/messages/0002.assistant.md";
  const path3 = "/sessions/sess_root/messages/0003.user.md";
  const path4 = "/sessions/sess_root/messages/0004.assistant.md";

  const content = await runGrep(data, { path: messagesPath, pattern: "needle" });
  assert.equal(content.status, "success");
  assert.equal(content.source, "local");
  assert.equal(content.truncated, false);
  assert.equal(content.totalCount, 2);
  assert.ok(!("files" in content));
  assert.deepEqual(
    content.matches.map((match) => [match.path, match.line, match.text]),
    [
      [path3, 7, "root second question needle"],
      [path4, 8, "root second answer needle with more"],
    ],
  );
  assert.ok(!("before" in content.matches[0]));
  assert.ok(!("after" in content.matches[0]));
  const contentModel = assertBudget(content);
  assert.ok(contentModel.includes(`${path4}:8: root second answer needle with more`));

  const upperSensitive = await runGrep(data, { path: messagesPath, pattern: "NEEDLE" });
  assert.equal(upperSensitive.status, "success");
  assert.equal(upperSensitive.totalCount, 0);
  assert.deepEqual(upperSensitive.matches, []);
  assert.equal(assertBudget(upperSensitive), "No matches found.");

  const upperInsensitive = await runGrep(data, {
    path: messagesPath,
    pattern: "NEEDLE",
    "-i": true,
  });
  assert.equal(upperInsensitive.totalCount, 2);
  assert.equal(upperInsensitive.matches.length, 2);

  const regex = await runGrep(data, {
    path: messagesPath,
    pattern: "needle%with%more",
    mode: "like",
  });
  assert.equal(regex.totalCount, 1);
  assert.deepEqual(
    regex.matches.map((match) => [match.path, match.line]),
    [[path4, 8]],
  );

  const multiline = await runGrep(data, { path: messagesPath, pattern: "before\\nroot" });
  assert.equal(multiline.totalCount, 0);

  const multiLineSorted = await runGrep(data, {
    path: messagesPath,
    pattern: "root%",
    mode: "like",
  });
  assert.equal(multiLineSorted.totalCount, 4);
  assert.deepEqual(
    multiLineSorted.matches.map((match) => [match.path, match.line]),
    [
      [path1, 7],
      [path2, 7],
      [path3, 7],
      [path4, 8],
    ],
  );

  const filesMode = await runGrep(data, {
    path: messagesPath,
    pattern: "needle",
    output_mode: "files_with_matches",
  });
  assert.equal(filesMode.status, "success");
  assert.ok(!("matches" in filesMode));
  assert.equal(filesMode.totalCount, 2);
  assert.deepEqual(filesMode.files, [path3, path4]);
  assert.equal(assertBudget(filesMode), `${path3}\n${path4}`);

  const countMode = await runGrep(data, {
    path: messagesPath,
    pattern: "needle",
    output_mode: "count",
  });
  assert.equal(countMode.status, "success");
  assert.ok(!("matches" in countMode));
  assert.equal(countMode.totalCount, 2);
  assert.deepEqual(countMode.files, [`${path3}:1`, `${path4}:1`]);
  assert.equal(assertBudget(countMode), `${path3}:1\n${path4}:1`);

  const countLines = await runGrep(data, {
    path: messagesPath,
    pattern: "line",
    output_mode: "count",
  });
  assert.deepEqual(countLines.files, [`${path4}:3`]);
  assert.equal(countLines.totalCount, 1);

  const noFiles = await runGrep(data, {
    path: messagesPath,
    pattern: "no-such-text-anywhere",
    output_mode: "files_with_matches",
  });
  assert.equal(noFiles.status, "success");
  assert.equal(noFiles.totalCount, 0);
  assert.deepEqual(noFiles.files, []);
  assert.equal(assertBudget(noFiles), "No matches found.");

  const noCount = await runGrep(data, {
    path: messagesPath,
    pattern: "no-such-text-anywhere",
    output_mode: "count",
  });
  assert.equal(noCount.status, "success");
  assert.equal(noCount.totalCount, 0);
  assert.deepEqual(noCount.files, []);
  assert.equal(assertBudget(noCount), "No matches found.");
});

test("T-H9 grep：-A/-B/-C 上下文同文件边界、glob/path 限定、-n 与非法正则", async () => {
  const data = standardData();
  const messagesPath = "/sessions/sess_root/messages";
  const path4 = "/sessions/sess_root/messages/0004.assistant.md";

  const context = await runGrep(data, {
    path: messagesPath,
    pattern: "needle with more",
    "-C": 1,
  });
  assert.equal(context.matches.length, 1);
  const match = context.matches[0];
  assert.equal(match.path, path4);
  assert.equal(match.line, 8);
  assert.equal(match.text, "root second answer needle with more");
  assert.deepEqual(match.before, ["line before"]);
  assert.deepEqual(match.after, ["line after one"]);
  const contextModel = assertBudget(context);
  assert.ok(contextModel.includes(`${path4}:8: root second answer needle with more`));
  assert.ok(contextModel.includes(`${path4}-7- line before`));
  assert.ok(contextModel.includes(`${path4}-9- line after one`));

  const beforeAfter = await runGrep(data, {
    path: messagesPath,
    pattern: "needle with more",
    "-B": 1,
    "-A": 2,
  });
  assert.deepEqual(beforeAfter.matches[0].before, ["line before"]);
  assert.deepEqual(beforeAfter.matches[0].after, ["line after one", "line after two"]);

  const noContext = await runGrep(data, {
    path: messagesPath,
    pattern: "needle with more",
    "-A": 0,
    "-B": 0,
  });
  assert.ok(!("before" in noContext.matches[0]));
  assert.ok(!("after" in noContext.matches[0]));

  const startBoundary = await runGrep(data, {
    path: messagesPath,
    pattern: "root second answer needle",
    "-B": 10,
  });
  assert.equal(startBoundary.matches.length, 1);
  assert.equal(startBoundary.matches[0].line, 8);
  assert.equal(startBoundary.matches[0].before.length, 7);
  assert.equal(startBoundary.matches[0].before[0], "# Message 0004 · assistant");
  assert.equal(startBoundary.matches[0].before[6], "line before");
  assert.ok(!("after" in startBoundary.matches[0]));

  const firstLine = await runGrep(data, {
    path: messagesPath,
    pattern: "# Message 0002",
    "-B": 10,
  });
  assert.equal(firstLine.matches[0].line, 1);
  assert.ok(!("before" in firstLine.matches[0]));

  const endBoundary = await runGrep(data, {
    path: messagesPath,
    pattern: "line after two",
    "-A": 5,
    "-B": 1,
  });
  assert.equal(endBoundary.matches.length, 1);
  assert.equal(endBoundary.matches[0].line, 10);
  assert.deepEqual(endBoundary.matches[0].before, ["line after one"]);
  assert.ok(!("after" in endBoundary.matches[0]));

  const noNumbers = await runGrep(data, {
    path: messagesPath,
    pattern: "needle with more",
    "-C": 1,
    "-n": false,
  });
  assert.equal(noNumbers.matches[0].line, 8);
  const noNumbersModel = assertBudget(noNumbers);
  assert.ok(noNumbersModel.includes(`${path4}: root second answer needle with more`));
  assert.ok(noNumbersModel.includes(`${path4}- line before`));
  assert.doesNotMatch(noNumbersModel, /0004\.assistant\.md:8:/);
  assert.equal(formatHistoryModelContent(noNumbers), noNumbersModel);

  const childGrape = await runGrep(data, {
    path: "/sessions/sess_root",
    pattern: "grape",
    glob: "children/**",
  });
  assert.equal(childGrape.totalCount, 1);
  assert.deepEqual(
    childGrape.matches.map((entry) => [entry.path, entry.line, entry.text]),
    [["/sessions/sess_root/children/sess_child/messages/0001.user.md", 7, "child talking grape"]],
  );

  const forkKiwi = await runGrep(data, {
    path: "/",
    pattern: "kiwi",
    glob: "/sessions/sess_root/forks/**",
  });
  assert.equal(forkKiwi.totalCount, 1);
  assert.deepEqual(
    forkKiwi.matches.map((entry) => entry.path),
    ["/sessions/sess_root/forks/sess_fork/messages/0001.user.md"],
  );

  const userOnly = await runGrep(data, {
    path: messagesPath,
    pattern: "needle",
    glob: "*.user.md",
  });
  assert.equal(userOnly.totalCount, 1);
  assert.deepEqual(
    userOnly.matches.map((entry) => entry.path),
    ["/sessions/sess_root/messages/0003.user.md"],
  );

  const sideOnly = await runGrep(data, {
    path: "/sessions/sess_root/children/sess_side/messages",
    pattern: "melon",
  });
  assert.equal(sideOnly.status, "success");
  assert.equal(sideOnly.totalCount, 1);
  assert.equal(
    sideOnly.matches[0].path,
    "/sessions/sess_root/children/sess_side/messages/0001.user.md",
  );

  const cross = {
    matches: await grepUnion(
      (pattern) => runGrep(data, { path: "/sessions", pattern }),
      ["grape", "kiwi", "plum"],
    ),
  };
  assert.equal(cross.matches.length, 3);
  assert.deepEqual(
    cross.matches.map((entry) => entry.path),
    [
      "/sessions/sess_root/children/sess_child/children/sess_grandchild/messages/0001.user.md",
      "/sessions/sess_root/children/sess_child/messages/0001.user.md",
      "/sessions/sess_root/forks/sess_fork/messages/0001.user.md",
    ],
  );
  assert.ok(cross.matches.every((entry) => entry.line === 7));

  const selfGrep = await runGrep(
    data,
    { path: "/self/messages", pattern: "plum" },
    { selfSessionId: "sess_grandchild" },
  );
  assert.equal(selfGrep.totalCount, 1);
  assert.deepEqual(
    selfGrep.matches.map((entry) => [entry.path, entry.line]),
    [["/sessions/sess_root/children/sess_child/children/sess_grandchild/messages/0001.user.md", 7]],
  );

  // 不再有正则：括号就是普通字符，按字面搜索，没有命中也不是失败。
  const literalParen = await runGrep(data, { path: "/sessions", pattern: "(" });
  assert.equal(literalParen.status, "success");
  assert.equal(literalParen.matches.length, 0);

  const fileBase = await runGrep(data, {
    path: "/sessions/sess_root/meta.md",
    pattern: "x",
  });
  assert.equal(fileBase.status, "failed");
  assert.match(fileBase.error, /not a directory/i);

  const missingBase = await runGrep(data, {
    path: "/sessions/sess_missing",
    pattern: "x",
  });
  assert.equal(missingBase.status, "not_found");
});

test("T-H9 grep：head_limit/offset 续读与三种模式分页", async () => {
  const data = standardData();
  const messagesPath = "/sessions/sess_root/messages";
  const path1 = "/sessions/sess_root/messages/0001.user.md";
  const path2 = "/sessions/sess_root/messages/0002.assistant.md";
  const path3 = "/sessions/sess_root/messages/0003.user.md";
  const path4 = "/sessions/sess_root/messages/0004.assistant.md";

  const page1 = await runGrep(data, {
    path: messagesPath,
    pattern: "root%",
    mode: "like",
    head_limit: 2,
    offset: 0,
  });
  assert.equal(page1.status, "success");
  assert.equal(page1.totalCount, 4);
  assert.equal(page1.matches.length, 2);
  assert.equal(page1.truncated, true);
  assert.equal(page1.nextOffset, 2);
  assert.match(assertBudget(page1), /共 4 条，继续用 offset=2/);

  const page2 = await runGrep(data, {
    path: messagesPath,
    pattern: "root%",
    mode: "like",
    head_limit: 2,
    offset: 2,
  });
  assert.equal(page2.matches.length, 2);
  assert.equal(page2.totalCount, 4);
  assert.equal(page2.truncated, false);
  assert.equal(page2.nextOffset, undefined);
  assert.deepEqual(
    [...page1.matches, ...page2.matches].map((entry) => [entry.path, entry.line]),
    [
      [path1, 7],
      [path2, 7],
      [path3, 7],
      [path4, 8],
    ],
  );

  const beyond = await runGrep(data, {
    path: messagesPath,
    pattern: "root%",
    mode: "like",
    head_limit: 2,
    offset: 10,
  });
  assert.deepEqual(beyond.matches, []);
  assert.equal(beyond.totalCount, 4);
  assert.equal(beyond.truncated, false);
  assert.equal(beyond.nextOffset, undefined);

  const filesPage1 = await runGrep(data, {
    path: messagesPath,
    pattern: "root",
    output_mode: "files_with_matches",
    head_limit: 2,
    offset: 0,
  });
  assert.deepEqual(filesPage1.files, [path1, path2]);
  assert.equal(filesPage1.totalCount, 4);
  assert.equal(filesPage1.truncated, true);
  assert.equal(filesPage1.nextOffset, 2);
  assert.match(assertBudget(filesPage1), /共 4 条，继续用 offset=2/);

  const filesPage2 = await runGrep(data, {
    path: messagesPath,
    pattern: "root",
    output_mode: "files_with_matches",
    head_limit: 2,
    offset: 2,
  });
  assert.deepEqual(filesPage2.files, [path3, path4]);
  assert.equal(filesPage2.totalCount, 4);
  assert.equal(filesPage2.truncated, false);
  assert.equal(filesPage2.nextOffset, undefined);

  const countPage1 = await runGrep(data, {
    path: messagesPath,
    pattern: "root",
    output_mode: "count",
    head_limit: 2,
    offset: 0,
  });
  assert.deepEqual(countPage1.files, [`${path1}:1`, `${path2}:1`]);
  assert.equal(countPage1.totalCount, 4);
  assert.equal(countPage1.truncated, true);
  assert.equal(countPage1.nextOffset, 2);
  assert.match(assertBudget(countPage1), /共 4 条，继续用 offset=2/);

  const countPage2 = await runGrep(data, {
    path: messagesPath,
    pattern: "root",
    output_mode: "count",
    head_limit: 2,
    offset: 2,
  });
  assert.deepEqual(countPage2.files, [`${path3}:1`, `${path4}:1`]);
  assert.equal(countPage2.totalCount, 4);
  assert.equal(countPage2.truncated, false);
  assert.equal(countPage2.nextOffset, undefined);
});

// ── T-H10 错误、上限与确定性 ──────────────────────────────────────────────

test("T-H10 预算：read 分页/单行截断、list 摘要截断、grep 单条与累积截断", async () => {
  const { data, bigLines, hugeLine, messages } = budgetData();
  const readPath = "/sessions/sess_budget/messages/0001.user.md";
  const hugePath = "/sessions/sess_budget/messages/0002.assistant.md";
  const fullExpected = renderMessageFile(messages[0], 1);

  const firstRead = await runRead(data, { path: readPath, offset: 1, limit: 5000 });
  assert.equal(firstRead.status, "success");
  assert.equal(firstRead.truncated, true);
  assert.ok(firstRead.nextOffset > 1);
  assert.ok(Buffer.byteLength(firstRead.content, "utf8") <= HISTORY_OUTPUT_MAX_BYTES);
  assert.match(assertBudget(firstRead), /共 \d+ 行，继续用 offset=\d+/);

  const chunks = [firstRead.content];
  let previousOffset = 1;
  let current = firstRead;
  let readPages = 0;
  while (current.truncated) {
    const nextOffset = current.nextOffset;
    assert.ok(Number.isInteger(nextOffset) && nextOffset > previousOffset);
    previousOffset = nextOffset;
    current = await runRead(data, { path: readPath, offset: nextOffset, limit: 5000 });
    assert.equal(current.startLine, nextOffset);
    assert.equal(current.totalLines, firstRead.totalLines);
    assert.equal(current.truncated, current.nextOffset !== undefined);
    assert.ok(Buffer.byteLength(current.content, "utf8") <= HISTORY_OUTPUT_MAX_BYTES);
    assertBudget(current);
    chunks.push(current.content);
    readPages += 1;
    assert.ok(readPages < 30, "read pagination must terminate");
  }
  assert.equal(current.nextOffset, undefined);
  assert.equal(chunks.join("\n"), fullExpected);
  assert.ok(readPages >= 1);

  const hugeHead = await runRead(data, { path: hugePath, offset: 1, limit: 10 });
  assert.equal(hugeHead.status, "success");
  assert.equal(hugeHead.endLine, 6);
  assert.equal(hugeHead.truncated, true);
  assert.equal(hugeHead.nextOffset, 7);
  assertBudget(hugeHead);

  const hugeLineRead = await runRead(data, { path: hugePath, offset: 7, limit: 10 });
  assert.equal(hugeLineRead.startLine, 7);
  assert.equal(hugeLineRead.endLine, 7);
  assert.equal(hugeLineRead.truncated, true);
  assert.equal(hugeLineRead.nextOffset, 8);
  assert.ok(hugeLineRead.content.startsWith("needle 中"));
  assert.ok(hugeLineRead.content.length < hugeLine.length);
  assert.ok(Buffer.byteLength(hugeLineRead.content, "utf8") <= HISTORY_OUTPUT_MAX_BYTES);
  assertBudget(hugeLineRead);

  const afterHuge = await runRead(data, { path: hugePath, offset: 8, limit: 10 });
  assert.equal(afterHuge.status, "success");
  assert.equal(afterHuge.content, "");
  assert.equal(afterHuge.truncated, false);
  assert.equal(afterHuge.nextOffset, undefined);
  assertBudget(afterHuge);

  const listFirst = await runList(data, { path: "/sessions", limit: 1000 });
  assert.equal(listFirst.status, "success");
  assert.equal(listFirst.totalCount, 2);
  assert.equal(listFirst.truncated, true);
  assert.equal(listFirst.nextOffset, 1);
  assert.equal(listFirst.entries.length, 1);
  assert.equal(listFirst.entries[0].path, "/sessions/sess_longtitle");
  assert.ok(listFirst.entries[0].summary !== undefined);
  assert.ok(listFirst.entries[0].summary.length < "长标题".repeat(20000).length);
  assert.match(assertBudget(listFirst), /共 2 条，继续用 offset=1/);

  const listSecond = await runList(data, { path: "/sessions", limit: 1000, offset: 1 });
  assert.equal(listSecond.truncated, false);
  assert.equal(listSecond.nextOffset, undefined);
  assert.deepEqual(
    listSecond.entries.map((entry) => entry.path),
    ["/sessions/sess_budget"],
  );
  assertBudget(listSecond);

  const hugeGrep = await runGrep(data, {
    path: "/sessions/sess_budget/messages",
    pattern: "needle",
    glob: "0002.assistant.md",
    head_limit: 10,
  });
  assert.equal(hugeGrep.status, "success");
  assert.equal(hugeGrep.totalCount, 1);
  assert.equal(hugeGrep.matches.length, 1);
  assert.equal(hugeGrep.matches[0].line, 7);
  assert.ok(hugeGrep.matches[0].text.startsWith("needle 中"));
  assert.ok(hugeGrep.matches[0].text.length < hugeLine.length);
  assert.equal(hugeGrep.truncated, true);
  assert.equal(hugeGrep.nextOffset, 1);
  assertBudget(hugeGrep);

  const allMatchesPath = "/sessions/sess_budget/messages";
  const expectedTotal = 1201;
  let grepPage = await runGrep(data, {
    path: allMatchesPath,
    pattern: "needle",
    head_limit: 1000,
  });
  assert.equal(grepPage.totalCount, expectedTotal);
  assert.equal(grepPage.truncated, true);
  assert.ok(grepPage.matches.length > 0 && grepPage.matches.length < expectedTotal);
  assertBudget(grepPage);

  const collected = [];
  let grepOffset = 0;
  let grepPages = 0;
  while (true) {
    assertBudget(grepPage);
    assert.equal(grepPage.totalCount, expectedTotal);
    collected.push(...grepPage.matches);
    if (!grepPage.truncated) break;
    const nextOffset = grepPage.nextOffset;
    assert.equal(nextOffset, grepOffset + grepPage.matches.length);
    assert.ok(nextOffset > grepOffset);
    grepOffset = nextOffset;
    grepPage = await runGrep(data, {
      path: allMatchesPath,
      pattern: "needle",
      head_limit: 1000,
      offset: grepOffset,
    });
    grepPages += 1;
    assert.ok(grepPages < 30, "grep pagination must terminate");
  }
  assert.equal(grepPage.nextOffset, undefined);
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

test("T-H10 预算：list/glob 累积截断与单条超长条目截断", async () => {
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

  let globPage = await runGlob(bigTreeData, { path: "/", pattern: "**/meta.md", limit: 1000 });
  assert.equal(globPage.status, "success");
  assert.equal(globPage.totalCount, 200);
  assert.equal(globPage.truncated, true);
  assertBudget(globPage);
  const globPaths = [];
  let globOffset = 0;
  let globPages = 0;
  while (true) {
    assertBudget(globPage);
    assert.equal(globPage.totalCount, 200);
    assert.ok(globPage.paths.length > 0);
    globPaths.push(...globPage.paths);
    if (!globPage.truncated) break;
    const nextOffset = globPage.nextOffset;
    assert.equal(nextOffset, globOffset + globPage.paths.length);
    globOffset = nextOffset;
    globPage = await runGlob(bigTreeData, {
      path: "/",
      pattern: "**/meta.md",
      limit: 1000,
      offset: globOffset,
    });
    globPages += 1;
    assert.ok(globPages < 20, "glob pagination must terminate");
  }
  assert.equal(globPage.nextOffset, undefined);
  assert.ok(globPages >= 1);
  assert.equal(globPaths.length, 200);
  const expectedGlobPaths = sessions.map((session) => `/sessions/${session.id}/meta.md`).sort();
  assert.deepEqual(globPaths, expectedGlobPaths);

  let listPage = await runList(bigTreeData, { path: "/sessions", limit: 1000 });
  assert.equal(listPage.status, "success");
  assert.equal(listPage.totalCount, 200);
  assert.equal(listPage.truncated, true);
  assertBudget(listPage);
  const listPaths = [];
  let listOffset = 0;
  let listPages = 0;
  while (true) {
    assertBudget(listPage);
    assert.equal(listPage.totalCount, 200);
    assert.ok(listPage.entries.length > 0);
    listPaths.push(...listPage.entries.map((entry) => entry.path));
    if (!listPage.truncated) break;
    const nextOffset = listPage.nextOffset;
    assert.equal(nextOffset, listOffset + listPage.entries.length);
    listOffset = nextOffset;
    listPage = await runList(bigTreeData, {
      path: "/sessions",
      limit: 1000,
      offset: listOffset,
    });
    listPages += 1;
    assert.ok(listPages < 20, "list pagination must terminate");
  }
  assert.equal(listPage.nextOffset, undefined);
  assert.ok(listPages >= 1);
  assert.equal(listPaths.length, 200);
  assert.equal(new Set(listPaths).size, 200);

  const longId = `sess_${"a".repeat(103000)}`;
  const longIdData = {
    sessions: [sessionInfo(longId, { title: "Long id", updated: BASE_TIME })],
    messagesBySession: {},
  };
  const longGlob = await runGlob(longIdData, { path: "/", pattern: "**/meta.md", limit: 10 });
  assert.equal(longGlob.status, "success");
  assert.equal(longGlob.totalCount, 1);
  assert.equal(longGlob.truncated, true);
  assert.equal(longGlob.nextOffset, 1);
  assert.equal(longGlob.paths.length, 1);
  assert.ok(longGlob.paths[0].startsWith("/sessions/sess_aaa"));
  assert.ok(longGlob.paths[0].length < `/sessions/${longId}/meta.md`.length);
  assertBudget(longGlob);

  const longList = await runList(longIdData, { path: "/sessions", limit: 10 });
  assert.equal(longList.status, "success");
  assert.equal(longList.totalCount, 1);
  assert.equal(longList.entries.length, 1);
  assert.equal(longList.truncated, true);
  assert.equal(longList.nextOffset, 1);
  assert.ok(longList.entries[0].path.startsWith("/sessions/sess_aaa"));
  assert.ok(longList.entries[0].path.length < `/sessions/${longId}`.length);
  assertBudget(longList);
});

test("T-H10 确定性、排序 tie-break、状态分类与 strict 输出校验", async () => {
  const data = standardData();
  const runs = [
    () => runList(data, { path: "/sessions/sess_root/messages", limit: 3 }),
    () =>
      runRead(data, {
        path: "/sessions/sess_root/messages/0004.assistant.md",
        offset: 2,
        limit: 4,
      }),
    () => runGlob(data, { path: "/sessions/sess_root/messages", pattern: "*.md", limit: 3 }),
    () => runGrep(data, { path: "/sessions/sess_root/messages", pattern: "root", head_limit: 2 }),
    () =>
      runGrep(data, {
        path: "/sessions/sess_root/messages",
        pattern: "needle",
        output_mode: "count",
        head_limit: 1,
      }),
  ];
  for (const execute of runs) {
    const first = await execute();
    const second = await execute();
    assert.deepEqual(first, second);
    assert.equal(formatHistoryModelContent(first), formatHistoryModelContent(second));
    assertBudget(first);
  }

  const tieData = {
    sessions: [
      sessionInfo("sess_tieB", { updated: BASE_TIME + 100 }),
      sessionInfo("sess_tieA", { updated: BASE_TIME + 100 }),
      sessionInfo("sess_new", { updated: BASE_TIME + 200 }),
    ],
    messagesBySession: {},
  };
  const ordered = await runList(tieData, { path: "/sessions" });
  assert.deepEqual(
    ordered.entries.map((entry) => entry.path),
    ["/sessions/sess_new", "/sessions/sess_tieA", "/sessions/sess_tieB"],
  );

  const cases = [
    [() => runList(data, { path: "/sessions/sess_missing" }), "not_found"],
    [() => runList(data, { path: "/sessions/sess_root/meta.md" }), "failed"],
    [() => runList(data, { path: "sessions/sess_root" }), "failed"],
    [() => runList(data, { path: "/unknown" }), "failed"],
    [() => runList(data, { path: "/sessions/bad_id/meta.md" }), "failed"],
    [() => runRead(data, { path: "/sessions/sess_missing/meta.md" }), "not_found"],
    [() => runRead(data, { path: "/self/meta.md" }), "not_found"],
    [() => runRead(data, { path: "/sessions/sess_root/messages" }), "failed"],
    [() => runRead(data, { path: "/sessions/../meta.md" }), "failed"],
    [() => runRead(data, { path: "/sessions/sess_root/messages/0009.user.md" }), "not_found"],
    [() => runRead(data, { path: "/sessions/sess_root/branches/gen-9999/meta.md" }), "not_found"],
    [() => runList(data, { path: "/sessions/sess_root/messages/0009.user.md" }), "not_found"],
    [() => runList(data, { path: "/sessions/sess_root/messages/0001.assistant.md" }), "not_found"],
    [() => runList(data, { path: "/sessions/sess_root/messages/0004.assistant.md" }), "failed"],
    [() => runGlob(data, { path: "/sessions/sess_missing", pattern: "*" }), "not_found"],
    [() => runGlob(data, { path: "/sessions/sess_root/meta.md", pattern: "*" }), "failed"],
    [
      () => runGlob(data, { path: "/sessions/sess_root/messages/0009.user.md", pattern: "*" }),
      "not_found",
    ],
    [
      () => runGlob(data, { path: "/sessions/sess_root/messages/0001.assistant.md", pattern: "*" }),
      "not_found",
    ],
    [
      () => runGlob(data, { path: "/sessions/sess_root/messages/0004.assistant.md", pattern: "*" }),
      "failed",
    ],
    [() => runGrep(data, { path: "/sessions/sess_missing", pattern: "x" }), "not_found"],
    [() => runGrep(data, { path: "/sessions/sess_root/meta.md", pattern: "x" }), "failed"],
    [
      () => runGrep(data, { path: "/sessions/sess_root/messages/0009.user.md", pattern: "x" }),
      "not_found",
    ],
    [
      () => runGrep(data, { path: "/sessions/sess_root/messages/0001.assistant.md", pattern: "x" }),
      "not_found",
    ],
    [
      () => runGrep(data, { path: "/sessions/sess_root/messages/0004.assistant.md", pattern: "x" }),
      "failed",
    ],
  ];
  for (const [execute, expected] of cases) {
    const output = await execute();
    assert.equal(output.status, expected);
    assert.equal(output.source, "none");
    assert.equal(output.truncated, false);
    assert.equal(output.totalCount, undefined);
    assert.equal(output.nextOffset, undefined);
    assert.ok(typeof output.error === "string" && output.error.length > 0);
    assert.match(assertBudget(output), /^History (list|read|glob|grep) (not found|failed): /);
  }
});

test("history-search 纯函数对省略的参数应用输入默认值", async () => {
  const data = standardData();
  const loader = makeLoader(data);

  const list = await listHistory({}, loader);
  assert.equal(list.status, "success");
  assert.deepEqual(
    list.entries.map((entry) => entry.path),
    ["/sessions"],
  );

  const read = await readHistory(
    { path: "/sessions/sess_root/messages/0004.assistant.md" },
    loader,
  );
  assert.equal(read.status, "success");
  assert.equal(read.startLine, 1);
  assert.equal(read.endLine, 10);

  const glob = await globHistory({ pattern: "**/sess_fork/meta.md" }, loader);
  assert.equal(glob.status, "success");
  assert.deepEqual(glob.paths, ["/sessions/sess_root/forks/sess_fork/meta.md"]);

  const grep = await grepHistory({ pattern: "needle" }, loader);
  assert.equal(grep.status, "success");
  assert.equal(grep.totalCount, 2);
  assert.equal(grep.matches.length, 2);
  assert.deepEqual(
    grep.matches.map((entry) => entry.path),
    ["/sessions/sess_root/messages/0003.user.md", "/sessions/sess_root/messages/0004.assistant.md"],
  );
});

test("T-H8/T-H9 搜索去重：branches 之外跳过活跃分支，branches 起点仍命中活跃分支", async () => {
  const data = standardData();

  const fromSessions = await runGrep(data, { path: "/sessions", pattern: "needle" });
  assert.equal(fromSessions.status, "success");
  assert.equal(fromSessions.totalCount, 2);
  assert.deepEqual(
    fromSessions.matches.map((match) => [match.path, match.line]),
    [
      ["/sessions/sess_root/messages/0003.user.md", 7],
      ["/sessions/sess_root/messages/0004.assistant.md", 8],
    ],
  );
  const fromSessionsPaths = fromSessions.matches.map((match) => match.path);
  assert.equal(new Set(fromSessionsPaths).size, fromSessionsPaths.length);
  assert.ok(
    fromSessions.matches.every((match) => !match.path.includes("/branches/gen-")),
    "搜索起点在 branches 之外时不应返回活跃分支路径",
  );

  const multiSession = {
    matches: await grepUnion(
      (pattern) => runGrep(data, { path: "/sessions", pattern }),
      ["grape", "kiwi", "plum"],
    ),
  };
  assert.equal(multiSession.matches.length, 3);
  assert.equal(
    new Set(multiSession.matches.map((match) => match.path)).size,
    multiSession.matches.length,
  );
  assert.ok(multiSession.matches.every((match) => !match.path.includes("/branches/gen-")));

  const fromBranches = await runGrep(data, {
    path: "/sessions/sess_root/branches",
    pattern: "needle",
  });
  assert.equal(fromBranches.status, "success");
  assert.equal(fromBranches.totalCount, 2);
  assert.deepEqual(
    fromBranches.matches.map((match) => [match.path, match.line]),
    [
      ["/sessions/sess_root/branches/gen-0000/messages/0003.user.md", 7],
      ["/sessions/sess_root/branches/gen-0000/messages/0004.assistant.md", 8],
    ],
  );

  const fromBranchMessages = await runGrep(data, {
    path: "/sessions/sess_root/branches/gen-0000/messages",
    pattern: "needle",
  });
  assert.equal(fromBranchMessages.status, "success");
  assert.deepEqual(
    fromBranchMessages.matches.map((match) => match.path),
    fromBranches.matches.map((match) => match.path),
  );

  const globOutside = await runGlob(data, { path: "/sessions", pattern: "**/meta.md" });
  assert.equal(globOutside.status, "success");
  assert.ok(globOutside.paths.includes("/sessions/sess_root/meta.md"));
  assert.ok(globOutside.paths.every((path) => !path.includes("/branches/gen-")));

  const globInsideBranches = await runGlob(data, {
    path: "/sessions/sess_root/branches",
    pattern: "**/*.md",
  });
  assert.equal(globInsideBranches.status, "success");
  assert.deepEqual(globInsideBranches.paths, [
    "/sessions/sess_root/branches/gen-0000/messages/0001.user.md",
    "/sessions/sess_root/branches/gen-0000/messages/0002.assistant.md",
    "/sessions/sess_root/branches/gen-0000/messages/0003.user.md",
    "/sessions/sess_root/branches/gen-0000/messages/0004.assistant.md",
    "/sessions/sess_root/branches/gen-0000/meta.md",
  ]);
});

// ─── 跨会话加载预算与中止 ────────────────────────────────────────────────────────

test("跨会话检索超过加载预算时返回可读失败，不再把整个会话库读进内存", async () => {
  const { HISTORY_MAX_MESSAGES_ACROSS_SESSIONS } =
    await import("../src/session-context/history-render.js");
  const perSession = Math.ceil(HISTORY_MAX_MESSAGES_ACROSS_SESSIONS / 8);
  const sessions = [];
  const messagesBySession = {};
  for (let index = 0; index < 10; index += 1) {
    const id = `sess_budget_${index}`;
    sessions.push(sessionInfo(id));
    messagesBySession[id] = Array.from({ length: perSession }, (_, messageIndex) =>
      textMessage(id, "user", `msg_${index}_${messageIndex}`, `needle ${messageIndex}`),
    );
  }
  const calls = { loadSessions: 0, loadMessages: [] };
  const output = await grepHistory(
    HistoryGrepParamSchema.parse({ pattern: "needle" }),
    makeLoader({ sessions, messagesBySession }, calls),
  );
  assert.equal(output.status, "failed");
  assert.match(output.error, /Search scope is too large/);
  // 超限后立刻停下：不会把 10 个会话全部读完。
  assert.ok(calls.loadMessages.length < 10, `实际加载了 ${calls.loadMessages.length} 个会话`);
});

test("路径落在单个会话内时不受跨会话预算限制", async () => {
  const id = "sess_single_big";
  const messagesBySession = {
    [id]: Array.from({ length: 400 }, (_, messageIndex) =>
      textMessage(id, "user", `msg_big_${messageIndex}`, `needle ${messageIndex}`),
    ),
  };
  const output = await runGrep(
    { sessions: [sessionInfo(id)], messagesBySession },
    { path: `/sessions/${id}/messages`, pattern: "needle", head_limit: 5 },
  );
  assert.equal(output.status, "success");
  assert.equal(output.action, "grep");
});

test("检索过程中收到中止信号时抛出中止，而不是继续跑完", async () => {
  const id = "sess_abort";
  const messagesBySession = {
    [id]: Array.from({ length: 50 }, (_, messageIndex) =>
      textMessage(id, "user", `msg_abort_${messageIndex}`, `needle ${messageIndex}`),
    ),
  };
  const controller = new AbortController();
  const loader = makeLoader({ sessions: [sessionInfo(id)], messagesBySession });
  const pending = grepHistory(
    { path: `/sessions/${id}/messages`, pattern: "needle" },
    {
      ...loader,
      loadMessages: async (sessionId) => {
        controller.abort();
        return loader.loadMessages(sessionId);
      },
    },
    { abortSignal: controller.signal },
  );
  await assert.rejects(pending, (error) => error?.name === "AbortError");
});

// ─── 存储层下推检索 ────────────────────────────────────────────────────────────

test("存储层能下推时：只为命中的会话加载消息，未命中的会话不计入加载量", async () => {
  const sessions = [];
  const messagesBySession = {};
  for (let index = 0; index < 40; index += 1) {
    const id = `sess_push_${index}`;
    sessions.push(sessionInfo(id));
    messagesBySession[id] = Array.from({ length: 600 }, (_, messageIndex) =>
      textMessage(id, "user", `msg_${index}_${messageIndex}`, `plain ${messageIndex}`),
    );
  }
  // 命中落在两个会话上，其中一个有 600 条消息，总量远超 20,000 条的跨会话预算。
  messagesBySession.sess_push_7[3] = textMessage("sess_push_7", "user", "msg_7_3", "rare token");
  messagesBySession.sess_push_30[590] = textMessage(
    "sess_push_30",
    "assistant",
    "msg_30_590",
    "another rare token here",
  );
  const calls = { loadSessions: 0, loadMessages: [], searchInputs: [] };
  const base = makeLoader({ sessions, messagesBySession }, calls);
  const loader = {
    ...base,
    searchSessionText: async (input) => {
      calls.searchInputs.push(input);
      const hits = [];
      for (const [sessionId, messages] of Object.entries(messagesBySession)) {
        for (const message of messages) {
          const text = message.parts[0].text.toLowerCase();
          const needle = input.pattern.toLowerCase();
          const hit = input.mode === "like" ? text.includes(needle) : text.includes(needle);
          if (hit) {
            hits.push({
              sessionID: sessionId,
              messageID: message.info.id,
              partID: message.parts[0].id,
              role: message.info.role,
              text: message.parts[0].text,
            });
          }
        }
      }
      return { hits, truncated: false };
    },
  };
  const output = await grepHistory(HistoryGrepParamSchema.parse({ pattern: "rare token" }), loader);
  assert.equal(output.status, "success");
  assert.equal(output.totalCount, 2);
  assert.deepEqual(
    output.matches.map((match) => match.path),
    [
      "/sessions/sess_push_30/messages/0591.assistant.md",
      "/sessions/sess_push_7/messages/0004.user.md",
    ],
  );
  // 只有命中的两个会话被读了消息。
  assert.deepEqual([...calls.loadMessages].sort(), ["sess_push_30", "sess_push_7"]);
  assert.equal(output.truncated, false);
  assert.equal(output.note, undefined);
  // 下推时带上了模式与大小写选项，没有限定会话（从根路径发起）。
  assert.equal(calls.searchInputs.length, 1);
  assert.equal(calls.searchInputs[0].mode, "literal");
  assert.equal(calls.searchInputs[0].ignoreCase, false);
  assert.equal(calls.searchInputs[0].sessionIDs, undefined);
});

test("存储层下推：限定路径只检索该子树的会话，glob 仍生效，候选达上限时给出提示", async () => {
  const data = standardData();
  const inputs = [];
  let truncateNext = false;
  const loader = {
    ...makeLoader(data),
    searchSessionText: async (input) => {
      inputs.push(input);
      const needle = input.ignoreCase ? input.pattern.toLowerCase() : input.pattern;
      const hits = [];
      for (const sessionId of input.sessionIDs ?? Object.keys(data.messagesBySession)) {
        for (const message of data.messagesBySession[sessionId] ?? []) {
          for (const part of message.parts) {
            if (part.type !== "text" || part.ignored) continue;
            const text = input.ignoreCase ? part.text.toLowerCase() : part.text;
            if (text.includes(needle)) {
              hits.push({
                sessionID: sessionId,
                messageID: message.info.id,
                partID: part.id,
                role: message.info.role,
                text: part.text,
              });
            }
          }
        }
      }
      return { hits: hits.slice(0, input.limit), truncated: truncateNext };
    },
  };

  const scoped = await grepHistory(
    HistoryGrepParamSchema.parse({ path: "/sessions/sess_root/children", pattern: "grape" }),
    loader,
  );
  assert.deepEqual(inputs.at(-1).sessionIDs, ["sess_child", "sess_grandchild", "sess_side"]);
  assert.deepEqual(
    scoped.matches.map((match) => match.path),
    ["/sessions/sess_root/children/sess_child/messages/0001.user.md"],
  );

  const withGlob = await grepHistory(
    HistoryGrepParamSchema.parse({ path: "/", pattern: "root%", mode: "like", glob: "**/meta.md" }),
    loader,
  );
  // 命中的是消息文件，glob 只放行 meta.md：没有结果，但也不是失败。
  assert.equal(withGlob.status, "success");
  assert.equal(withGlob.totalCount, 0);

  truncateNext = true;
  const truncated = await grepHistory(
    HistoryGrepParamSchema.parse({ path: "/", pattern: "needle" }),
    loader,
  );
  assert.equal(truncated.status, "success");
  assert.match(truncated.note, /results are incomplete/);
});

// ─── 下推检索的内存上限 ────────────────────────────────────────────────────────

/** 按正文子串筛出命中的下推 loader；行为对齐 SQLite 侧的 literal 检索。 */
function pushdownLoader(data, calls = { loadSessions: 0, loadMessages: [], searchInputs: [] }) {
  return {
    ...makeLoader(data, calls),
    searchSessionText: async (input) => {
      calls.searchInputs.push(input);
      const hits = [];
      for (const sessionId of input.sessionIDs ?? Object.keys(data.messagesBySession)) {
        for (const message of data.messagesBySession[sessionId] ?? []) {
          for (const part of message.parts) {
            if (part.type !== "text" || !part.text.includes(input.pattern)) continue;
            hits.push({
              sessionID: sessionId,
              messageID: message.info.id,
              partID: part.id,
              role: message.info.role,
              text: part.text,
            });
          }
        }
      }
      return { hits, truncated: false };
    },
  };
}

test("存储层下推：只加载直接命中的会话，命中会话的父/兄弟/子会话不再跟着进内存", async () => {
  const plain = (id, count) =>
    Array.from({ length: count }, (_, index) =>
      textMessage(id, "user", `msg_${id}_${index}`, `plain ${index}`),
    );
  const data = {
    sessions: [
      sessionInfo("sess_prune_root"),
      sessionInfo("sess_prune_hit", { parentID: "sess_prune_root", taskType: "subagent_child" }),
      sessionInfo("sess_prune_miss", { parentID: "sess_prune_root", taskType: "subagent_child" }),
      sessionInfo("sess_prune_quiet", { parentID: "sess_prune_hit", taskType: "subagent_child" }),
      sessionInfo("sess_prune_other"),
      sessionInfo("sess_prune_nested", {
        parentID: "sess_prune_other",
        taskType: "subagent_child",
      }),
    ],
    messagesBySession: {
      sess_prune_root: plain("sess_prune_root", 30),
      sess_prune_hit: [
        textMessage("sess_prune_hit", "user", "msg_hit_0", "prune needle alpha"),
        ...plain("sess_prune_hit", 30),
      ],
      sess_prune_miss: plain("sess_prune_miss", 30),
      sess_prune_quiet: plain("sess_prune_quiet", 30),
      // 命中只落在子会话上：父会话自己的正文没有命中，也不该被加载。
      sess_prune_other: plain("sess_prune_other", 30),
      sess_prune_nested: [
        textMessage("sess_prune_nested", "user", "msg_nested_0", "prune needle beta"),
      ],
    },
  };
  const calls = { loadSessions: 0, loadMessages: [], searchInputs: [] };
  const output = await grepHistory(
    HistoryGrepParamSchema.parse({ path: "/", pattern: "prune needle" }),
    pushdownLoader(data, calls),
  );
  assert.equal(output.status, "success");
  assert.equal(output.totalCount, 2);
  assert.deepEqual(
    output.matches.map((match) => match.path),
    [
      "/sessions/sess_prune_other/children/sess_prune_nested/messages/0001.user.md",
      "/sessions/sess_prune_root/children/sess_prune_hit/messages/0001.user.md",
    ],
  );
  assert.deepEqual([...calls.loadMessages].sort(), ["sess_prune_hit", "sess_prune_nested"]);
});

test("存储层下推：命中会话的正文总量超过跨会话预算时返回可读失败并列出可收窄的会话", async () => {
  const { HISTORY_MAX_MESSAGES_ACROSS_SESSIONS } =
    await import("../src/session-context/history-render.js");
  const perSession = Math.ceil(HISTORY_MAX_MESSAGES_ACROSS_SESSIONS / 3);
  const sessions = [];
  const messagesBySession = {};
  for (let index = 0; index < 5; index += 1) {
    const id = `sess_cap_${index}`;
    sessions.push(sessionInfo(id));
    messagesBySession[id] = Array.from({ length: perSession }, (_, messageIndex) =>
      textMessage(
        id,
        "user",
        `msg_cap_${index}_${messageIndex}`,
        messageIndex === 0 ? "cap needle" : `plain ${messageIndex}`,
      ),
    );
  }
  const calls = { loadSessions: 0, loadMessages: [], searchInputs: [] };
  const output = await grepHistory(
    HistoryGrepParamSchema.parse({ path: "/", pattern: "cap needle" }),
    pushdownLoader({ sessions, messagesBySession }, calls),
  );
  assert.equal(output.status, "failed");
  assert.match(output.error, /Search scope is too large/);
  // 失败信息要告诉调用方该往哪个会话收窄，而不是只说「缩小范围」。
  assert.match(output.error, /sess_cap_\d/);
  assert.match(output.error, /\/sessions\/<sessionId>\/messages/);
  // 超限后立刻停下：5 个命中会话不会全部读完。
  assert.ok(calls.loadMessages.length < 5, `实际加载了 ${calls.loadMessages.length} 个会话`);
  assert.ok(calls.loadMessages.length > 0);
});
