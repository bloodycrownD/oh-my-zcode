#!/usr/bin/env node
/**
 * Rewind 契约回归（上游 `.reference/ZCode/.../contracts/tests/rewind.test.ts` 的
 * node:test 移植，保留压缩边界覆盖语义）。
 *
 * 上游把 compact boundary 作为 active provider history 的派生边界：
 *   - target 在 compact boundary 之后：active chain；
 *   - target 被 compact 覆盖 + 有 checkpoint：workspace scope 可 file-only 回滚；
 *   - target 被 compact 覆盖 + conversation scope：先 branch cut 再重建 compact scope。
 *
 * 上游用 vitest，本仓没有安装 vitest；按本仓既有脚本约定改写为 node:test，
 * 直接 import 编译产物 `dist/`——先跑 `node ../../node_modules/typescript/bin/tsc -p .`。
 *
 * 全绿退出 0，否则退出 1。
 */

import assert from "node:assert/strict";
import { test } from "node:test";

const { CompactTrigger } = await import("../dist/compact/index.js");
const {
  RewindScope,
  RewindStrategy,
  RewindTargetStatus,
  checkpointCreatedPayloadSchema,
  evaluateRewindTarget,
  parseCheckpointCreatedPayload,
  parseRewindTriggeredPayload,
  parseWorkspaceCheckpointArtifact,
  rewindTriggeredPayloadSchema,
  selectActiveConversationBranch,
  workspaceCheckpointArtifactSchema,
} = await import("../dist/rewind/index.js");

process.on("exit", (code) => {
  const passed = code === 0;
  console.log("");
  console.log(
    passed
      ? "TEST PASS — rewind contracts (compact-aware rewind + branch selection)"
      : `TEST FAIL — rewind contracts (exit code ${code})`,
  );
});

const boundaryPayload = {
  boundaryId: "compact_1",
  trigger: CompactTrigger.Manual,
  summarySource: "model",
  preCompactTokenCount: 120000,
  truePostCompactTokenCount: 20000,
  summarizedMessageCount: 8,
  summaryMessageIds: ["msg_summary"],
  traceId: "trace_1",
};

function item(id, extra) {
  return { id, ...extra };
}

function boundary() {
  return item("boundary", { compactBoundary: boundaryPayload });
}

test("validates checkpoint and rewind payloads at runtime", () => {
  assert.equal(
    parseCheckpointCreatedPayload({
      checkpointId: "checkpoint_1",
      messageId: "msg_1",
      targetMessageId: "msg_1",
      toolMessageId: "msg_assistant_1",
      scope: RewindScope.Workspace,
      snapshotRef: "artifact://snapshot_1",
    }).targetMessageId,
    "msg_1",
  );

  const rewind = parseRewindTriggeredPayload({
    rewindId: "rewind_1",
    scope: RewindScope.Workspace,
    strategy: RewindStrategy.FileOnly,
    branchCutAfterMessageId: "msg_cut",
    branchGeneration: 2,
    targetMessageId: "msg_1",
    targetCheckpointId: "checkpoint_1",
  });
  assert.equal(rewind.rewindId, "rewind_1");
  assert.equal(rewind.branchGeneration, 2);
  assert.equal(rewind.strategy, "file_only");

  assert.throws(() =>
    checkpointCreatedPayloadSchema.parse({
      checkpointId: "checkpoint_1",
      messageId: "msg_1",
      scope: "everything",
      snapshotRef: "artifact://snapshot_1",
    }),
  );

  assert.throws(() =>
    rewindTriggeredPayloadSchema.parse({
      rewindId: "rewind_1",
      scope: RewindScope.Workspace,
      strategy: "time_travel",
    }),
  );
});

test("validates workspace checkpoint artifact payloads", () => {
  const artifact = parseWorkspaceCheckpointArtifact({
    version: 1,
    kind: "workspace_file_before_change",
    createdAt: "2026-05-04T00:00:00.000Z",
    toolCallId: "tool_1",
    toolName: "Write",
    files: [
      {
        path: "/work/demo.ts",
        existedBefore: true,
        beforeContent: "old",
        structuredPatch: [
          {
            oldStart: 1,
            oldLines: 1,
            newStart: 1,
            newLines: 1,
            lines: ["-old", "+new"],
          },
        ],
      },
    ],
  });
  assert.equal(artifact.kind, "workspace_file_before_change");
  assert.equal(artifact.files[0].beforeContent, "old");
  assert.equal(artifact.files[0].existedBefore, true);

  assert.throws(() =>
    workspaceCheckpointArtifactSchema.parse({
      version: 1,
      kind: "workspace_file_before_change",
      createdAt: "2026-05-04T00:00:00.000Z",
      toolCallId: "tool_1",
      toolName: "Write",
      files: [],
    }),
  );
});

test("allows conversation rewind when the target is in the active chain", () => {
  const result = evaluateRewindTarget({
    items: [item("old"), boundary(), item("msg_summary"), item("msg_after")],
    scope: RewindScope.Conversation,
    targetMessageId: "msg_after",
  });
  assert.equal(result.compactBoundaryId, "compact_1");
  assert.equal(result.reason, "target_in_active_chain");
  assert.equal(result.strategy, RewindStrategy.ActiveChain);
  assert.equal(result.targetStatus, RewindTargetStatus.ActiveChain);
  assert.deepEqual(result.allowedScopes, [RewindScope.Conversation]);
});

test("requires a checkpoint for workspace rewind even inside the active chain", () => {
  const result = evaluateRewindTarget({
    checkpointAvailable: false,
    items: [boundary(), item("msg_after")],
    scope: RewindScope.Workspace,
    targetMessageId: "msg_after",
  });
  assert.equal(result.reason, "checkpoint_required_for_workspace_rewind");
  assert.equal(result.strategy, RewindStrategy.Unavailable);
  assert.equal(result.targetStatus, RewindTargetStatus.ActiveChain);
});

test("allows file-only rewind for compact-covered targets with checkpoints", () => {
  const result = evaluateRewindTarget({
    checkpointAvailable: true,
    items: [item("msg_before"), boundary(), item("msg_summary")],
    scope: RewindScope.Workspace,
    targetMessageId: "msg_before",
  });
  assert.equal(result.compactBoundaryId, "compact_1");
  assert.equal(result.reason, "target_covered_by_compact_file_only_available");
  assert.equal(result.strategy, RewindStrategy.FileOnly);
  assert.equal(result.targetStatus, RewindTargetStatus.CoveredByCompact);
  assert.deepEqual(result.allowedScopes, [RewindScope.Workspace]);
});

test("rebuilds the active branch for compact-covered conversation rewind", () => {
  const result = evaluateRewindTarget({
    checkpointAvailable: true,
    items: [item("msg_before"), boundary(), item("msg_summary")],
    scope: RewindScope.Conversation,
    targetMessageId: "msg_before",
  });
  assert.equal(result.compactBoundaryId, "compact_1");
  assert.equal(result.reason, "target_covered_by_compact_active_branch_rebuild");
  assert.equal(result.strategy, RewindStrategy.ActiveChain);
  assert.equal(result.targetStatus, RewindTargetStatus.CoveredByCompact);
  assert.deepEqual(result.allowedScopes, [
    RewindScope.Conversation,
    RewindScope.Workspace,
    RewindScope.Both,
  ]);
});

test("selects only the latest append-only branch across consecutive branch cuts", () => {
  const messages = [
    "old-user",
    "old-assistant",
    "edited-user",
    "edited-assistant",
    "final-user",
  ].map((id) => ({ info: { id } }));
  assert.deepEqual(
    selectActiveConversationBranch(messages, {
      branchCutAfterMessageId: "edited-assistant",
      rewindKeptMessageIds: [],
      rewindTargetMessageId: "edited-user",
    }).map((message) => message.info.id),
    ["final-user"],
  );
});

test("marks missing targets unavailable", () => {
  const result = evaluateRewindTarget({
    items: [boundary(), item("msg_summary")],
    scope: RewindScope.Conversation,
    targetMessageId: "missing",
  });
  assert.equal(result.reason, "target_not_found");
  assert.equal(result.strategy, RewindStrategy.Unavailable);
  assert.equal(result.targetStatus, RewindTargetStatus.Missing);
});
