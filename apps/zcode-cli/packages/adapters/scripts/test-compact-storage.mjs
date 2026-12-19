#!/usr/bin/env node
/**
 * 上游压缩在 adapters 存储层的回归（移植自
 * `.reference/ZCode/apps/zcode-cli/packages/adapters/tests/usage-query.test.ts`
 * 的 compaction resets 用例），外加 `partCreatedAt` 对 compaction part 的
 * 时间戳读取断言。
 *
 * 运行：`node --import tsx --test scripts/test-compact-storage.mjs`
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProjectId, createSessionId, createTurnId } from "@zcode/contracts";
import { createSqliteSessionStore } from "../src/storage/index.ts";
import { partCreatedAt } from "../src/storage/session-store/codecs.ts";

process.on("exit", (code) => {
  const passed = code === 0;
  console.log("");
  console.log(
    passed
      ? "TEST PASS — compact storage (usage query compaction resets + compaction part time)"
      : `TEST FAIL — compact storage (exit code ${code})`,
  );
});

test("usage query counts compact query source in full and survives compaction input resets", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "zcode-task-usage-incremental-"));
  const dbPath = join(tempRoot, "session.sqlite");
  const store = await createSqliteSessionStore({ dbPath });
  const sessionID = createSessionId("task-usage-incremental");
  const turnID = createTurnId("task-usage-incremental-turn");
  const now = Date.now();
  try {
    await store.createSession({
      id: sessionID,
      projectID: createProjectId("project-incremental"),
      slug: String(sessionID),
      directory: tempRoot,
      title: String(sessionID),
      version: "0.1.0",
    });

    await store.recordModelUsage({
      id: "main-1",
      logicalRequestId: "main-1",
      sessionID,
      turnID,
      querySource: "main_turn",
      providerId: "p",
      modelId: "model-a",
      status: "completed",
      startedAt: now,
      inputTokens: 100,
      outputTokens: 10,
      computedTotalTokens: 110,
    });
    await store.recordModelUsage({
      id: "main-2",
      logicalRequestId: "main-2",
      sessionID,
      turnID,
      querySource: "main_turn",
      providerId: "p",
      modelId: "model-a",
      status: "completed",
      startedAt: now + 1,
      inputTokens: 130,
      outputTokens: 20,
      computedTotalTokens: 150,
    });
    await store.recordModelUsage({
      id: "compact-1",
      logicalRequestId: "compact-1",
      sessionID,
      turnID,
      querySource: "compact",
      providerId: "p",
      modelId: "model-a",
      status: "completed",
      startedAt: now + 2,
      inputTokens: 200,
      outputTokens: 30,
      computedTotalTokens: 230,
    });
    await store.recordModelUsage({
      id: "main-after-compact",
      logicalRequestId: "main-after-compact",
      sessionID,
      turnID,
      querySource: "main_turn",
      providerId: "p",
      modelId: "model-a",
      status: "completed",
      startedAt: now + 3,
      inputTokens: 80,
      outputTokens: 5,
      computedTotalTokens: 85,
    });
    await store.recordModelUsage({
      id: "main-after-compact-2",
      logicalRequestId: "main-after-compact-2",
      sessionID,
      turnID,
      querySource: "main_turn",
      providerId: "p",
      modelId: "model-a",
      status: "completed",
      startedAt: now + 4,
      inputTokens: 95,
      outputTokens: 7,
      computedTotalTokens: 102,
    });

    const result = await store.queryTaskUsage({ sessionID });

    assert.equal(result.sessionID, sessionID);
    // main: 100+10, then (130-100)+20; compact counts full 200+30;
    // after compaction input drops to 80 so only output 5 counts, then (95-80)+7.
    assert.equal(result.totalTokens, 417);
    assert.equal(result.inputTokens, 345);
    assert.equal(result.outputTokens, 72);
    assert.equal(result.modelRequestCount, 5);
    assert.deepEqual(result.inputBaselineBySource, { main_turn: 95 });
  } finally {
    store.close();
    await rm(tempRoot, { force: true, recursive: true });
  }
});

test("partCreatedAt reads compaction part time.start like text/reasoning/timeline parts", () => {
  const part = {
    id: "part_1",
    sessionID: "sess_1",
    messageID: "msg_1",
    type: "compaction",
    auto: false,
    time: { start: 1234, end: 2345 },
  };
  assert.equal(partCreatedAt(part, 9999), 1234);
  assert.equal(partCreatedAt({ ...part, time: undefined }, 9999), 9999);
});
