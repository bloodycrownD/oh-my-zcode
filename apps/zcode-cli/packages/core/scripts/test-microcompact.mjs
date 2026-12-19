#!/usr/bin/env node
/**
 * 本地微压缩（local microcompact）回归。
 *
 * 移植自上游 core/tests/microcompact.test.ts（vitest → node:test），覆盖：
 *   - runtime-entry token 估算计入 reasoning；
 *   - token 压力与空闲阈值两种触发；
 *   - 保留最近工具结果组、媒体结果不清空、错误结果默认保留；
 *   - runtime entry 级微压缩保留附件元数据且不改写输入条目。
 */

import assert from "node:assert/strict";
import { test } from "node:test";

const { MicrocompactTrigger } = await import("@zcode/contracts");
const { maybeLocalMicrocompactMessages } = await import("../src/compact/index.js");
const {
  estimateRuntimeEntryTokens,
  getTrailingRuntimeUserEntries,
  maybeLocalMicrocompactRuntimeEntries,
} = await import("../src/runtime/helpers/compact.js");

test("counts reasoning consistently in runtime-entry estimates", () => {
  assert.equal(
    estimateRuntimeEntryTokens([
      {
        message: {
          role: "assistant",
          content: [{ type: "reasoning", text: "r".repeat(40) }],
        },
      },
    ]),
    14,
  );
});

test("uses reasoning pressure when deciding whether to clear old tool results", () => {
  const result = maybeLocalMicrocompactMessages({
    config: {
      enabled: true,
      keepRecentToolResults: 1,
      minTokenSavings: 1,
      thresholdTokens: 500,
    },
    messages: [
      {
        role: "assistant",
        content: [{ type: "reasoning", text: "r".repeat(2_000) }],
        toolCalls: [{ id: "read-old", name: "Read", input: {} }],
      },
      {
        role: "tool",
        content: "old result ".repeat(10),
        toolCallId: "read-old",
        toolName: "Read",
      },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "read-latest", name: "Read", input: {} }],
      },
      {
        role: "tool",
        content: "latest result ".repeat(10),
        toolCallId: "read-latest",
        toolName: "Read",
      },
    ],
  });

  assert.equal(result.payload.clearedToolCallIds[0], "read-old");
  assert.equal(result.payload.keptToolCallIds[0], "read-latest");
  assert.equal(result.payload.trigger, MicrocompactTrigger.TokenPressure);
});

test("clears old tool results by token pressure by default", () => {
  const result = maybeLocalMicrocompactMessages({
    config: {
      keepRecentToolResults: 1,
      minTokenSavings: 1,
      thresholdTokens: 1,
    },
    messages: [
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "read-old", name: "Read", input: {} }],
      },
      {
        role: "tool",
        content: "old-read-token ".repeat(120),
        toolCallId: "read-old",
        toolName: "Read",
      },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "read-latest", name: "Read", input: {} }],
      },
      {
        role: "tool",
        content: "latest-read-token ".repeat(40),
        toolCallId: "read-latest",
        toolName: "Read",
      },
    ],
  });

  assert.equal(result.payload.clearedToolCallIds[0], "read-old");
  assert.equal(result.payload.keptToolCallIds[0], "read-latest");
  assert.equal(result.payload.trigger, MicrocompactTrigger.TokenPressure);
  assert.equal(String(result.messages[1]?.content), "[Old tool result content cleared]");
  assert.match(String(result.messages[3]?.content), /latest-read-token/);
});

test("clears old tool results after the idle threshold by default", () => {
  const result = maybeLocalMicrocompactMessages({
    config: {
      idleThresholdMinutes: 60,
      keepRecentToolResults: 1,
      minTokenSavings: 1,
      thresholdTokens: 999_999,
    },
    lastAssistantCompletedAtMs: 0,
    messages: [
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "read-old", name: "Read", input: {} }],
      },
      {
        role: "tool",
        content: "old-read-token ".repeat(120),
        toolCallId: "read-old",
        toolName: "Read",
      },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "read-latest", name: "Read", input: {} }],
      },
      {
        role: "tool",
        content: "latest-read-token ".repeat(40),
        toolCallId: "read-latest",
        toolName: "Read",
      },
    ],
    nowMs: 61 * 60_000,
  });

  assert.equal(result.payload.clearedToolCallIds[0], "read-old");
  assert.equal(result.payload.keptToolCallIds[0], "read-latest");
  assert.equal(result.payload.trigger, MicrocompactTrigger.TimeBased);
  assert.equal(String(result.messages[1]?.content), "[Old tool result content cleared]");
  assert.match(String(result.messages[3]?.content), /latest-read-token/);
});

test("does not clear tool results below the token-pressure threshold", () => {
  const result = maybeLocalMicrocompactMessages({
    config: {
      enabled: true,
      keepRecentToolResults: 1,
      minTokenSavings: 1,
      thresholdTokens: 999_999,
    },
    messages: [
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "read-old", name: "Read", input: {} }],
      },
      {
        role: "tool",
        content: "old-read-token ".repeat(120),
        toolCallId: "read-old",
        toolName: "Read",
      },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "read-latest", name: "Read", input: {} }],
      },
      {
        role: "tool",
        content: "latest-read-token ".repeat(40),
        toolCallId: "read-latest",
        toolName: "Read",
      },
    ],
  });

  assert.equal(result.payload, undefined);
  assert.equal(result.decision.reason, "not_triggered");
  assert.match(String(result.messages[1]?.content), /old-read-token/);
  assert.match(String(result.messages[3]?.content), /latest-read-token/);
});

test("uses the provider-visible cleared marker and keeps the latest tool-result group", () => {
  const result = maybeLocalMicrocompactMessages({
    config: {
      enabled: true,
      keepRecentToolResults: 1,
      minTokenSavings: 1,
      thresholdTokens: 1,
    },
    messages: [
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "read-old", name: "Read", input: {} }],
      },
      {
        role: "tool",
        content: "old-read-token ".repeat(120),
        toolCallId: "read-old",
        toolName: "Read",
      },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "read-latest-a", name: "Read", input: {} },
          { id: "read-latest-b", name: "Read", input: {} },
        ],
      },
      {
        role: "tool",
        content: "latest-a-token ".repeat(40),
        toolCallId: "read-latest-a",
        toolName: "Read",
      },
      {
        role: "tool",
        content: "latest-b-token ".repeat(40),
        toolCallId: "read-latest-b",
        toolName: "Read",
      },
    ],
  });

  assert.deepEqual(result.payload.clearedToolCallIds, ["read-old"]);
  assert.deepEqual(result.payload.keptToolCallIds, ["read-latest-a", "read-latest-b"]);
  assert.equal(result.payload.trigger, MicrocompactTrigger.TokenPressure);
  assert.equal(String(result.messages[1]?.content), "[Old tool result content cleared]");
  assert.match(String(result.messages[3]?.content), /latest-a-token/);
  assert.match(String(result.messages[4]?.content), /latest-b-token/);
});

test("does not clear image, video, or file tool result content", () => {
  const mediaContent = [
    { type: "text", text: "old media result" },
    {
      type: "image",
      mediaType: "image/png",
      dataUrl: "data:image/png;base64,aW1hZ2U=",
    },
    {
      type: "video",
      mediaType: "video/mp4",
      dataUrl: "data:video/mp4;base64,dmlkZW8=",
    },
    {
      type: "file",
      mediaType: "application/pdf",
      dataUrl: "data:application/pdf;base64,cGRm",
    },
  ];
  const result = maybeLocalMicrocompactMessages({
    config: {
      enabled: true,
      keepRecentToolResults: 1,
      minTokenSavings: 1,
      thresholdTokens: 1,
    },
    messages: [
      {
        role: "tool",
        content: mediaContent,
        toolCallId: "media-old",
        toolName: "Read",
      },
      {
        role: "tool",
        content: "latest-output ".repeat(120),
        toolCallId: "latest",
        toolName: "Read",
      },
    ],
  });

  assert.equal(result.payload, undefined);
  assert.equal(result.decision.reason, "nothing_to_clear");
  assert.deepEqual(result.messages[0]?.content, mediaContent);
});

test("keeps error results by default", () => {
  const result = maybeLocalMicrocompactMessages({
    config: {
      enabled: true,
      keepRecentToolResults: 1,
      minTokenSavings: 1,
      thresholdTokens: 1,
    },
    messages: [
      {
        role: "tool",
        content: "error-output ".repeat(120),
        isError: true,
        toolCallId: "bash-error",
        toolName: "Bash",
      },
      {
        role: "tool",
        content: "success-output ".repeat(120),
        toolCallId: "bash-success",
        toolName: "Bash",
      },
    ],
  });

  assert.equal(result.payload, undefined);
  assert.equal(result.decision.reason, "nothing_to_clear");
  assert.match(String(result.messages[0]?.content), /error-output/);
});

test("reuses readonly runtime entries when microcompact does not apply", () => {
  const entries = [
    {
      message: {
        role: "user",
        content: "prompt below the microcompact threshold",
      },
    },
  ];

  const result = maybeLocalMicrocompactRuntimeEntries({
    config: {
      enabled: true,
      minTokenSavings: 1,
      thresholdTokens: 999_999,
    },
    entries,
  });

  assert.equal(result.payload, undefined);
  assert.equal(result.entries, entries);
});

test("keeps runtime attachment metadata while clearing old tool results", () => {
  const latestTokens = {
    input: 100,
    output: 20,
    reasoning: 0,
    cache: { read: 0, write: 0 },
    total: 120,
  };
  const entries = [
    {
      kind: "attachment",
      content: "style body",
      metadata: { source: "output_style" },
    },
    {
      message: {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "read-old", name: "Read", input: {} }],
      },
    },
    {
      message: {
        role: "tool",
        content: "old-read-token ".repeat(120),
        toolCallId: "read-old",
        toolName: "Read",
      },
    },
    {
      message: {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "read-latest", name: "Read", input: {} }],
      },
      tokens: latestTokens,
    },
    {
      message: {
        role: "tool",
        content: "latest-read-token ".repeat(40),
        toolCallId: "read-latest",
        toolName: "Read",
      },
    },
  ];
  const originalEntries = structuredClone(entries);
  const result = maybeLocalMicrocompactRuntimeEntries({
    config: {
      enabled: true,
      keepRecentToolResults: 1,
      minTokenSavings: 1,
      thresholdTokens: 1,
    },
    entries,
  });

  assert.deepEqual(result.payload.clearedToolCallIds, ["read-old"]);
  assert.deepEqual(result.payload.keptToolCallIds, ["read-latest"]);
  assert.equal(result.payload.trigger, MicrocompactTrigger.TokenPressure);
  assert.deepEqual(result.entries[0], {
    kind: "attachment",
    content: "style body",
    metadata: { source: "output_style" },
  });
  assert.equal(result.entries[2]?.message.role, "tool");
  assert.equal(result.entries[2]?.message.toolCallId, "read-old");
  assert.equal(result.entries[2]?.message.toolName, "Read");
  assert.equal(String(result.entries[2]?.message.content), "[Old tool result content cleared]");
  assert.deepEqual(entries, originalEntries);
  assert.equal(result.entries[0], entries[0]);
  assert.equal(result.entries[1], entries[1]);
  assert.notEqual(result.entries[2], entries[2]);
  assert.equal(result.entries[3], entries[3]);
  assert.equal(result.entries[4], entries[4]);
  assert.deepEqual(result.entries[3]?.tokens, latestTokens);
});

test("handles trailing runtime attachments as user-like entries", () => {
  const result = getTrailingRuntimeUserEntries([
    {
      message: {
        role: "assistant",
        content: "previous answer",
      },
    },
    {
      kind: "attachment",
      content: "<task-notification />",
      metadata: { source: "task_status" },
    },
  ]);

  assert.equal(result.length, 1);
  assert.equal(result[0]?.kind, "attachment");
  assert.equal(result[0]?.content, "<task-notification />");
  assert.deepEqual(result[0]?.metadata, { source: "task_status" });
});
