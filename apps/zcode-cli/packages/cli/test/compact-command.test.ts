/**
 * `/compact` 命令面回归（上游 `.reference/ZCode/.../cli/tests/cli.unit.test.ts`
 * 中三条 compact 断言的 node:test 移植）。
 *
 * 上游把 `/compact` 作为 CLI 已知命令：
 *   - parseSlashCommand 识别 `compact`；
 *   - `/help` 输出包含 `/compact [instructions]`；
 *   - command-center 把它以 `/compact ...` 原文交给当前 app 的 submitPrompt。
 *
 * 运行：`node --import tsx --test test/compact-command.test.ts`
 */

import assert from "node:assert/strict";
import test from "node:test";
import { createCommandCenter, parseSlashCommand } from "../src/command-center.js";

test("parses /compact as a built-in slash command", () => {
  assert.deepEqual(parseSlashCommand("/compact keep files"), {
    args: "keep files",
    name: "compact",
    rawName: "compact",
    type: "known",
  });
});

test("/help lists /compact [instructions]", async () => {
  const submitPrompt = createCommandCenter({
    getApp: async () => {
      throw new Error("app should not be requested");
    },
    getMode: () => "build",
    resumeApp: async () => {
      throw new Error("resume should not run");
    },
  });

  const allCommands = await submitPrompt("/help", {
    abortSignal: new AbortController().signal,
  });
  assert.equal(allCommands.mode, "build");
  assert.match(allCommands.response, /Slash commands:/);
  assert.match(allCommands.response, /\/compact \[instructions\]/);
});

test("command center dispatches compact through the active app", async () => {
  let submitted = "";
  const submitPrompt = createCommandCenter({
    getApp: async () =>
      ({
        sessionId: "sess_active",
        traceId: "trace-active",
        resume: async () => {
          throw new Error("resume should not run");
        },
        submitPrompt: async (prompt: string) => {
          submitted = prompt;
          return {
            response: "Compacted",
            traceId: "trace-compact",
          };
        },
      }) as never,
    getMode: () => "build",
    resumeApp: async () => {
      throw new Error("resume should not run");
    },
  });

  const result = await submitPrompt("/compact keep recent edits", {
    abortSignal: new AbortController().signal,
  });

  assert.equal(submitted, "/compact keep recent edits");
  assert.equal(result.response, "Compacted");
  assert.equal(result.traceId, "trace-compact");
});
