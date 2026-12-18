// T-H14 + 第二轮 History 卡片线：
// 共享工具身份登记、resolveRenderer 分流、History 四种 action 视图模型、
// truncated 续读提示、旧 ReadSessionContext 记录适配与 i18n 文案。
//
// 运行：node node_modules/tsx/dist/cli.mjs --tsconfig packages/ui/tsconfig.json --test packages/ui/test/historyToolIdentity.test.ts
// （resolveRenderer 与 renderer 文件使用 `@/` 路径别名与 .tsx JSX，需带 ui tsconfig 运行。）
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  ZCODE_KNOWN_TOOL_NAMES,
  getZCodeToolFamilyForName,
  isZCodeToolFamily,
  normalizeZCodeToolName,
} from "@zcode/shared";
import enUS from "../src/i18n/locales/en-US.js";
import zhCN from "../src/i18n/locales/zh-CN.js";
import { resolveToolCallIdentity } from "../src/lib/toolIdentity.js";
import { HistoryToolCallBlock } from "../src/ToolCallBlocks/renderers/history.js";
import { buildHistoryDisplay } from "../src/ToolCallBlocks/renderers/history-display.js";
import {
  buildHistorySummaryDisplay,
  buildTruncatedLabel,
} from "../src/ToolCallBlocks/renderers/history-presentation.js";
import {
  buildHistoryCardView,
  resolveHistoryCardView,
} from "../src/ToolCallBlocks/renderers/history-view.js";
import { resolveToolCallRenderer } from "../src/ToolCallBlocks/resolveRenderer.js";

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

function formatWith(messages: Record<string, string>) {
  return (descriptor: { id: string }, values?: Record<string, string | number>): string => {
    const template = messages[descriptor.id] ?? descriptor.id;
    return template.replace(/\{(\w+)\}/gu, (matched, key: string) =>
      values && key in values ? String(values[key]) : matched,
    );
  };
}

const zhFormat = formatWith(zhCN);
const enFormat = formatWith(enUS);

test("T-H14 共享工具身份：History 与历史名 ReadSessionContext 都映射到独立 history family", () => {
  assert.ok(ZCODE_KNOWN_TOOL_NAMES.includes("History"));
  assert.ok(ZCODE_KNOWN_TOOL_NAMES.includes("ReadSessionContext"));
  assert.equal(normalizeZCodeToolName("history"), "History");
  assert.equal(normalizeZCodeToolName("readsessioncontext"), "ReadSessionContext");
  assert.equal(getZCodeToolFamilyForName("History"), "history");
  assert.equal(getZCodeToolFamilyForName("ReadSessionContext"), "history");
  assert.equal(isZCodeToolFamily("History", "history"), true);
  assert.equal(isZCodeToolFamily("ReadSessionContext", "history"), true);
});

test("T-H14 resolveToolCallIdentity：新旧工具名均解析为 history family", () => {
  const historyIdentity = resolveToolCallIdentity({ toolName: "History" });
  assert.equal(historyIdentity.toolName, "History");
  assert.equal(historyIdentity.family, "history");
  const legacyIdentity = resolveToolCallIdentity({ toolName: "ReadSessionContext" });
  assert.equal(legacyIdentity.toolName, "ReadSessionContext");
  assert.equal(legacyIdentity.family, "history");
});

test("T-H14 resolveRenderer：history family 返回 History 专用卡片", () => {
  assert.equal(resolveToolCallRenderer(rendererContext("History")), HistoryToolCallBlock);
  assert.equal(
    resolveToolCallRenderer(rendererContext("ReadSessionContext")),
    HistoryToolCallBlock,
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

test("History 视图模型 list：条目 kind/summary、总数与截断续读", () => {
  const output = [
    "/sessions/sess_abc/messages/",
    "/sessions/sess_abc/messages/0001.user.md",
    "/sessions/sess_abc/messages/0002.assistant.md — 助手回复",
    "",
    "共 5 条，继续用 offset=2",
  ].join("\n");
  const view = buildHistoryCardView(
    { action: "list", param: { path: "/sessions/sess_abc/messages", limit: 3, offset: 0 } },
    output,
  );
  assert.equal(view.source, "history");
  assert.equal(view.action, "list");
  assert.deepEqual(view.summary, { kind: "path", path: "/sessions/sess_abc/messages" });
  assert.equal(view.truncated, true);
  assert.equal(view.nextOffset, 2);
  assert.equal(view.totalCount, 5);
  assert.equal(view.result.kind, "list");
  if (view.result.kind !== "list") return;
  assert.equal(view.result.totalCount, 5);
  assert.deepEqual(view.result.entries, [
    { path: "/sessions/sess_abc/messages", name: "messages", kind: "directory" },
    { path: "/sessions/sess_abc/messages/0001.user.md", name: "0001.user.md", kind: "file" },
    {
      path: "/sessions/sess_abc/messages/0002.assistant.md",
      name: "0002.assistant.md",
      kind: "file",
      summary: "助手回复",
    },
  ]);
  const display = buildHistoryDisplay(view, zhFormat);
  assert.equal(display.kind, "rows");
  if (display.kind !== "rows") return;
  assert.equal(display.rows[0]?.kind, "section");
  assert.equal(display.rows[1]?.kind, "entry");
  if (display.rows[1]?.kind === "entry") {
    assert.equal(display.rows[1].directory, true);
    assert.equal(display.rows[1].displayPath, "/sessions/sess_abc/messages/");
  }
  const summary = buildHistorySummaryDisplay(view, zhFormat, "fallback");
  assert.deepEqual(summary, { primaryText: "/sessions/sess_abc/messages", primaryMono: true });
});

test("History 视图模型 read：行号范围、正文与截断续读提示", () => {
  const output = [
    "History read /self/messages/0001.user.md (lines 1-2 of 10)",
    "1\t第一行",
    "2\t第二行",
    "",
    "共 10 行，继续用 offset=3",
  ].join("\n");
  const view = buildHistoryCardView(
    { action: "read", param: { path: "/self/messages/0001.user.md", offset: 1, limit: 2 } },
    output,
  );
  assert.equal(view.action, "read");
  assert.equal(view.truncated, true);
  assert.equal(view.nextOffset, 3);
  assert.equal(view.totalCount, 10);
  assert.deepEqual(view.summary, { kind: "path", path: "/self/messages/0001.user.md" });
  assert.equal(view.result.kind, "read");
  if (view.result.kind !== "read") return;
  assert.equal(view.result.path, "/self/messages/0001.user.md");
  assert.equal(view.result.startLine, 1);
  assert.equal(view.result.endLine, 2);
  assert.equal(view.result.totalLines, 10);
  assert.deepEqual(view.result.lines, [
    { lineNumber: 1, text: "第一行" },
    { lineNumber: 2, text: "第二行" },
  ]);
  assert.equal(buildTruncatedLabel(view, zhFormat), "已截断，可从 offset=3 续读");
  assert.equal(buildTruncatedLabel(view, enFormat), "Truncated — continue from offset 3");
  const display = buildHistoryDisplay(view, zhFormat);
  assert.equal(display.kind, "rows");
  if (display.kind !== "rows") return;
  assert.equal(display.rows[0]?.kind, "section");
  if (display.rows[0]?.kind === "section") {
    assert.equal(display.rows[0].text, "第 1–2 行 / 共 10 行");
  }
  assert.deepEqual(display.rows[1], {
    kind: "line",
    lineNumber: 1,
    text: "第一行",
    context: false,
  });
});

test("History 视图模型 glob：路径列表", () => {
  const view = buildHistoryCardView(
    { action: "glob", param: { pattern: "**/*.md", path: "/sessions/sess_abc" } },
    "/sessions/sess_abc/meta.md\n/sessions/sess_abc/messages/0001.user.md",
  );
  assert.equal(view.action, "glob");
  assert.deepEqual(view.summary, {
    kind: "glob",
    pattern: "**/*.md",
    path: "/sessions/sess_abc",
  });
  assert.equal(view.truncated, false);
  assert.deepEqual(view.result, {
    kind: "glob",
    paths: ["/sessions/sess_abc/meta.md", "/sessions/sess_abc/messages/0001.user.md"],
    totalCount: 2,
  });
  assert.deepEqual(buildHistorySummaryDisplay(view, zhFormat, "fallback"), {
    primaryText: "**/*.md",
    primaryMono: true,
    secondaryPath: "/sessions/sess_abc",
  });
  const display = buildHistoryDisplay(view, zhFormat);
  assert.equal(display.kind, "rows");
  if (display.kind !== "rows") return;
  assert.deepEqual(display.rows[1], { kind: "path", path: "/sessions/sess_abc/meta.md" });
});

test("History 视图模型 glob：必填 pattern 进入摘要，默认 base path 为 /", () => {
  const textView = buildHistoryCardView(
    { action: "glob", param: { pattern: "**/*.md" } },
    "/a/1.md\n/a/2.md\n\n共 2 条，继续用 offset=2",
  );
  assert.deepEqual(textView.summary, { kind: "glob", pattern: "**/*.md", path: "/" });
  assert.equal(textView.truncated, true);
  assert.equal(textView.nextOffset, 2);
  assert.equal(textView.totalCount, 2);
  assert.deepEqual(buildHistorySummaryDisplay(textView, zhFormat, "fallback"), {
    primaryText: "**/*.md",
    primaryMono: true,
    secondaryPath: "/",
  });
  const display = buildHistoryDisplay(textView, zhFormat);
  assert.equal(display.kind, "rows");
  if (display.kind !== "rows") return;
  assert.deepEqual(display.rows[0], { kind: "section", text: "共 2 个路径" });
  assert.deepEqual(display.rows[1], { kind: "path", path: "/a/1.md" });

  const inferredView = buildHistoryCardView(
    { param: { pattern: "**/*.md" } },
    "/self/0001.user.md",
  );
  assert.equal(inferredView.action, "glob");
  assert.deepEqual(inferredView.summary, { kind: "glob", pattern: "**/*.md", path: "/" });

  const structuredView = buildHistoryCardView(
    { action: "glob", param: { pattern: "messages/*.md", path: "/self" } },
    {
      status: "success",
      action: "glob",
      source: "local",
      truncated: false,
      totalCount: 1,
      paths: ["/self/messages/0001.user.md"],
    },
  );
  assert.deepEqual(structuredView.summary, {
    kind: "glob",
    pattern: "messages/*.md",
    path: "/self",
  });
  assert.deepEqual(buildHistorySummaryDisplay(structuredView, enFormat, "fallback"), {
    primaryText: "messages/*.md",
    primaryMono: true,
    secondaryPath: "/self",
  });

  const missingPatternView = buildHistoryCardView(
    { action: "glob", param: { path: "/self" } },
    "/self/0001.user.md",
  );
  assert.deepEqual(missingPatternView.summary, { kind: "glob", path: "/self" });
  assert.deepEqual(buildHistorySummaryDisplay(missingPatternView, zhFormat, "查找文件"), {
    primaryText: "查找文件",
    primaryMono: false,
    secondaryPath: "/self",
  });
});

test("History 视图模型 grep：按文件分组、行号/上下文与摘要限定路径", () => {
  const output = [
    "/sessions/sess_abc/messages/0001.user.md-1- before line",
    "/sessions/sess_abc/messages/0001.user.md:2: magic hit",
    "/sessions/sess_abc/messages/0001.user.md-3- after line",
    "/sessions/sess_abc/messages/0002.assistant.md:5: another magic",
    "",
    "共 2 条，继续用 offset=1",
  ].join("\n");
  const view = buildHistoryCardView(
    {
      action: "grep",
      param: { pattern: "magic", path: "/sessions/sess_abc", glob: "**/*.md" },
    },
    output,
  );
  assert.equal(view.action, "grep");
  assert.deepEqual(view.summary, {
    kind: "grep",
    pattern: "magic",
    path: "/sessions/sess_abc",
    glob: "**/*.md",
  });
  assert.equal(view.truncated, true);
  assert.equal(view.nextOffset, 1);
  assert.equal(view.totalCount, 2);
  assert.equal(view.result.kind, "grep");
  if (view.result.kind !== "grep" || view.result.mode !== "content") {
    assert.fail("expected grep content result");
  }
  assert.deepEqual(view.result.groups, [
    {
      path: "/sessions/sess_abc/messages/0001.user.md",
      lines: [
        { kind: "context", lineNumber: 1, text: "before line" },
        { kind: "match", lineNumber: 2, text: "magic hit" },
        { kind: "context", lineNumber: 3, text: "after line" },
      ],
    },
    {
      path: "/sessions/sess_abc/messages/0002.assistant.md",
      lines: [{ kind: "match", lineNumber: 5, text: "another magic" }],
    },
  ]);
  const summary = buildHistorySummaryDisplay(view, zhFormat, "fallback");
  assert.deepEqual(summary, {
    primaryText: "magic",
    primaryMono: true,
    secondaryPath: "/sessions/sess_abc",
    secondaryGlobLabel: "限定 **/*.md",
  });
  const display = buildHistoryDisplay(view, zhFormat);
  assert.equal(display.kind, "rows");
  if (display.kind !== "rows") return;
  assert.equal(display.rows[0]?.kind, "section");
  if (display.rows[0]?.kind === "section") {
    assert.equal(display.rows[0].text, "/sessions/sess_abc/messages/0001.user.md");
    assert.equal(display.rows[0].countLabel, "1 处匹配");
  }
  assert.deepEqual(display.rows[2], {
    kind: "line",
    lineNumber: 2,
    text: "magic hit",
    context: false,
  });
});

test("History 视图模型 grep count（结构化输出）：计数与截断", () => {
  const view = buildHistoryCardView(
    {
      action: "grep",
      param: { pattern: "magic", path: "/sessions/sess_abc", output_mode: "count" },
    },
    {
      status: "success",
      action: "grep",
      source: "local",
      truncated: true,
      nextOffset: 2,
      totalCount: 3,
      files: [
        "/sessions/sess_abc/messages/0001.user.md:2",
        "/sessions/sess_abc/messages/0002.assistant.md:1",
      ],
    },
  );
  assert.equal(view.action, "grep");
  assert.equal(view.truncated, true);
  assert.equal(view.nextOffset, 2);
  assert.equal(view.totalCount, 3);
  assert.deepEqual(view.result, {
    kind: "grep",
    mode: "count",
    items: [
      { path: "/sessions/sess_abc/messages/0001.user.md", count: 2 },
      { path: "/sessions/sess_abc/messages/0002.assistant.md", count: 1 },
    ],
    totalCount: 3,
  });
});

test("History 视图模型失败状态：输出级 not_found 携带原因", () => {
  const view = buildHistoryCardView(
    { action: "read", param: { path: "/sessions/sess_missing/meta.md" } },
    "History read not found: Session sess_missing was not found.",
  );
  assert.equal(view.action, "read");
  assert.equal(view.status, "not_found");
  assert.equal(view.error, "Session sess_missing was not found.");
  assert.deepEqual(view.result, {
    kind: "text",
    text: "Session sess_missing was not found.",
  });
});

test("旧 ReadSessionContext 适配：对象输入 + 字符串输出，摘要为「会话 · 关键词」", () => {
  const view = resolveHistoryCardView({
    toolName: "ReadSessionContext",
    input: { sessionId: "sess_abc", query: "magic context" },
    output: "[1] user msg_1\nhello\n\n---\n\n[2] assistant msg_2\nworld",
  });
  assert.equal(view.source, "legacy-read-session-context");
  assert.equal(view.action, "grep");
  assert.deepEqual(view.summary, {
    kind: "session",
    sessionId: "sess_abc",
    query: "magic context",
  });
  assert.deepEqual(view.result, {
    kind: "legacy",
    text: "[1] user msg_1\nhello\n\n---\n\n[2] assistant msg_2\nworld",
  });
  assert.equal(
    buildHistorySummaryDisplay(view, zhFormat, "fallback").primaryText,
    "会话 sess_abc · 关键词 magic context",
  );
  assert.equal(
    buildHistorySummaryDisplay(view, enFormat, "fallback").primaryText,
    "Session sess_abc · keywords magic context",
  );
  const display = buildHistoryDisplay(view, zhFormat);
  assert.equal(display.kind, "text");
  if (display.kind === "text") {
    assert.match(display.text, /\[1\] user msg_1/);
  }
});

test("旧 ReadSessionContext 适配：字符串输入（纯关键词与 JSON）与 {content:[…]} 输出", () => {
  const plainQuery = resolveHistoryCardView({
    toolName: "ReadSessionContext",
    input: "magic context",
    output: {
      content: [
        { type: "text", text: "[1] user msg_1\nhello" },
        { type: "text", text: "[2] assistant msg_2" },
      ],
    },
  });
  assert.deepEqual(plainQuery.summary, { kind: "session", query: "magic context" });
  assert.deepEqual(plainQuery.result, {
    kind: "legacy",
    text: "[1] user msg_1\nhello\n[2] assistant msg_2",
  });
  assert.equal(
    buildHistorySummaryDisplay(plainQuery, zhFormat, "fallback").primaryText,
    "关键词 magic context",
  );
  const jsonInput = resolveHistoryCardView({
    toolName: "ReadSessionContext",
    kind: "ReadSessionContext",
    input: JSON.stringify({ sessionId: "sess_abc", query: "magic context" }),
    output: { content: ["[1] user msg_1\nhello", "[2] assistant msg_2"] },
  });
  assert.deepEqual(jsonInput.summary, {
    kind: "session",
    sessionId: "sess_abc",
    query: "magic context",
  });
  assert.deepEqual(jsonInput.result, {
    kind: "legacy",
    text: "[1] user msg_1\nhello\n[2] assistant msg_2",
  });
});

test("旧 ReadSessionContext 适配：strategy=handoff 摘要为「会话 · 最近消息」", () => {
  const view = resolveHistoryCardView({
    toolName: "ReadSessionContext",
    input: { sessionId: "sess_abc", strategy: "handoff" },
    output: "[5] user msg_5\nrecent message",
  });
  assert.equal(view.source, "legacy-read-session-context");
  assert.equal(view.action, "read");
  assert.deepEqual(view.summary, {
    kind: "session",
    sessionId: "sess_abc",
    strategy: "handoff",
  });
  assert.deepEqual(view.result, { kind: "legacy", text: "[5] user msg_5\nrecent message" });
  assert.equal(
    buildHistorySummaryDisplay(view, zhFormat, "fallback").primaryText,
    "会话 sess_abc · 最近消息",
  );
});

test("i18n：History 卡片文案双语言齐全，旧 sessionContext 键已删除", () => {
  const historyKeys = Object.keys(zhCN).filter((key) => key.startsWith("chat.toolCall.history."));
  assert.ok(historyKeys.length > 0);
  for (const key of historyKeys) {
    assert.ok(key in enUS, `en-US 缺少 ${key}`);
  }
  assert.ok("chat.toolCall.kind.history" in zhCN);
  assert.ok("chat.toolCall.kind.history" in enUS);
  for (const locale of [zhCN, enUS]) {
    assert.equal(
      Object.keys(locale).some((key) => key.startsWith("chat.toolCall.sessionContext.")),
      false,
    );
    assert.equal("chat.toolCall.kind.sessionContext" in locale, false);
  }
  assert.equal(zhCN["chat.toolCall.history.truncated"], "已截断，可从 offset={offset} 续读");
});

test("History 视图模型 grep：上下文行正文含「: 」不误判为匹配行", () => {
  const plain = [
    "/sessions/sess_abc/messages/0001.user.md- created: 2026-01-01",
    "/sessions/sess_abc/messages/0001.user.md: magic hit",
    "/sessions/sess_abc/messages/0001.user.md- note: done",
  ].join("\n");
  const plainView = buildHistoryCardView(
    { action: "grep", param: { pattern: "magic", "-n": false } },
    plain,
  );
  assert.equal(plainView.result.kind, "grep");
  if (plainView.result.kind !== "grep" || plainView.result.mode !== "content") {
    assert.fail("expected grep content result");
  }
  assert.deepEqual(plainView.result.groups, [
    {
      path: "/sessions/sess_abc/messages/0001.user.md",
      lines: [
        { kind: "context", text: "created: 2026-01-01" },
        { kind: "match", text: "magic hit" },
        { kind: "context", text: "note: done" },
      ],
    },
  ]);

  const numbered = [
    "/sessions/sess_abc/messages/0001.user.md-1- foo:12: bar",
    "/sessions/sess_abc/messages/0001.user.md:2: magic hit",
    "/sessions/sess_abc/messages/0001.user.md-3- note: 5: done",
  ].join("\n");
  const numberedView = buildHistoryCardView(
    { action: "grep", param: { pattern: "magic" } },
    numbered,
  );
  assert.equal(numberedView.result.kind, "grep");
  if (numberedView.result.kind !== "grep" || numberedView.result.mode !== "content") {
    assert.fail("expected grep content result");
  }
  assert.deepEqual(numberedView.result.groups, [
    {
      path: "/sessions/sess_abc/messages/0001.user.md",
      lines: [
        { kind: "context", lineNumber: 1, text: "foo:12: bar" },
        { kind: "match", lineNumber: 2, text: "magic hit" },
        { kind: "context", lineNumber: 3, text: "note: 5: done" },
      ],
    },
  ]);
});

test("History 视图模型：offset>0 的非截断尾页 totalCount 不误用本页条数", () => {
  const listView = buildHistoryCardView(
    { action: "list", param: { path: "/sessions", offset: 2, limit: 2 } },
    "/sessions/sess_c/meta.md",
  );
  assert.equal(listView.totalCount, 3);
  assert.equal(listView.result.kind, "list");
  if (listView.result.kind !== "list") return;
  assert.equal(listView.result.totalCount, 3);
  const listDisplay = buildHistoryDisplay(listView, zhFormat);
  assert.equal(listDisplay.kind, "rows");
  if (listDisplay.kind !== "rows") return;
  assert.equal(listDisplay.rows[0]?.kind, "section");
  if (listDisplay.rows[0]?.kind === "section") {
    assert.equal(listDisplay.rows[0].text, "共 3 个条目");
  }

  const globView = buildHistoryCardView(
    { action: "glob", param: { pattern: "**/*.md", offset: 2, limit: 2 } },
    "/sessions/sess_c/meta.md",
  );
  assert.equal(globView.totalCount, 3);
  assert.equal(globView.result.kind, "glob");
  if (globView.result.kind !== "glob") return;
  assert.equal(globView.result.totalCount, 3);
  const globDisplay = buildHistoryDisplay(globView, zhFormat);
  assert.equal(globDisplay.kind, "rows");
  if (globDisplay.kind !== "rows") return;
  assert.equal(globDisplay.rows[0]?.kind, "section");
  if (globDisplay.rows[0]?.kind === "section") {
    assert.equal(globDisplay.rows[0].text, "共 3 个路径");
  }

  const countView = buildHistoryCardView(
    {
      action: "grep",
      param: { pattern: "magic", output_mode: "count", offset: 2, limit: 2 },
    },
    "/sessions/sess_c/meta.md:2",
  );
  assert.equal(countView.totalCount, 3);
  assert.equal(countView.result.kind, "grep");
  if (countView.result.kind !== "grep" || countView.result.mode !== "count") {
    assert.fail("expected grep count result");
  }
  assert.equal(countView.result.totalCount, 3);
  const countDisplay = buildHistoryDisplay(countView, zhFormat);
  assert.equal(countDisplay.kind, "rows");
  if (countDisplay.kind !== "rows") return;
  assert.equal(countDisplay.rows[0]?.kind, "section");
  if (countDisplay.rows[0]?.kind === "section") {
    assert.equal(countDisplay.rows[0].text, "共 3 个文件");
  }

  const filesView = buildHistoryCardView(
    {
      action: "grep",
      param: { pattern: "magic", output_mode: "files_with_matches", offset: 2, limit: 2 },
    },
    "/sessions/sess_c/meta.md",
  );
  assert.equal(filesView.totalCount, 3);
  assert.equal(filesView.result.kind, "grep");
  if (filesView.result.kind !== "grep" || filesView.result.mode !== "files") {
    assert.fail("expected grep files result");
  }
  assert.equal(filesView.result.totalCount, 3);
  const filesDisplay = buildHistoryDisplay(filesView, zhFormat);
  assert.equal(filesDisplay.kind, "rows");
  if (filesDisplay.kind !== "rows") return;
  assert.equal(filesDisplay.rows[0]?.kind, "section");
  if (filesDisplay.rows[0]?.kind === "section") {
    assert.equal(filesDisplay.rows[0].text, "共 3 个文件");
  }

  const truncatedView = buildHistoryCardView(
    { action: "glob", param: { pattern: "**/*.md", offset: 2, limit: 2 } },
    "/sessions/sess_c/meta.md\n/sessions/sess_d/meta.md\n\n共 5 条，继续用 offset=4",
  );
  assert.equal(truncatedView.truncated, true);
  assert.equal(truncatedView.totalCount, 5);
  assert.equal(truncatedView.result.kind, "glob");
  if (truncatedView.result.kind !== "glob") return;
  assert.equal(truncatedView.result.totalCount, 5);
});
