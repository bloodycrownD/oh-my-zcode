#!/usr/bin/env node
/**
 * History 虚拟目录树线验收（docs/iterations/history-tool/spec.md T-H2 / T-H3 / T-H4 相关路径层）。
 *
 * 覆盖：路径解析与 /self、非法路径段拒绝、会话树归类/孤儿/环路、目录排序、消息文件命名与
 * model-only 跳过、branches/gen 与 discarded 残留条件、walkVirtualFiles、glob 纯函数。
 *
 * 运行方式：在 apps/zcode-cli/packages/core 下
 *   node <repo>/node_modules/tsx/dist/cli.mjs --test scripts/test-history-path.mjs
 */

import assert from "node:assert/strict";
import { test } from "node:test";

const {
  buildSessionTree,
  compareHistoryPaths,
  isHistoryFileNode,
  listVirtualDir,
  resolveVirtualPath,
  walkVirtualFiles,
} = await import("../src/session-context/history-path.js");
const { compileHistoryGlob, matchHistoryGlob, matchHistoryGlobSegments } =
  await import("../src/session-context/history-glob.js");

const T0 = 1_700_000_000_000;

function at(offset) {
  return { updated: T0 + offset };
}

function session(id, { time = {}, ...rest } = {}) {
  return {
    id,
    projectID: "proj_test",
    taskType: "interactive",
    slug: id,
    directory: "D:/workspace/demo",
    title: `Session ${id}`,
    version: "1.0.0",
    ...rest,
    time: { created: T0, updated: T0, ...time },
  };
}

let partSeq = 0;
function textPart(text) {
  partSeq += 1;
  return {
    id: `prt_${partSeq}`,
    sessionID: "sess_placeholder",
    messageID: "msg_placeholder",
    type: "text",
    text,
  };
}

function message(id, role, text, extra = {}) {
  const { parts, ...infoExtra } = extra;
  return {
    info: {
      id,
      sessionID: "sess_placeholder",
      role,
      time: { created: T0 },
      agent: "default",
      ...infoExtra,
    },
    parts: parts ?? [textPart(text)],
  };
}

function loaderFor(messagesById, calls) {
  return (sessionId) => {
    calls?.push(sessionId);
    return messagesById[sessionId] ?? [];
  };
}

function asyncLoaderFor(messagesById, calls) {
  return async (sessionId) => {
    calls?.push(sessionId);
    return messagesById[sessionId] ?? [];
  };
}

function mainFixture() {
  const sessions = [
    session("sess_beta", { title: "Beta root", time: at(400) }),
    session("sess_alpha", { title: "Alpha root", time: at(500) }),
    session("sess_tieB", { title: "Tie B", time: at(300) }),
    session("sess_tieA", { title: "Tie A", time: at(300) }),
    session("sess_orphan", { title: "Orphan", parentID: "sess_missing_parent", time: at(350) }),
    session("sess_cycleB", { title: "Cycle B", parentID: "sess_cycleA", time: at(100) }),
    session("sess_cycleA", { title: "Cycle A", parentID: "sess_cycleB", time: at(110) }),
    session("sess_cycleLeaf", { title: "Cycle leaf", parentID: "sess_cycleA", time: at(105) }),
    session("sess_sub", {
      title: "Subagent",
      parentID: "sess_alpha",
      taskType: "subagent_child",
      time: at(480),
    }),
    session("sess_side", {
      title: "Side chat",
      parentID: "sess_alpha",
      taskType: "selection_side_chat",
      time: at(470),
    }),
    session("sess_wf", {
      title: "Workflow",
      parentID: "sess_alpha",
      taskType: "workflow_child",
      time: at(460),
    }),
    session("sess_nested", {
      title: "Nested",
      parentID: "sess_wf",
      taskType: "nested_workflow_child",
      time: at(450),
    }),
    session("sess_fork", {
      title: "Fork",
      parentID: "sess_alpha",
      taskType: "fork",
      time: at(490),
    }),
    session("sess_fork_child", {
      title: "Fork child",
      parentID: "sess_fork",
      taskType: "subagent_child",
      time: at(440),
    }),
  ];
  const messagesById = {
    sess_alpha: [
      message("msg_a1", "user", "First question"),
      message("msg_a2", "assistant", "Second answer"),
      message("msg_a3", "user", "Hidden model only", { visibility: "model-only" }),
      message("msg_a4", "assistant", "Fourth answer"),
    ],
    sess_beta: [
      message("msg_b1", "user", "Beta prompt"),
      message("msg_b2", "assistant", "Beta answer"),
    ],
    sess_nested: [
      message("msg_n1", "user", "Nested secret keyword"),
      message("msg_n2", "assistant", "Nested reply"),
    ],
    sess_fork: [message("msg_f1", "assistant", "Fork reply")],
  };
  return { sessions, tree: buildSessionTree(sessions), messagesById };
}

function rewindFixture() {
  const sessions = [
    session("sess_plain", { title: "Plain", time: at(30) }),
    session("sess_rewind", {
      title: "Rewind",
      time: at(20),
      revert: {
        messageID: "msg_r1",
        kind: "conversation_rewind",
        scope: "conversation",
        targetMessageID: "msg_r2",
        keptMessageIDs: ["msg_r1"],
        branchCutAfterMessageID: "msg_r3",
        branchGeneration: 2,
      },
    }),
    session("sess_rewind_empty", {
      title: "Rewind empty",
      time: at(10),
      revert: {
        messageID: "msg_e1",
        kind: "conversation_rewind",
        scope: "conversation",
        targetMessageID: "msg_e1",
        keptMessageIDs: ["msg_e1"],
        branchCutAfterMessageID: "msg_e1",
        branchGeneration: 1,
      },
    }),
  ];
  const messagesById = {
    sess_plain: [message("msg_p1", "user", "plain prompt")],
    sess_rewind: [
      message("msg_r1", "user", "kept prompt"),
      message("msg_r2", "user", "rewound prompt"),
      message("msg_hidden", "user", "rewound hidden", { visibility: "model-only" }),
      message("msg_r3", "assistant", "rewound answer"),
    ],
    sess_rewind_empty: [
      message("msg_e1", "user", "kept prompt"),
      message("msg_e2", "assistant", "kept answer"),
    ],
  };
  return { sessions, tree: buildSessionTree(sessions), messagesById };
}

/** messageID 是检索用的附加字段，这两处只验证文件定位三要素。 */
function withoutMessageID(file) {
  const { messageID: _messageID, ...rest } = file;
  return rest;
}

async function resolveOk(tree, path, selfSessionId, messagesById = {}) {
  const result = await resolveVirtualPath(path, {
    tree,
    selfSessionId,
    loadMessages: loaderFor(messagesById),
  });
  assert.equal(result.ok, true, `${path}: ${result.ok ? "" : result.error}`);
  return result;
}

async function resolveFail(tree, path, status, selfSessionId, messagesById = {}) {
  const result = await resolveVirtualPath(path, {
    tree,
    selfSessionId,
    loadMessages: loaderFor(messagesById),
  });
  assert.equal(result.ok, false, `${path} should fail`);
  assert.equal(result.status, status, `${path}: ${result.error}`);
  return result;
}

test("T-H2 路径解析：/self 真实嵌套路径与非法段拒绝", async () => {
  const { tree, messagesById } = mainFixture();

  const root = await resolveOk(tree, "/");
  assert.equal(root.node.kind, "root");
  assert.equal(root.path, "/");
  const sessionsNode = await resolveOk(tree, "/sessions");
  assert.equal(sessionsNode.node.kind, "sessions");
  assert.equal(sessionsNode.path, "/sessions");
  const alpha = await resolveOk(tree, "/sessions/sess_alpha");
  assert.equal(alpha.node.kind, "session");
  assert.equal(alpha.path, "/sessions/sess_alpha");
  assert.equal(isHistoryFileNode(alpha.node), false);

  const selfNested = await resolveOk(tree, "/self", "sess_nested");
  assert.equal(selfNested.path, "/sessions/sess_alpha/children/sess_wf/children/sess_nested");
  assert.equal(selfNested.node.sessionNode.session.id, "sess_nested");
  const selfRel = await resolveOk(tree, "/self/messages", "sess_nested");
  assert.equal(selfRel.node.kind, "messages");
  assert.equal(selfRel.path, "/sessions/sess_alpha/children/sess_wf/children/sess_nested/messages");
  const selfMsg = await resolveOk(tree, "/self/messages/0001.user.md", "sess_nested", messagesById);
  assert.equal(selfMsg.node.kind, "file");
  assert.equal(
    selfMsg.path,
    "/sessions/sess_alpha/children/sess_wf/children/sess_nested/messages/0001.user.md",
  );
  assert.deepEqual(withoutMessageID(selfMsg.node.file), {
    sessionId: "sess_nested",
    branch: "active",
    file: "message",
    ordinal: 1,
  });
  assert.equal(selfMsg.node.messageRole, "user");
  assert.equal(isHistoryFileNode(selfMsg.node), true);

  assert.equal(
    (await resolveOk(tree, "/self", "sess_fork")).path,
    "/sessions/sess_alpha/forks/sess_fork",
  );
  assert.equal(
    (await resolveOk(tree, "/self", "sess_fork_child")).path,
    "/sessions/sess_alpha/forks/sess_fork/children/sess_fork_child",
  );
  assert.equal((await resolveOk(tree, "/self", "sess_orphan")).path, "/sessions/sess_orphan");
  assert.equal(
    (await resolveOk(tree, "/self", "sess_cycleB")).path,
    "/sessions/sess_cycleA/children/sess_cycleB",
  );
  await resolveFail(tree, "/self", "not_found", "sess_missing_self");
  await resolveFail(tree, "/self", "not_found", undefined);

  for (const bad of [
    "sessions/sess_alpha",
    "",
    "/sessions//sess_alpha",
    "/sessions/sess_alpha/",
    "/sessions/./sess_alpha",
    "/sessions/../sess_alpha",
    "/self/..",
    "/sessions/sess_alpha/../sess_beta",
    "/unknown",
    "/sessions/not_a_session",
    "/sessions/sess_bad!",
    "/sessions/sess_alpha/unknown",
    "/sessions/sess_alpha/meta.md/x",
    "/sessions/sess_alpha/children/not_a_session",
    "/sessions/sess_alpha/messages/foo.md",
    "/sessions/sess_alpha/messages/001.user.md",
    "/sessions/sess_alpha/messages/00001.user.md",
    "/sessions/sess_alpha/messages/0001.tool.md",
    "/sessions/sess_alpha/messages/0001.user.md/x",
    "/sessions/sess_alpha/branches/foo",
    "/sessions/sess_alpha/branches/gen-000",
    "/sessions/sess_alpha/branches/gen-00001",
  ]) {
    await resolveFail(tree, bad, "failed");
  }
  await resolveFail(tree, "/sessions/sess_nope", "not_found");
  await resolveFail(tree, "/sessions/sess_a-b._1", "not_found");
  await resolveFail(tree, "/sessions/sess_sub", "not_found");
  await resolveFail(tree, "/sessions/sess_alpha/children/sess_missing", "not_found");
  await resolveFail(tree, "/sessions/sess_alpha/forks/sess_sub", "not_found");
  await resolveFail(tree, "/sessions/sess_alpha/branches/gen-0001", "not_found");
  await resolveFail(tree, "/sessions/sess_alpha/branches/discarded", "not_found");
  // 消息文件路径需按可见消息校验序号与角色：不存在的序号或不匹配的 role 均归类 not_found。
  await resolveFail(
    tree,
    "/sessions/sess_alpha/messages/0099.user.md",
    "not_found",
    undefined,
    messagesById,
  );
  await resolveFail(
    tree,
    "/sessions/sess_alpha/messages/0001.assistant.md",
    "not_found",
    undefined,
    messagesById,
  );

  const gen0 = await resolveOk(tree, "/sessions/sess_alpha/branches/gen-0000");
  assert.equal(gen0.node.kind, "branch");
  assert.equal(gen0.node.branch, "active");
  const meta = await resolveOk(tree, "/sessions/sess_alpha/meta.md");
  assert.equal(meta.node.kind, "file");
  assert.deepEqual(meta.node.file, {
    sessionId: "sess_alpha",
    branch: "active",
    file: "sessionMeta",
  });
  const branchMeta = await resolveOk(tree, "/sessions/sess_alpha/branches/gen-0000/meta.md");
  assert.deepEqual(branchMeta.node.file, {
    sessionId: "sess_alpha",
    branch: "active",
    file: "branchMeta",
  });
});

test("T-H3 会话树：根会话、children/forks 归类、孤儿与环路", async () => {
  const { tree, sessions, messagesById } = mainFixture();
  assert.deepEqual(
    tree.map((node) => node.session.id),
    ["sess_alpha", "sess_beta", "sess_orphan", "sess_tieA", "sess_tieB", "sess_cycleA"],
  );

  const byId = new Map();
  const collect = (nodes) => {
    for (const node of nodes) {
      assert.equal(byId.has(node.session.id), false, `duplicate session node: ${node.session.id}`);
      byId.set(node.session.id, node);
      collect(node.children);
      collect(node.forks);
    }
  };
  collect(tree);
  assert.equal(byId.size, sessions.length);

  const alpha = byId.get("sess_alpha");
  assert.deepEqual(
    alpha.children.map((node) => node.session.id),
    ["sess_sub", "sess_side", "sess_wf"],
  );
  assert.deepEqual(
    alpha.forks.map((node) => node.session.id),
    ["sess_fork"],
  );
  assert.deepEqual(
    byId.get("sess_wf").children.map((node) => node.session.id),
    ["sess_nested"],
  );
  assert.deepEqual(
    byId.get("sess_fork").children.map((node) => node.session.id),
    ["sess_fork_child"],
  );
  assert.equal(byId.get("sess_orphan").missingParent, true);
  assert.equal(byId.get("sess_orphan").session.parentID, "sess_missing_parent");
  for (const id of [
    "sess_alpha",
    "sess_beta",
    "sess_tieA",
    "sess_tieB",
    "sess_cycleA",
    "sess_cycleB",
    "sess_cycleLeaf",
  ]) {
    assert.equal(byId.get(id).missingParent, false, id);
  }
  assert.deepEqual(
    byId.get("sess_cycleA").children.map((node) => node.session.id),
    ["sess_cycleLeaf", "sess_cycleB"],
  );

  const calls = [];
  const deps = { loadMessages: loaderFor(messagesById, calls) };

  const root = await resolveOk(tree, "/");
  assert.deepEqual(await listVirtualDir(root.node, deps), [
    { name: "sessions", kind: "directory", path: "/sessions" },
  ]);
  assert.deepEqual(calls, []);

  const sessionsNode = await resolveOk(tree, "/sessions");
  const sessionEntries = await listVirtualDir(sessionsNode.node, deps);
  assert.deepEqual(
    sessionEntries.map((entry) => entry.name),
    tree.map((node) => node.session.id),
  );
  assert.ok(sessionEntries.every((entry) => entry.kind === "directory"));
  assert.equal(sessionEntries[0].path, "/sessions/sess_alpha");
  assert.ok(sessionEntries[0].summary.includes("Alpha root"));
  assert.match(sessionEntries[0].summary, /updated \d{4}-\d{2}-\d{2}T/);
  const orphanEntry = sessionEntries.find((entry) => entry.name === "sess_orphan");
  assert.ok(orphanEntry.summary.includes("Orphan"));
  assert.ok(orphanEntry.summary.includes("missing parent"));
  assert.deepEqual(calls, []);

  const alphaNode = await resolveOk(tree, "/sessions/sess_alpha");
  const alphaEntries = await listVirtualDir(alphaNode.node, deps);
  assert.deepEqual(
    alphaEntries.map((entry) => [entry.name, entry.kind, entry.path]),
    [
      ["meta.md", "file", "/sessions/sess_alpha/meta.md"],
      ["messages", "directory", "/sessions/sess_alpha/messages"],
      ["branches", "directory", "/sessions/sess_alpha/branches"],
      ["children", "directory", "/sessions/sess_alpha/children"],
      ["forks", "directory", "/sessions/sess_alpha/forks"],
    ],
  );
  assert.deepEqual(alphaEntries[0].file, {
    sessionId: "sess_alpha",
    branch: "active",
    file: "sessionMeta",
  });

  const childEntries = await listVirtualDir(
    (await resolveOk(tree, "/sessions/sess_alpha/children")).node,
    deps,
  );
  assert.deepEqual(
    childEntries.map((entry) => entry.name),
    ["sess_sub", "sess_side", "sess_wf"],
  );
  assert.equal(childEntries[0].path, "/sessions/sess_alpha/children/sess_sub");
  const forkEntries = await listVirtualDir(
    (await resolveOk(tree, "/sessions/sess_alpha/forks")).node,
    deps,
  );
  assert.deepEqual(
    forkEntries.map((entry) => entry.name),
    ["sess_fork"],
  );
  assert.equal(forkEntries[0].path, "/sessions/sess_alpha/forks/sess_fork");

  const nested = await resolveOk(
    tree,
    "/sessions/sess_alpha/children/sess_wf/children/sess_nested",
  );
  assert.equal(nested.node.kind, "session");
  assert.equal(nested.node.sessionNode.session.id, "sess_nested");
  const forkChild = await resolveOk(
    tree,
    "/sessions/sess_alpha/forks/sess_fork/children/sess_fork_child",
  );
  assert.equal(forkChild.node.sessionNode.session.id, "sess_fork_child");
  assert.deepEqual(
    await listVirtualDir((await resolveOk(tree, "/sessions/sess_beta/children")).node, deps),
    [],
  );
  assert.deepEqual(calls, []);
});

test("T-H3/T-H5 消息文件：命名、model-only 跳过、summary 与目录顺序", async () => {
  const { tree, messagesById } = mainFixture();
  const calls = [];
  const deps = { loadMessages: loaderFor(messagesById, calls) };
  const messagesNode = await resolveOk(tree, "/sessions/sess_alpha/messages");
  const entries = await listVirtualDir(messagesNode.node, deps);

  assert.deepEqual(
    entries.map((entry) => entry.name),
    ["0001.user.md", "0002.assistant.md", "0003.assistant.md"],
  );
  assert.deepEqual(
    entries.map((entry) => entry.path),
    [
      "/sessions/sess_alpha/messages/0001.user.md",
      "/sessions/sess_alpha/messages/0002.assistant.md",
      "/sessions/sess_alpha/messages/0003.assistant.md",
    ],
  );
  assert.deepEqual(
    entries.map((entry) => entry.file),
    [
      {
        sessionId: "sess_alpha",
        branch: "active",
        file: "message",
        ordinal: 1,
        messageID: "msg_a1",
      },
      {
        sessionId: "sess_alpha",
        branch: "active",
        file: "message",
        ordinal: 2,
        messageID: "msg_a2",
      },
      {
        sessionId: "sess_alpha",
        branch: "active",
        file: "message",
        ordinal: 3,
        messageID: "msg_a4",
      },
    ],
  );
  const expectedSummaries = [
    ["user", "msg_a1"],
    ["assistant", "msg_a2"],
    ["assistant", "msg_a4"],
  ];
  entries.forEach((entry, index) => {
    assert.equal(entry.kind, "file");
    assert.ok(entry.summary.includes(expectedSummaries[index][0]), entry.summary);
    assert.ok(entry.summary.includes(expectedSummaries[index][1]), entry.summary);
  });
  assert.ok(entries.every((entry) => !entry.summary.includes("msg_a3")));
  assert.deepEqual(calls, ["sess_alpha"]);

  const branchMessagesNode = await resolveOk(
    tree,
    "/sessions/sess_alpha/branches/gen-0000/messages",
  );
  const branchEntries = await listVirtualDir(branchMessagesNode.node, deps);
  assert.deepEqual(
    branchEntries.map((entry) => entry.name),
    entries.map((entry) => entry.name),
  );
  assert.deepEqual(
    branchEntries.map((entry) => entry.file),
    entries.map((entry) => entry.file),
  );
  assert.deepEqual(
    branchEntries.map((entry) => entry.path),
    [
      "/sessions/sess_alpha/branches/gen-0000/messages/0001.user.md",
      "/sessions/sess_alpha/branches/gen-0000/messages/0002.assistant.md",
      "/sessions/sess_alpha/branches/gen-0000/messages/0003.assistant.md",
    ],
  );

  const branchDirEntries = await listVirtualDir(
    (await resolveOk(tree, "/sessions/sess_alpha/branches")).node,
    deps,
  );
  assert.deepEqual(
    branchDirEntries.map((entry) => entry.name),
    ["gen-0000"],
  );
  assert.equal(branchDirEntries[0].kind, "directory");
  assert.equal(branchDirEntries[0].path, "/sessions/sess_alpha/branches/gen-0000");

  const genEntries = await listVirtualDir(
    (await resolveOk(tree, "/sessions/sess_alpha/branches/gen-0000")).node,
    deps,
  );
  assert.deepEqual(
    genEntries.map((entry) => [entry.name, entry.kind, entry.path]),
    [
      ["meta.md", "file", "/sessions/sess_alpha/branches/gen-0000/meta.md"],
      ["messages", "directory", "/sessions/sess_alpha/branches/gen-0000/messages"],
    ],
  );
  assert.deepEqual(genEntries[0].file, {
    sessionId: "sess_alpha",
    branch: "active",
    file: "branchMeta",
  });

  const msgFile = await resolveOk(
    tree,
    "/sessions/sess_alpha/messages/0003.assistant.md",
    undefined,
    messagesById,
  );
  assert.equal(msgFile.node.kind, "file");
  assert.equal(msgFile.node.messageRole, "assistant");
  assert.deepEqual(withoutMessageID(msgFile.node.file), {
    sessionId: "sess_alpha",
    branch: "active",
    file: "message",
    ordinal: 3,
  });

  const asyncEntries = await listVirtualDir(messagesNode.node, {
    loadMessages: asyncLoaderFor(messagesById),
  });
  assert.deepEqual(
    asyncEntries.map((entry) => entry.name),
    entries.map((entry) => entry.name),
  );
});

test("T-H4 分支目录：gen-<branchGeneration>、discarded 残留条件与消息编号", async () => {
  const { tree, messagesById } = rewindFixture();
  const deps = { loadMessages: asyncLoaderFor(messagesById) };

  const branchEntries = await listVirtualDir(
    (await resolveOk(tree, "/sessions/sess_rewind/branches")).node,
    deps,
  );
  assert.deepEqual(
    branchEntries.map((entry) => entry.name),
    ["gen-0002", "discarded"],
  );
  assert.deepEqual(
    branchEntries.map((entry) => entry.path),
    ["/sessions/sess_rewind/branches/gen-0002", "/sessions/sess_rewind/branches/discarded"],
  );
  await resolveFail(tree, "/sessions/sess_rewind/branches/gen-0000", "not_found");
  await resolveFail(tree, "/sessions/sess_rewind/branches/gen-0001", "not_found");
  await resolveFail(tree, "/sessions/sess_rewind/branches/gen-0003", "not_found");

  const activeEntries = await listVirtualDir(
    (await resolveOk(tree, "/sessions/sess_rewind/messages")).node,
    deps,
  );
  const genActiveEntries = await listVirtualDir(
    (await resolveOk(tree, "/sessions/sess_rewind/branches/gen-0002/messages")).node,
    deps,
  );
  assert.deepEqual(
    activeEntries.map((entry) => entry.name),
    ["0001.user.md"],
  );
  assert.deepEqual(
    activeEntries.map((entry) => withoutMessageID(entry.file)),
    [{ sessionId: "sess_rewind", branch: "active", file: "message", ordinal: 1 }],
  );
  assert.ok(activeEntries[0].summary.includes("msg_r1"));
  assert.deepEqual(
    genActiveEntries.map((entry) => entry.file),
    activeEntries.map((entry) => entry.file),
  );
  assert.equal(
    genActiveEntries[0].path,
    "/sessions/sess_rewind/branches/gen-0002/messages/0001.user.md",
  );

  const discarded = await resolveOk(
    tree,
    "/sessions/sess_rewind/branches/discarded",
    undefined,
    messagesById,
  );
  assert.equal(discarded.node.kind, "branch");
  assert.equal(discarded.node.branch, "discarded");
  const discardedEntries = await listVirtualDir(discarded.node, deps);
  assert.deepEqual(
    discardedEntries.map((entry) => [entry.name, entry.kind]),
    [
      ["meta.md", "file"],
      ["messages", "directory"],
    ],
  );
  assert.deepEqual(discardedEntries[0].file, {
    sessionId: "sess_rewind",
    branch: "discarded",
    file: "branchMeta",
  });
  const discardedMessages = await listVirtualDir(
    (
      await resolveOk(
        tree,
        "/sessions/sess_rewind/branches/discarded/messages",
        undefined,
        messagesById,
      )
    ).node,
    deps,
  );
  assert.deepEqual(
    discardedMessages.map((entry) => entry.name),
    ["0001.user.md", "0002.assistant.md"],
  );
  assert.deepEqual(
    discardedMessages.map((entry) => withoutMessageID(entry.file)),
    [
      { sessionId: "sess_rewind", branch: "discarded", file: "message", ordinal: 1 },
      { sessionId: "sess_rewind", branch: "discarded", file: "message", ordinal: 2 },
    ],
  );
  assert.ok(discardedMessages[0].summary.includes("msg_r2"));
  assert.ok(discardedMessages[1].summary.includes("msg_r3"));
  assert.ok(discardedMessages.every((entry) => !entry.summary.includes("msg_hidden")));

  const emptyBranchEntries = await listVirtualDir(
    (await resolveOk(tree, "/sessions/sess_rewind_empty/branches")).node,
    deps,
  );
  assert.deepEqual(
    emptyBranchEntries.map((entry) => entry.name),
    ["gen-0001"],
  );
  // revert 存在但没有残留消息时，discarded 不应作为可访问路径出现（与 /branches 列表一致）。
  await resolveFail(
    tree,
    "/sessions/sess_rewind_empty/branches/discarded",
    "not_found",
    undefined,
    messagesById,
  );
  await resolveFail(
    tree,
    "/sessions/sess_rewind_empty/branches/discarded/meta.md",
    "not_found",
    undefined,
    messagesById,
  );
  await resolveFail(
    tree,
    "/sessions/sess_rewind_empty/branches/discarded/messages",
    "not_found",
    undefined,
    messagesById,
  );
  await resolveFail(
    tree,
    "/sessions/sess_rewind_empty/branches/discarded/messages/0001.user.md",
    "not_found",
    undefined,
    messagesById,
  );
  const emptyWalk = await walkVirtualFiles(
    (await resolveOk(tree, "/sessions/sess_rewind_empty")).node,
    deps,
  );
  assert.ok(emptyWalk.every((entry) => !entry.path.includes("/discarded/")));

  const plainBranches = await listVirtualDir(
    (await resolveOk(tree, "/sessions/sess_plain/branches")).node,
    deps,
  );
  assert.deepEqual(
    plainBranches.map((entry) => entry.name),
    ["gen-0000"],
  );
  await resolveFail(tree, "/sessions/sess_plain/branches/discarded", "not_found");
});

test("T-H3 walkVirtualFiles 递归收集并排序，加载器按会话缓存", async () => {
  const { tree, messagesById } = mainFixture();
  const calls = [];
  const deps = { loadMessages: loaderFor(messagesById, calls) };
  const files = await walkVirtualFiles((await resolveOk(tree, "/sessions/sess_alpha")).node, deps);

  assert.equal(files.length, 13);
  assert.ok(files.every((entry) => entry.kind === "file" && entry.file));
  assert.equal(new Set(files.map((entry) => entry.path)).size, files.length);
  for (let index = 1; index < files.length; index += 1) {
    assert.ok(
      compareHistoryPaths(files[index - 1].path, files[index].path) < 0,
      `${files[index - 1].path} < ${files[index].path}`,
    );
  }
  const paths = new Set(files.map((entry) => entry.path));
  for (const expected of [
    "/sessions/sess_alpha/meta.md",
    "/sessions/sess_alpha/messages/0001.user.md",
    "/sessions/sess_alpha/children/sess_sub/meta.md",
    "/sessions/sess_alpha/children/sess_side/meta.md",
    "/sessions/sess_alpha/children/sess_wf/meta.md",
    "/sessions/sess_alpha/children/sess_wf/children/sess_nested/messages/0001.user.md",
    "/sessions/sess_alpha/forks/sess_fork/meta.md",
    "/sessions/sess_alpha/forks/sess_fork/children/sess_fork_child/meta.md",
  ]) {
    assert.ok(paths.has(expected), expected);
  }
  // 从 branches/ 之外遍历时跳过活跃分支目录（含其 meta.md），同一批消息不再从两个路径出现。
  assert.ok(!files.some((entry) => entry.path.includes("/branches/")));
  assert.ok(
    !files.some((entry) => entry.path.includes("0004") || entry.summary?.includes("msg_a3")),
  );

  const countBySession = new Map();
  for (const id of calls) countBySession.set(id, (countBySession.get(id) ?? 0) + 1);
  assert.deepEqual([...countBySession.entries()].sort(), [
    ["sess_alpha", 1],
    ["sess_fork", 1],
    ["sess_fork_child", 1],
    ["sess_nested", 1],
    ["sess_side", 1],
    ["sess_sub", 1],
    ["sess_wf", 1],
  ]);

  const rootFiles = await walkVirtualFiles((await resolveOk(tree, "/")).node, {
    loadMessages: loaderFor(messagesById),
  });
  assert.ok(rootFiles.some((entry) => entry.path === "/sessions/sess_orphan/meta.md"));
  assert.ok(rootFiles.some((entry) => entry.path === "/sessions/sess_beta/messages/0001.user.md"));
  assert.ok(
    rootFiles.some((entry) => entry.path === "/sessions/sess_cycleA/children/sess_cycleB/meta.md"),
  );
  assert.ok(rootFiles.every((entry) => entry.path.startsWith("/sessions/")));
});

test("glob 匹配：* 单段、** 零或多段、? 单字符、其余字面量、不区分大小写", () => {
  assert.equal(matchHistoryGlob("/sessions/sess_alpha/meta.md", "/sessions/*/meta.md"), true);
  assert.equal(
    matchHistoryGlob("/sessions/sess_alpha/children/sess_wf/meta.md", "/sessions/*/meta.md"),
    false,
  );
  assert.equal(
    matchHistoryGlob("/sessions/sess_alpha/children/sess_wf/meta.md", "/sessions/**/meta.md"),
    true,
  );
  assert.equal(matchHistoryGlob("/sessions/meta.md", "/sessions/**/meta.md"), true);
  assert.equal(matchHistoryGlob("/meta.md", "/**/meta.md"), true);
  assert.equal(matchHistoryGlob("/sessions/sess_alpha", "/sessions/sess_alpha/**"), true);
  assert.equal(
    matchHistoryGlob("/sessions/sess_alpha/children/sess_wf", "/sessions/sess_alpha/**"),
    true,
  );
  assert.equal(
    matchHistoryGlob(
      "/sessions/sess_alpha/messages/0001.user.md",
      "/sessions/sess_alpha/messages/*.user.md",
    ),
    true,
  );
  assert.equal(
    matchHistoryGlob(
      "/sessions/sess_alpha/messages/0001.user.md",
      "/sessions/sess_alpha/messages/*.assistant.md",
    ),
    false,
  );
  assert.equal(
    matchHistoryGlob(
      "/sessions/sess_alpha/messages/0001.user.md",
      "/sessions/sess_alpha/messages/000?.user.md",
    ),
    true,
  );
  assert.equal(
    matchHistoryGlob(
      "/sessions/sess_alpha/messages/00001.user.md",
      "/sessions/sess_alpha/messages/000?.user.md",
    ),
    false,
  );
  assert.equal(
    matchHistoryGlob(
      "/sessions/sess_alpha/messages/000.user.md",
      "/sessions/sess_alpha/messages/000?.user.md",
    ),
    false,
  );
  assert.equal(matchHistoryGlob("/a/(b).md", "/a/(b).md"), true);
  assert.equal(matchHistoryGlob("/a/b.md", "/a/(b).md"), false);
  assert.equal(matchHistoryGlob("/a/x.md", "/a/.*"), false);
  assert.equal(matchHistoryGlob("/a/.md", "/a/.*"), true);
  assert.equal(matchHistoryGlob("/a/[x].md", "/a/[x].md"), true);
  assert.equal(matchHistoryGlob("/a/x.md", "/a/[x].md"), false);
  assert.equal(matchHistoryGlob("/a/a+c.md", "/a/a+c.md"), true);
  assert.equal(matchHistoryGlob("/a/abc.md", "/a/a+c.md"), false);
  assert.equal(
    matchHistoryGlob("/sessions/SESS_ALPHA/META.MD", "/sessions/sess_alpha/meta.md"),
    true,
  );
  assert.equal(
    matchHistoryGlob("/sessions/sess_alpha/meta.md", "/SESSIONS/SESS_ALPHA/META.MD"),
    true,
  );

  const compiled = compileHistoryGlob("/sessions/**/messages/000?.user.md");
  assert.equal(
    compiled.test("/sessions/sess_alpha/children/sess_nested/messages/0002.user.md"),
    true,
  );
  assert.equal(compiled.test("/sessions/sess_alpha/messages/0002.user.md"), true);
  assert.equal(compiled.test("/sessions/sess_alpha/messages/0002.assistant.md"), false);
  assert.equal(matchHistoryGlobSegments(["sessions", "a", "b"], ["sessions", "**", "b"]), true);
  assert.equal(matchHistoryGlobSegments(["sessions", "a"], ["sessions", "**"]), true);
  assert.equal(matchHistoryGlobSegments(["sessions", "a", "b"], ["sessions", "*"]), false);
  assert.equal(compileHistoryGlob("/x/**/**").test("/x"), true);

  assert.equal(compareHistoryPaths("a", "b"), -1);
  assert.equal(compareHistoryPaths("a", "a"), 0);
  assert.equal(compareHistoryPaths("b", "a"), 1);
  assert.equal(compareHistoryPaths("\u{10000}", "\uFFFF"), 1);
});
