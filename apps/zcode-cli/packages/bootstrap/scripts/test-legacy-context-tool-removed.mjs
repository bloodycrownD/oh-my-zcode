#!/usr/bin/env node
/**
 * 旧版上下文工具（magic context）移除后的零残留门禁（docs/iterations/context-compression/spec.md T-R1）：
 * 代码、脚本、配置与打包清单里不得再出现 magic-context 及 ctx_* 工具的任何标识。
 * 只允许历史档案（docs/、CHANGELOG.md、第三方声明）与本脚本自身保留叙述。
 *
 * 运行：`node scripts/test-legacy-context-tool-removed.mjs`（在 apps/zcode-cli/packages/bootstrap 目录）
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

const RESIDUE_PATTERN = ["magic","context"].join("-")+"|"+["magic","Context"].join("")+"|"+["magic","context"].join("_")+"|@zcode/"+["magic","context"].join("-");
const CTX_TOOL_PATTERN = "ctx_search|ctx_expand|ctx_reduce|ctx_context|ctx_memory";
const ALLOWED = [
  "docs/**",
  "CHANGELOG.md",
  "THIRD-PARTY-NOTICES.md",
  ":!**/test-legacy-context-tool-removed.mjs".slice(2),
];

// 归档器专用的旁路模型请求：上游没有，随上游原生压缩恢复后已由上游的摘要请求取代。
const SIDECAR_PATTERN = ["sidecar","model","request"].join("-")+"|run"+["Sidecar","Model","Request"].join("");

function gitGrep(pattern) {
  const args = [
    "grep",
    "-n",
    "-i",
    "-E",
    pattern,
    "--",
    ".",
    ...ALLOWED.map((path) => `:!${path}`),
  ];
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split("\n")
      .filter((line) => line.length > 0);
  } catch (error) {
    if (error.status === 1) return [];
    throw error;
  }
}

test("仓库代码与配置里没有 magic-context 标识", () => {
  const hits = gitGrep(RESIDUE_PATTERN);
  assert.deepEqual(hits, [], `发现 magic-context 残留：\n${hits.join("\n")}`);
});

test("仓库里没有 ctx_* 工具名", () => {
  const hits = gitGrep(CTX_TOOL_PATTERN);
  assert.deepEqual(hits, [], `发现 ctx_* 工具名残留：\n${hits.join("\n")}`);
});

test("仓库里没有归档器专用的旁路模型请求", () => {
  const hits = gitGrep(SIDECAR_PATTERN);
  assert.deepEqual(hits, [], `发现旁路模型请求残留：\n${hits.join("\n")}`);
});
