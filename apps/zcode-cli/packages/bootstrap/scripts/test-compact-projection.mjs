#!/usr/bin/env node
/**
 * 上游 bootstrap 压缩测试移植（协议投影 / 冷恢复 / 消息映射 / 冷合并）：
 * 来源：.reference/ZCode/apps/zcode-cli/packages/bootstrap/tests/
 *   - event-normalizer.test.ts 的 compact boundary 用例
 *   - product-projection.test.ts 的 compact marker G/G12/F09 与 edit/fork lock 用例
 *   - transcript-hydration.test.ts 的 legacy /compact、cold compact coverage、durable boundary
 *   - cold-event-merge.test.ts 的 HK17（SessionStart 不落到 compact model-only 轮）
 *   - zcode-protocol-message-mapper.test.ts 的 compaction part 映射（补充）
 * 做法：vitest → node:test，保留断言语义。
 *
 * 运行：`node --import tsx --test scripts/test-compact-projection.mjs`
 * （在 apps/zcode-cli/packages/bootstrap 目录）
 */
import assert from "node:assert/strict";
import test from "node:test";

const { CompactTimelineStatus, CompactTrigger, SessionEventType } =
  await import("@zcode/contracts");
const { conversationSnapshotSchema } = await import("@zcode/shared/zcode-protocol-v4");
const { ProductProjection } = await import(
  new URL("../src/zcode-protocol-v4/product-projection.ts", import.meta.url).href
);
const { normalizeConversationEvent } = await import(
  new URL("../src/zcode-protocol-v4/event-normalizer.ts", import.meta.url).href
);
const { synthesizeEventsFromMessages } = await import(
  new URL("../src/zcode-protocol-v4/transcript-hydration.ts", import.meta.url).href
);
const { mergeColdConversationEvents } = await import(
  new URL("../src/zcode-protocol-v4/cold-event-merge.ts", import.meta.url).href
);
const { mapMessageWithParts } = await import(
  new URL("../src/zcode-protocol/message-mapper.ts", import.meta.url).href
);

class EventLog {
  constructor(sessionId = "session-1") {
    this.seq = 0;
    this.events = [];
    this.sessionId = sessionId;
  }

  push(type, payload, opts = {}) {
    this.seq += 1;
    const event = {
      id: `event-${this.seq}`,
      sessionId: this.sessionId,
      turnId: opts.turnId,
      type,
      timestamp: new Date(opts.timestampMs ?? 1_700_000_000_000 + this.seq * 1000),
      traceId: "trace-1",
      sequenceNumber: this.seq,
      payload,
    };
    this.events.push(event);
    return event;
  }
}

function runAll(events) {
  const projection = new ProductProjection("session-1", "epoch-1");
  const deltasPerEvent = [];
  for (const event of events) {
    deltasPerEvent.push(projection.applyEvent(event));
  }
  return { projection, deltasPerEvent };
}

function userMessage(id, text, created) {
  return {
    info: {
      id,
      sessionID: "s1",
      role: "user",
      time: { created },
      agent: "default",
      modelSelection: { providerId: "p", modelId: "m" },
    },
    parts: [
      {
        id: `${id}-t`,
        sessionID: "s1",
        messageID: id,
        type: "text",
        text,
      },
    ],
  };
}

function assistantMessage(id, parentId, text, created, completed = created + 1) {
  return {
    info: {
      id,
      sessionID: "s1",
      role: "assistant",
      time: { created, completed },
      parentID: parentId,
      modelId: "m",
      providerId: "p",
      mode: "default",
      agent: "default",
      path: { cwd: "/", root: "/" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [
      {
        id: `${id}-t`,
        sessionID: "s1",
        messageID: id,
        type: "text",
        text,
      },
    ],
  };
}

function assistantMessageWithParts(id, parentId, parts, created) {
  return { ...assistantMessage(id, parentId, "", created), parts };
}

function reduceHydration(messages) {
  const events = synthesizeEventsFromMessages(messages, { sessionId: "s1" });
  const projection = new ProductProjection("s1", "epoch");
  for (const event of events) projection.applyEvent(event);
  return { events, projection };
}

test("event normalizer：compact boundary 归一化 operationId、命令来源与 placement", () => {
  const normalized = normalizeConversationEvent(
    {
      id: "event-1",
      sessionId: "session-1",
      turnId: "runtime-turn-1",
      type: SessionEventType.CompactStarted,
      timestamp: new Date(1_700_000_000_000),
      traceId: "trace-live",
      sequenceNumber: 1,
      payload: {
        operationId: "compact-operation-1",
        messageId: "compact-host-message",
        sourceCommandId: "command-compact-1",
        status: "started",
        trigger: "manual",
      },
    },
    { productTurnId: "product-turn-1" },
  );
  assert.equal(normalized.semanticKind, "passthrough");
  assert.equal(normalized.entityId, "compact-operation-1");
  assert.equal(normalized.productTurnId, "product-turn-1");
  assert.equal(normalized.transcriptMessageId, "compact-host-message");
  assert.equal(normalized.visibility, "visible");
  assert.deepEqual(normalized.placement, {
    lane: "assistantWork",
    relation: "withinProductTurn",
  });
  assert.equal(normalized.sourceCommandId, "command-compact-1");
});

test("compact marker G：manual running→success —— 同一 marker row 状态迁移 + usage 回落", () => {
  const log = new EventLog();
  log.push(SessionEventType.SessionCreated, { mode: "default", contextWindow: 200_000 });
  log.push(SessionEventType.CompactStarted, {
    operationId: "op-1",
    messageId: "msg-marker",
    status: "started",
    trigger: "manual",
    display: "separator",
    sourceCommandId: "command-compact",
  });
  const { projection, deltasPerEvent } = runAll(log.events);
  const runningMarker = projection
    .getSnapshot()
    .rows.window.find((row) => row.kind === "timelineMarker");
  assert.ok(runningMarker);
  assert.equal(runningMarker.sourceCommandId, "command-compact");
  assert.deepEqual(runningMarker.marker, {
    type: "compact",
    origin: "manual",
    status: "running",
  });
  assert.equal(deltasPerEvent[1][0].op, "row.appended");

  projection.applyEvent(
    new EventLog().push(SessionEventType.CompactCompleted, {
      operationId: "op-1",
      messageId: "msg-marker",
      status: "completed",
      trigger: "manual",
      display: "separator",
      sourceCommandId: "command-compact",
      preCompactTokenCount: 100_000,
      postCompactTokenCount: 30_000,
      truePostCompactTokenCount: 20_000,
      summaryMessageId: "msg-summary",
    }),
  );
  const snapshot = projection.getSnapshot();
  assert.doesNotThrow(() => conversationSnapshotSchema.parse(snapshot));
  const markers = snapshot.rows.window.filter((row) => row.kind === "timelineMarker");
  assert.equal(markers.length, 1);
  assert.equal(markers[0].rowId, runningMarker.rowId);
  assert.equal(markers[0].sourceCommandId, "command-compact");
  assert.deepEqual(markers[0].marker, {
    type: "compact",
    origin: "manual",
    status: "success",
    tokensBefore: 100_000,
    tokensAfter: 20_000,
    summaryRef: "msg-summary",
  });
  // compact 成功 → context 水位立即回落。
  assert.equal(snapshot.usage.contextWindow.usedTokens, 20_000);
});

test("compact marker G12：auto compact 被 stop —— marker=cancelled，usage 不动", () => {
  const log = new EventLog();
  log.push(SessionEventType.SessionCreated, { mode: "default", contextWindow: 1000 });
  log.push(SessionEventType.CompactStarted, {
    operationId: "op-1",
    messageId: "msg-1",
    status: "started",
    trigger: "auto",
    display: "separator",
  });
  log.push(SessionEventType.CompactFailed, {
    operationId: "op-1",
    messageId: "msg-1",
    status: "interrupted",
    trigger: "auto",
    display: "separator",
  });
  const { projection } = runAll(log.events);
  const snapshot = projection.getSnapshot();
  const marker = snapshot.rows.window.find((row) => row.kind === "timelineMarker");
  assert.deepEqual(marker.marker, { type: "compact", origin: "auto", status: "cancelled" });
  assert.equal(snapshot.usage.contextWindow, null);
});

test("compact marker F09：compact 失败 —— marker=failed，会话状态不受污染", () => {
  const log = new EventLog();
  log.push(SessionEventType.SessionCreated, { mode: "default", contextWindow: 1000 });
  log.push(SessionEventType.CompactStarted, {
    operationId: "op-1",
    messageId: "msg-1",
    status: "started",
    trigger: "manual",
    display: "separator",
  });
  log.push(SessionEventType.CompactFailed, {
    operationId: "op-1",
    messageId: "msg-1",
    status: "failed",
    trigger: "manual",
    display: "separator",
    reason: "api_error",
  });
  const { projection } = runAll(log.events);
  const snapshot = projection.getSnapshot();
  const marker = snapshot.rows.window.find((row) => row.kind === "timelineMarker");
  assert.equal(marker.marker.type, "compact");
  assert.equal(marker.marker.status, "failed");
  assert.equal(snapshot.control.lastError, null);
});

test("compacting 锁：edit/fork/retry/sendQueuedNow 禁用，完成后 coverage 标记 edit target", () => {
  const log = new EventLog();
  log.push(SessionEventType.TurnStarted, {
    turnNumber: 1,
    input: "query",
    messageId: "message-user-1",
  });
  log.push(SessionEventType.ModelStreaming, {
    kind: "text_start",
    delta: "",
    done: false,
    assistantMessageId: "message-assistant-1",
  });
  log.push(SessionEventType.ModelStreaming, {
    kind: "text_end",
    delta: "",
    done: false,
  });
  log.push(SessionEventType.TurnComplete, {
    response: "",
    tokenCount: 0,
    toolCallCount: 0,
    duration: 1,
    resultType: "success",
  });
  const { projection } = runAll(log.events);
  const userRow = projection.getSnapshot().rows.window.find((row) => row.kind === "userInput");
  const assistantRow = projection
    .getSnapshot()
    .rows.window.find((row) => row.kind === "assistantText");
  const target = { rowId: userRow.rowId, entityId: "message-user-1" };

  assert.equal(userRow.actions.canEdit, true);
  assert.equal(assistantRow.actions.canFork, true);
  assert.equal(assistantRow.actions.canRetry, true);
  assert.equal(projection.resolveRowActionTarget(target, "editUserQuery").ok, true);
  assert.equal(projection.resolveStableForkCandidate(assistantRow.rowId).ok, true);

  projection.applyEvent(
    new EventLog().push(SessionEventType.CompactStarted, {
      operationId: "compact-1",
      messageId: "compact-message",
      status: "started",
      trigger: "manual",
      display: "separator",
    }),
  );
  const lockedRow = projection.getSnapshot().rows.window.find((row) => row.rowId === userRow.rowId);
  const lockedAssistant = projection
    .getSnapshot()
    .rows.window.find((row) => row.rowId === assistantRow.rowId);
  assert.equal(lockedRow.actions?.canEdit, undefined);
  assert.equal(lockedAssistant.actions?.canFork, undefined);
  assert.equal(lockedAssistant.actions?.canRetry, undefined);
  assert.deepEqual(projection.getSnapshot().availability.sendQueuedNow, {
    allowed: false,
    reasonCode: "compactOperationLock",
  });
  assert.deepEqual(projection.getSnapshot().availability.fork, {
    allowed: false,
    reasonCode: "compactOperationLock",
  });
  assert.deepEqual(projection.getSnapshot().availability.compact, {
    allowed: false,
    reasonCode: "compactOperationLock",
  });
  assert.deepEqual(projection.getSnapshot().inputRouting, {
    mode: "enqueue",
    reasonCode: "compactingAcceptsFutureInput",
  });
  assert.deepEqual(projection.resolveStableForkCandidate(assistantRow.rowId), {
    ok: false,
    reasonCode: "guard.compactOperationLock",
  });

  projection.applyEvent(
    new EventLog().push(SessionEventType.CompactCompleted, {
      operationId: "compact-1",
      messageId: "compact-message",
      status: "completed",
      trigger: "manual",
      display: "separator",
      tailStartMessageId: "message-user-1",
    }),
  );
  const compactedRow = projection
    .getSnapshot()
    .rows.window.find((row) => row.rowId === userRow.rowId);
  assert.equal(compactedRow.actions?.canEdit, true);
  assert.equal(compactedRow.actions?.editDisposition, "rewind");
  assert.deepEqual(projection.resolveRowActionTarget(target, "editUserQuery"), {
    ok: true,
    action: "editUserQuery",
    row: compactedRow,
    editTarget: {
      entityId: compactedRow.entityId,
      productTurnId: compactedRow.turnId,
      transcriptMessageId: "message-user-1",
      coveredByStableCompact: true,
      intent: {
        kind: "sendText",
        text: "query",
      },
    },
  });
});

test("legacy /compact 缺 visibility 时由 CLI hydration 归一化，不下发 visible user row", () => {
  const compactHost = assistantMessageWithParts(
    "a-compact-legacy",
    "u-compact-legacy",
    [
      {
        id: "a-compact-legacy-part",
        sessionID: "s1",
        messageID: "a-compact-legacy",
        type: "timeline",
        timelineType: "context_compaction",
        display: "separator",
        status: CompactTimelineStatus.Completed,
        operationId: "cmp-legacy",
        trigger: CompactTrigger.Manual,
      },
    ],
    1001,
  );
  const { projection } = reduceHydration([
    userMessage("u-compact-legacy", "/compact keep recent files", 1000),
    compactHost,
  ]);
  const rows = projection.getSnapshot().rows.window;
  assert.equal(
    rows.some((row) => row.kind === "userInput"),
    false,
  );
  assert.equal(
    rows.some((row) => row.kind === "timelineMarker" && row.marker.type === "compact"),
    true,
  );
});

test("cold compact boundary marks only its stable message coverage in the edit target", () => {
  const compactHost = assistantMessageWithParts(
    "a-compact",
    "u-compact",
    [
      {
        id: "compact-boundary-part",
        sessionID: "s1",
        messageID: "a-compact",
        type: "compaction",
        auto: false,
        operationId: "compact-operation",
        timelineStatus: CompactTimelineStatus.Completed,
        tail_start_id: "u-compact",
      },
    ],
    1001,
  );
  const { projection } = reduceHydration([
    userMessage("u-compact", "covered input", 1000),
    compactHost,
  ]);
  const row = projection
    .getSnapshot()
    .rows.window.find((candidate) => candidate.kind === "userInput");
  const editTarget = projection.resolveEditTarget(row.rowId);
  assert.equal(editTarget.transcriptMessageId, "u-compact");
  assert.equal(editTarget.coveredByStableCompact, true);
});

test("cold compact prefers the durable coverage boundary over an earlier timeline part", () => {
  const compactHost = assistantMessageWithParts(
    "a-compact-durable",
    "u-compact-durable",
    [
      {
        id: "compact-timeline-first",
        sessionID: "s1",
        messageID: "a-compact-durable",
        type: "timeline",
        timelineType: "context_compaction",
        display: "separator",
        status: CompactTimelineStatus.Completed,
        operationId: "compact-operation-durable",
        trigger: CompactTrigger.Manual,
      },
      {
        id: "compact-durable-second",
        sessionID: "s1",
        messageID: "a-compact-durable",
        type: "compaction",
        auto: false,
        operationId: "compact-operation-durable",
        tail_start_id: "u-compact-durable",
      },
    ],
    1001,
  );
  const { events } = reduceHydration([
    userMessage("u-compact-durable", "covered input", 1000),
    compactHost,
  ]);
  const completed = events.find((event) => event.type === SessionEventType.CompactCompleted);
  assert.ok(completed);
  assert.equal(completed.payload.operationId, "compact-operation-durable");
  assert.equal(completed.payload.tailStartMessageId, "u-compact-durable");
});

test("hydration：assistant timeline context_compaction → compact marker 与 usage 回落", () => {
  const messages = [
    userMessage("u1", "分析一下", 1000),
    assistantMessageWithParts(
      "a1",
      "u1",
      [
        {
          id: "a1-compact",
          sessionID: "s1",
          messageID: "a1",
          type: "timeline",
          timelineType: "context_compaction",
          display: "separator",
          status: CompactTimelineStatus.Completed,
          operationId: "cmp-1",
          trigger: CompactTrigger.Manual,
          sourceCommandId: "command-compact-cold",
          preCompactTokenCount: 900,
          postCompactTokenCount: 300,
        },
      ],
      1001,
    ),
  ];
  const { events, projection } = reduceHydration(messages);
  const completed = events.find((event) => event.type === SessionEventType.CompactCompleted);
  assert.ok(completed);
  assert.equal(completed.payload.operationId, "cmp-1");
  assert.equal(completed.payload.status, "completed");
  assert.equal(completed.payload.trigger, "manual");
  assert.equal(completed.payload.sourceCommandId, "command-compact-cold");
  const marker = projection.getSnapshot().rows.window.find((row) => row.kind === "timelineMarker");
  assert.ok(marker);
  assert.equal(marker.marker.type, "compact");
  assert.equal(marker.marker.status, "success");
  assert.equal(marker.marker.origin, "manual");
  assert.equal(marker.sourceCommandId, "command-compact-cold");
});

test("message mapper：compaction part 与 context_compaction timeline 字段保留", () => {
  const message = assistantMessageWithParts(
    "a-map",
    "u-map",
    [
      {
        id: "part-compact",
        sessionID: "s1",
        messageID: "a-map",
        type: "compaction",
        auto: false,
        operationId: "op-map",
        boundaryId: "boundary-map",
        compactReason: "manual",
        timelineStatus: CompactTimelineStatus.Completed,
        preCompactTokenCount: 900,
        postCompactTokenCount: 300,
        truePostCompactTokenCount: 280,
        summaryMessageId: "summary-map",
        reason: "manual",
        replace: true,
        attempt: 1,
        maxAttempts: 3,
        phase: "completed",
        trigger: CompactTrigger.Manual,
        time: { start: 10, end: 20 },
      },
      {
        id: "part-timeline",
        sessionID: "s1",
        messageID: "a-map",
        type: "timeline",
        timelineType: "context_compaction",
        display: "separator",
        status: CompactTimelineStatus.Completed,
        operationId: "op-map",
        trigger: CompactTrigger.Manual,
        sourceCommandId: "command-map",
        preCompactTokenCount: 900,
        postCompactTokenCount: 300,
        summaryMessageId: "summary-map",
        time: { start: 10, end: 20 },
      },
    ],
    1000,
  );
  const mapped = mapMessageWithParts(message);
  const compaction = mapped.parts.find((part) => part.type === "compaction");
  assert.ok(compaction);
  assert.equal(compaction.reason, "manual");
  assert.equal(compaction.summaryMessageId, "summary-map");
  assert.equal(compaction.metadata.operationId, "op-map");
  assert.equal(compaction.metadata.boundaryId, "boundary-map");
  assert.equal(compaction.metadata.timelineStatus, "completed");
  assert.equal(compaction.metadata.preCompactTokenCount, 900);
  assert.equal(compaction.metadata.postCompactTokenCount, 300);
  assert.equal(compaction.metadata.truePostCompactTokenCount, 280);
  assert.equal(compaction.metadata.startedAt, 10);
  assert.equal(compaction.metadata.endedAt, 20);
  const timeline = mapped.parts.find((part) => part.type === "timeline");
  assert.ok(timeline);
  assert.equal(timeline.operationId, "op-map");
  assert.equal(timeline.trigger, "manual");
  assert.equal(timeline.preCompactTokenCount, 900);
  assert.equal(timeline.postCompactTokenCount, 300);
  assert.equal(timeline.summaryMessageId, "summary-map");
});

test("HK17：SessionStart 摘要不会落到 model-only compact 维护轮（冷合并）", () => {
  const event = (sequenceNumber, type, payload, turnId) => ({
    id: `live-${sequenceNumber}`,
    sessionId: "s1",
    ...(turnId ? { turnId } : {}),
    type,
    timestamp: new Date(10_000 + sequenceNumber),
    traceId: "trace-live",
    sequenceNumber,
    payload,
  });
  const descriptor = {
    clientVisible: true,
    sourceKind: "user",
    sourcePath: "/Users/example/.zcode/cli/config.json",
    executionType: "process",
    executionMode: "foreground",
    commandDisplay: 'echo ""',
    timeoutMs: 5_000,
  };
  const memoryEvents = [
    event(
      1,
      SessionEventType.HookRunStarted,
      {
        descriptor,
        hookEventName: "SessionStart",
        hookIndex: 0,
        hookCount: 1,
        hookInvocationId: "startup-hook",
        hookRunId: "startup-run",
        startedAt: 10_001,
      },
      "runtime-turn-compact",
    ),
    event(
      2,
      SessionEventType.HookRunCompleted,
      {
        descriptor,
        durationMs: 1,
        hookEventName: "SessionStart",
        hookIndex: 0,
        hookCount: 1,
        hookInvocationId: "startup-hook",
        hookRunId: "startup-run",
        outcome: "success",
        startedAt: 10_001,
      },
      "runtime-turn-compact",
    ),
    event(
      3,
      SessionEventType.TurnStarted,
      { turnNumber: 1, input: "/compact", inputVisibility: "model-only" },
      "runtime-turn-compact",
    ),
    event(
      4,
      SessionEventType.CompactCompleted,
      {
        operationId: "op-1",
        messageId: "msg-compact",
        status: "completed",
        trigger: "manual",
        display: "separator",
      },
      "runtime-turn-compact",
    ),
    event(
      5,
      SessionEventType.TurnComplete,
      {
        response: "compacted",
        tokenCount: 1,
        toolCallCount: 0,
        duration: 100,
        resultType: "success",
      },
      "runtime-turn-compact",
    ),
    event(6, SessionEventType.TurnStarted, { turnNumber: 2, input: "next" }, "runtime-turn-2"),
  ];
  const user = {
    info: {
      id: "u2",
      sessionID: "s1",
      role: "user",
      time: { created: 11_000 },
      agent: "default",
      model: { providerID: "p", modelID: "m" },
      anchor: { turnId: "runtime-turn-2", origin: "realUser" },
    },
    parts: [{ id: "u2-text", sessionID: "s1", messageID: "u2", type: "text", text: "next" }],
  };
  const merged = mergeColdConversationEvents({
    memoryEvents,
    messages: [user],
    sessionId: "s1",
  });
  const projection = new ProductProjection("s1", "cold-merge");
  for (const item of merged.events) projection.applyEvent(item);
  const hookRows = projection
    .getSnapshot()
    .rows.window.filter((row) => row.kind === "hookInvocation");
  assert.equal(hookRows.length, 1);
  assert.equal(hookRows[0].hookEventName, "SessionStart");
  assert.equal(hookRows[0].turnId, "runtime-turn-2");
  assert.equal(hookRows[0].executions[0].didExecute, true);
  assert.equal(
    hookRows.some((row) => row.turnId === "runtime-turn-compact"),
    false,
  );
});
