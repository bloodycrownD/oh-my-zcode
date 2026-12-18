// T-H14（docs/iterations/history-tool/spec.md Step 6）：
// History 登记为独立 history family（不复用 session-context family），
// resolveRenderer 显式返回通用 Fallback 卡片而不是 ReadSessionContext 专用卡片。
//
// 运行：node node_modules/tsx/dist/cli.mjs --tsconfig packages/ui/tsconfig.json --test packages/ui/test/historyToolIdentity.test.ts
// （resolveRenderer 及其 renderer 文件使用 `@/` 路径别名与 .tsx JSX，需带 ui tsconfig 运行。）
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  ZCODE_KNOWN_TOOL_NAMES,
  getZCodeToolFamilyForName,
  isZCodeToolFamily,
  normalizeZCodeToolName,
} from "@zcode/shared";
import { resolveToolCallIdentity } from "../src/lib/toolIdentity.js";
import { resolveToolCallRenderer } from "../src/ToolCallBlocks/resolveRenderer.js";
import { FallbackToolCallBlock } from "../src/ToolCallBlocks/renderers/fallback.js";
import { ReadSessionContextToolCallBlock } from "../src/ToolCallBlocks/renderers/read-session-context.js";

type RendererContext = Parameters<typeof resolveToolCallRenderer>[0];

function rendererContext(toolName: string): RendererContext {
  return {
    toolCallNode: {
      toolCall: {
        toolId: "tool-history-1",
        toolName,
        kind: toolName,
        title: toolName,
        status: "completed",
        input: {},
      },
    },
  } as unknown as RendererContext;
}

test("T-H14 共享工具身份：History 已登记且映射到独立 history family", () => {
  assert.ok(ZCODE_KNOWN_TOOL_NAMES.includes("History"));
  assert.equal(normalizeZCodeToolName("history"), "History");
  assert.equal(getZCodeToolFamilyForName("History"), "history");
  assert.equal(isZCodeToolFamily("History", "history"), true);
  assert.equal(getZCodeToolFamilyForName("ReadSessionContext"), "session-context");
});

test("T-H14 resolveToolCallIdentity：History 解析为 history family", () => {
  const identity = resolveToolCallIdentity({ toolName: "History" });
  assert.equal(identity.toolName, "History");
  assert.equal(identity.family, "history");
});

test("T-H14 resolveRenderer：history family 返回通用 Fallback 卡片而非 ReadSessionContext 卡片", () => {
  assert.equal(resolveToolCallRenderer(rendererContext("History")), FallbackToolCallBlock);
  assert.notEqual(
    resolveToolCallRenderer(rendererContext("History")),
    ReadSessionContextToolCallBlock,
  );
  assert.equal(
    resolveToolCallRenderer(rendererContext("ReadSessionContext")),
    ReadSessionContextToolCallBlock,
  );
});

test("T-H14 登记：根 test:v4-perf 以 ui tsconfig 执行本测试", () => {
  const rootPackage = JSON.parse(
    readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
  ) as { scripts?: Record<string, string> };
  const testV4Perf = rootPackage.scripts?.["test:v4-perf"] ?? "";
  const segment = testV4Perf
    .split("&&")
    .map((part) => part.trim())
    .find((part) => part.split(/\s+/).includes("packages/ui/test/historyToolIdentity.test.ts"));
  assert.ok(segment, "test:v4-perf 须登记 packages/ui/test/historyToolIdentity.test.ts");
  // 本文件经 resolveRenderer 加载 `@/` 别名与 .tsx，必须带 ui tsconfig 才能运行。
  assert.match(segment, /^tsx --tsconfig packages\/ui\/tsconfig\.json --test(?:\s|$)/);
});
