#!/usr/bin/env node
/**
 * 上游压缩契约（`.reference/ZCode/apps/zcode-cli/packages/contracts/tests/compact.test.ts`
 * 与 `event-reducer.test.ts` 压缩投影两例）的 node:test 移植。
 *
 * 上游用 vitest，本仓没有安装 vitest；按本仓既有脚本约定改写为 node:test +
 * node:assert，直接 import 编译产物 `dist/`——先跑
 * `node ../../node_modules/typescript/bin/tsc -p .`（本包 build）。
 *
 * 全绿退出 0，否则退出 1。
 */

import assert from "node:assert/strict";
import { test } from "node:test";

const {
  CompactPhase,
  CompactReason,
  CompactTrigger,
  CompactTimelineStatus,
  MicrocompactStrategy,
  MicrocompactTrigger,
  annotateBoundaryWithPreservedSegment,
  buildPostCompactItems,
  compactBoundaryPayloadSchema,
  compactTimelinePayloadSchema,
  getItemsAfterLastCompactBoundary,
  isCompactBoundaryItem,
  microcompactBoundaryPayloadSchema,
  parseCompactBoundaryPayload,
  parseMicrocompactBoundaryPayload,
} = await import("../dist/compact/index.js");
const { EventReducer } = await import("../dist/events/event-reducer.js");
const { SessionEventType, createSessionEvent } = await import("../dist/events/session.events.js");
const { RewindScope, RewindStrategy } = await import("../dist/rewind/index.js");

process.on("exit", (code) => {
  const passed = code === 0;
  console.log("");
  console.log(
    passed
      ? "TEST PASS — compact contracts + event projection"
      : `TEST FAIL — compact contracts + event projection (exit code ${code})`,
  );
});

const boundaryPayload = {
  boundaryId: "compact_1",
  trigger: CompactTrigger.Manual,
  phase: CompactPhase.StandaloneTurn,
  compactReason: CompactReason.UserRequested,
  summarySource: "model",
  preCompactTokenCount: 120000,
  postCompactTokenCount: 18000,
  truePostCompactTokenCount: 22000,
  summarizedMessageCount: 8,
  keptMessageCount: 2,
  summaryMessageIds: ["msg_summary"],
  traceId: "trace_1",
};

function item(id, extra) {
  return { id, ...extra };
}

test("validates compact boundary payloads at runtime", () => {
  assert.deepEqual(
    {
      boundaryId: parseCompactBoundaryPayload(boundaryPayload).boundaryId,
      compactReason: parseCompactBoundaryPayload(boundaryPayload).compactReason,
      phase: parseCompactBoundaryPayload(boundaryPayload).phase,
      trigger: parseCompactBoundaryPayload(boundaryPayload).trigger,
      summaryMessageIds: parseCompactBoundaryPayload(boundaryPayload).summaryMessageIds,
    },
    {
      boundaryId: "compact_1",
      compactReason: "user_requested",
      phase: "standalone_turn",
      trigger: "manual",
      summaryMessageIds: ["msg_summary"],
    },
  );

  assert.throws(() =>
    compactBoundaryPayloadSchema.parse({
      ...boundaryPayload,
      trigger: "unsupported",
    }),
  );
});

test("validates compact timeline payloads at runtime", () => {
  const payload = compactTimelinePayloadSchema.parse({
    operationId: "cmp_1",
    messageId: "msg_compact",
    status: CompactTimelineStatus.Started,
    trigger: CompactTrigger.Auto,
    phase: CompactPhase.PreRequest,
    compactReason: CompactReason.ContextLimit,
    text: "正在自动压缩上下文",
  });

  assert.equal(payload.compactReason, "context_limit");
  assert.equal(payload.display, "separator");
  assert.equal(payload.operationId, "cmp_1");
  assert.equal(payload.phase, "pre_request");
  assert.equal(payload.status, "started");
  assert.equal("text" in payload, false);

  const skipped = compactTimelinePayloadSchema.parse({
    operationId: "cmp_skipped",
    messageId: "msg_compact_skipped",
    status: CompactTimelineStatus.Skipped,
    trigger: CompactTrigger.Manual,
  });
  assert.equal(skipped.display, "separator");
  assert.equal(skipped.operationId, "cmp_skipped");
  assert.equal(skipped.status, "skipped");
  assert.equal(skipped.trigger, "manual");
});

test("validates microcompact boundary payloads at runtime", () => {
  const payload = {
    clearedMessageCount: 2,
    clearedToolCallIds: ["tool_old_1", "tool_old_2"],
    keptToolCallIds: ["tool_latest"],
    postMicrocompactTokenCount: 4000,
    preMicrocompactTokenCount: 8000,
    strategy: MicrocompactStrategy.LocalToolResultClear,
    tokensSaved: 4000,
    traceId: "trace_1",
    trigger: MicrocompactTrigger.TokenPressure,
    turnId: "turn_1",
  };

  const parsed = parseMicrocompactBoundaryPayload(payload);
  assert.equal(parsed.clearedMessageCount, 2);
  assert.equal(parsed.strategy, "local_tool_result_clear");
  assert.equal(parsed.tokensSaved, 4000);
  assert.equal(parsed.trigger, "token_pressure");
  assert.throws(() =>
    microcompactBoundaryPayloadSchema.parse({
      ...payload,
      strategy: "provider_cache_edit",
    }),
  );
});

test("accepts legacy compact payloads without phase metadata", () => {
  const { compactReason: _compactReason, phase: _phase, ...legacyPayload } = boundaryPayload;
  const parsed = compactBoundaryPayloadSchema.parse(legacyPayload);
  assert.equal(parsed.boundaryId, "compact_1");
  assert.equal(parsed.trigger, "manual");
});

test("builds post-compact context in the fixed restore order", () => {
  const boundary = item("boundary", { compactBoundary: boundaryPayload });
  const summary = item("summary", { isCompactSummary: true });
  const kept = item("kept");
  const attachment = item("attachment");
  const hook = item("hook");

  assert.deepEqual(
    buildPostCompactItems({
      boundaryMarker: boundary,
      summaryMessages: [summary],
      messagesToKeep: [kept],
      attachments: [attachment],
      hookResults: [hook],
    }).map((message) => message.id),
    ["boundary", "summary", "kept", "attachment", "hook"],
  );
});

test("returns items from the last compact boundary, inclusive", () => {
  const firstBoundary = item("boundary-1", { compactBoundary: boundaryPayload });
  const secondBoundary = item("boundary-2", {
    compactBoundary: { ...boundaryPayload, boundaryId: "compact_2" },
  });
  const items = [item("old"), firstBoundary, item("summary-1"), secondBoundary, item("summary-2")];
  assert.deepEqual(
    getItemsAfterLastCompactBoundary(items).map((message) => message.id),
    ["boundary-2", "summary-2"],
  );
});

test("leaves the full chain intact when no compact boundary exists", () => {
  const items = [item("one"), item("two")];
  assert.deepEqual(getItemsAfterLastCompactBoundary(items), items);
});

test("annotates preserved segment metadata without mutating the original boundary", () => {
  const boundary = item("boundary", { compactBoundary: boundaryPayload });
  const annotated = annotateBoundaryWithPreservedSegment(boundary, {
    headMessageId: "msg_keep_head",
    anchorMessageId: "msg_summary",
    tailMessageId: "msg_keep_tail",
  });

  assert.deepEqual(annotated.compactBoundary?.preservedSegment, {
    headMessageId: "msg_keep_head",
    anchorMessageId: "msg_summary",
    tailMessageId: "msg_keep_tail",
  });
  assert.equal(boundary.compactBoundary?.preservedSegment, undefined);
});

test("recognizes only schema-valid compact boundary items", () => {
  assert.equal(isCompactBoundaryItem(item("boundary", { compactBoundary: boundaryPayload })), true);
  assert.equal(isCompactBoundaryItem(item("broken", { compactBoundary: {} })), false);
});

// ── EventReducer: compact boundary + checkpoint/rewind projection ──────────
test("tracks compact boundary projection (contextUsed + lastCompact)", () => {
  const sessionId = "sess_123";
  const reducer = new EventReducer();
  const events = [
    createSessionEvent(SessionEventType.SessionCreated, sessionId, {
      mode: "build",
      contextWindow: 200000,
    }),
    createSessionEvent(SessionEventType.CompactBoundary, sessionId, {
      boundaryId: "compact_1",
      trigger: CompactTrigger.Auto,
      summarySource: "model",
      preCompactTokenCount: 180000,
      truePostCompactTokenCount: 24000,
      autoCompactThreshold: 167000,
      willRetriggerNextTurn: false,
      summarizedMessageCount: 24,
      keptMessageCount: 3,
      lastSummarizedMessageId: "msg_old_tail",
      summaryMessageIds: ["msg_summary"],
      traceId: "trace_1",
    }),
  ];

  const projection = reducer.reduce(events);
  assert.equal(projection.contextUsed, 24000);
  assert.equal(projection.lastCompact?.boundaryId, "compact_1");
  assert.equal(projection.lastCompact?.trigger, "auto");
  assert.equal(projection.lastCompact?.preCompactTokenCount, 180000);
  assert.equal(projection.lastCompact?.truePostCompactTokenCount, 24000);
  assert.equal(projection.lastCompact?.summarizedMessageCount, 24);
  assert.equal(projection.lastCompact?.keptMessageCount, 3);
  assert.equal(projection.lastCompact?.willRetriggerNextTurn, false);
});

test("tracks checkpoint and rewind projection with compact linkage", () => {
  const sessionId = "sess_123";
  const reducer = new EventReducer();
  const events = [
    createSessionEvent(SessionEventType.SessionCreated, sessionId, {
      mode: "build",
      contextWindow: 200000,
    }),
    createSessionEvent(SessionEventType.CheckpointCreated, sessionId, {
      checkpointId: "checkpoint_1",
      messageId: "msg_1",
      scope: RewindScope.Workspace,
      snapshotRef: "artifact://snapshot_1",
      compactBoundaryId: "compact_1",
      coveredByCompact: true,
      fileCount: 2,
    }),
    createSessionEvent(SessionEventType.RewindTriggered, sessionId, {
      rewindId: "rewind_1",
      scope: RewindScope.Workspace,
      strategy: RewindStrategy.FileOnly,
      targetMessageId: "msg_1",
      targetCheckpointId: "checkpoint_1",
      compactBoundaryId: "compact_1",
      restoredSnapshotRef: "artifact://snapshot_1",
      reason: "target_covered_by_compact_file_only_available",
    }),
  ];

  const projection = reducer.reduce(events);
  assert.equal(projection.lastCheckpoint?.checkpointId, "checkpoint_1");
  assert.equal(projection.lastCheckpoint?.compactBoundaryId, "compact_1");
  assert.equal(projection.lastCheckpoint?.coveredByCompact, true);
  assert.equal(projection.lastCheckpoint?.fileCount, 2);
  assert.equal(projection.lastCheckpoint?.messageId, "msg_1");
  assert.equal(projection.lastCheckpoint?.scope, "workspace");
  assert.equal(projection.lastCheckpoint?.snapshotRef, "artifact://snapshot_1");

  assert.equal(projection.lastRewind?.compactBoundaryId, "compact_1");
  assert.equal(projection.lastRewind?.reason, "target_covered_by_compact_file_only_available");
  assert.equal(projection.lastRewind?.rewindId, "rewind_1");
  assert.equal(projection.lastRewind?.scope, "workspace");
  assert.equal(projection.lastRewind?.strategy, "file_only");
  assert.equal(projection.lastRewind?.targetCheckpointId, "checkpoint_1");
  assert.equal(projection.lastRewind?.targetMessageId, "msg_1");
});
