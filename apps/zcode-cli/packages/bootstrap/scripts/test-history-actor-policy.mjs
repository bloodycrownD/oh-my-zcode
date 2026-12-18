#!/usr/bin/env node
/**
 * History 工具接入 workflow actor 工具面边界（docs/iterations/history-tool/spec.md T-H13）：
 * History 可跨会话遍历会话库，与 ReadSessionContext 同理由必须留在 ACTOR_DISALLOWED_TOOLS。
 *
 * 运行：`tsx --test scripts/test-history-actor-policy.mjs`（在 apps/zcode-cli/packages/bootstrap 目录）
 */
import assert from "node:assert/strict";
import { test } from "node:test";

const { HISTORY_TOOL_NAME } = await import("@zcode/contracts");
const { workflowActorToolPolicy } = await import(
  new URL("../src/app/workflow-actor-tools.ts", import.meta.url).href
);

test("workflow actor 禁用名单包含 History 与 ReadSessionContext", () => {
  assert.equal(HISTORY_TOOL_NAME, "History");
  const disallowed = workflowActorToolPolicy().toolDisallowlist;
  assert.ok(disallowed.includes(HISTORY_TOOL_NAME));
  assert.ok(disallowed.includes("ReadSessionContext"));
});
