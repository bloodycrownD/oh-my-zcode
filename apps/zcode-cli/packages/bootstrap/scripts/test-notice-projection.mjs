#!/usr/bin/env node
/**
 * Notice 便签的 v4 投影防线（docs/iterations/notice/spec.md T-N5）。
 *
 * 界面上「便签」区块的唯一数据源是状态里的 notice 键。它由 Notice 工具的 write 结果事件
 * 在投影层写出，冷恢复靠同一条路径重放日志。这里钉住三件事：
 *
 *   A. 实时投影：成功的 write 结果产出 state.updated { notice }；read 与失败结果不产出。
 *   B. 冷恢复：hydration 重放与实时投影得到同一份便签（否则「实时看得到、重开就丢」）。
 *   C. wire 合法性：产出的快照能过 shared 侧 conversationSnapshotSchema。
 *
 * 运行：`pnpm run test:notice-projection`（在 apps/zcode-cli/packages/bootstrap 目录）
 */

import assert from "node:assert/strict";
import test from "node:test";

const { conversationSnapshotSchema } = await import("@zcode/shared/zcode-protocol-v4");
const { SessionEventType } = await import("@zcode/contracts");
const { ProductProjection } = await import(
  new URL("../src/zcode-protocol-v4/product-projection.ts", import.meta.url).href
);

const SESSION_ID = "ses_notice_proj";
const EPOCH = "epoch-notice";
const TURN_ID = "turn-notice-1";

let eventSeq = 0;
function event(type, payload) {
  eventSeq += 1;
  return {
    id: `evt-${eventSeq}`,
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    type,
    timestamp: new Date(),
    traceId: "trace-notice-proj",
    sequenceNumber: eventSeq,
    payload,
  };
}

function scheduled(toolCallId, input) {
  return [
    event(SessionEventType.TurnStarted, { input: "记一下约定", messageId: "msg_u_notice" }),
    event(SessionEventType.ToolCallScheduled, {
      toolCallId,
      toolName: "Notice",
      input,
      schedule: { parallelGroups: [[toolCallId]], executionOrder: [toolCallId] },
    }),
    event(SessionEventType.ToolCallStarted, { toolCallId, startedAt: new Date() }),
  ];
}

function writeEvents(toolCallId, content) {
  return [
    ...scheduled(toolCallId, { action: "write", content }),
    event(SessionEventType.ToolCallResult, {
      toolCallId,
      duration: 5,
      result: {
        success: true,
        content: JSON.stringify({ action: "write", content, charCount: content.length, summary: "s" }),
      },
    }),
  ];
}

function replay(projection, events, hydration) {
  if (hydration) projection.beginHydrationReplay();
  for (const item of events) {
    if (hydration) projection.applyHydrationEvent(item);
    else projection.applyEvent(item);
  }
  if (hydration) projection.completeHydrationReplay();
  return projection.getSnapshot();
}

test("A: 实时投影——write 结果写入 notice；read、失败结果、其它工具不产出", () => {
  const live = new ProductProjection(SESSION_ID, EPOCH);
  assert.equal(replay(live, writeEvents("call_n_1", "1. 写代码使用 either")).notice, "1. 写代码使用 either");

  // 第二次 write 整份覆盖；空串清空后原样保留为空串（面板自行隐藏）。
  assert.equal(replay(live, writeEvents("call_n_2", "")).notice, "");
  assert.equal(replay(live, writeEvents("call_n_3", "新便签")).notice, "新便签");

  const readSnapshot = replay(
    new ProductProjection(SESSION_ID, EPOCH),
    [
      ...scheduled("call_n_read", { action: "read" }),
      event(SessionEventType.ToolCallResult, {
        toolCallId: "call_n_read",
        duration: 2,
        result: { success: true, content: JSON.stringify({ action: "read", content: "x" }) },
      }),
    ],
  );
  assert.equal(readSnapshot.notice, null, "read 不是写入，不改变状态");

  const failedSnapshot = replay(
    new ProductProjection(SESSION_ID, EPOCH),
    [
      ...scheduled("call_n_fail", { action: "write", content: "x" }),
      event(SessionEventType.ToolCallError, {
        toolCallId: "call_n_fail",
        error: { type: "invalid_input", message: "Notice \"write\" requires content" },
      }),
    ],
  );
  assert.equal(failedSnapshot.notice, null, "失败结果不产出状态");

  const otherToolSnapshot = replay(
    new ProductProjection(SESSION_ID, EPOCH),
    [
      ...scheduled("call_other", { action: "write", content: "x" }).map((item) =>
        item.payload?.toolName === "Notice"
          ? { ...item, payload: { ...item.payload, toolName: "TodoWrite" } }
          : item,
      ),
      event(SessionEventType.ToolCallResult, {
        toolCallId: "call_other",
        duration: 2,
        result: { success: true, content: JSON.stringify({ action: "write", content: "x" }) },
      }),
    ],
  );
  assert.equal(otherToolSnapshot.notice, null, "只有 Notice 工具的结果能写 notice");
});

test("B: 冷恢复 hydration 重放与实时投影得到同一份便签", () => {
  const events = [
    ...writeEvents("call_n_1", "第一份"),
    ...writeEvents("call_n_2", "第二份"),
  ];
  const live = replay(new ProductProjection(SESSION_ID, EPOCH), events).notice;
  const cold = replay(new ProductProjection(SESSION_ID, EPOCH), events, true).notice;
  assert.equal(live, "第二份");
  assert.equal(cold, live);
});

test("C: 带便签的快照过 shared 侧 conversationSnapshotSchema（wire 合法性）", () => {
  const snapshot = replay(new ProductProjection(SESSION_ID, EPOCH), writeEvents("call_n_1", "过校验"));
  const parsed = conversationSnapshotSchema.parse(snapshot);
  assert.equal(parsed.notice, "过校验");
});
