#!/usr/bin/env node
/**
 * 自动压缩策略（auto compact policy）回归。
 *
 * 移植自上游 core/tests/compact-policy.test.ts（vitest → node:test），覆盖：
 *   - token 估算计入 reasoning；
 *   - 输出预留（output reserve）、有效窗口与阈值换算；
 *   - provider usage override 与阈值判定；
 *   - 正常请求/模型步输出上限的 preflight cap。
 */

import assert from "node:assert/strict";
import { test } from "node:test";

const {
  estimateMessageTokens,
  getAutoCompactOutputReserveTokens,
  getAutoCompactThreshold,
  getEffectiveContextWindowSize,
  shouldAutoCompact,
} = await import("../src/compact/index.js");
const { resolveModelStepMaxOutputTokens, resolveNormalRequestMaxOutputTokens } =
  await import("../src/runtime/methods/model-token-limits.js");

const ENOUGH_MESSAGES = [
  { role: "user", content: "old context" },
  { role: "assistant", content: "old answer" },
];

test("counts reasoning blocks in the local fallback estimate", () => {
  assert.equal(
    estimateMessageTokens([
      {
        role: "assistant",
        content: [{ type: "reasoning", text: "r".repeat(40) }],
      },
    ]),
    14,
  );
  assert.equal(
    estimateMessageTokens([
      {
        role: "assistant",
        content: [
          { type: "text", text: "text" },
          { type: "reasoning", text: "think" },
        ],
      },
    ]),
    4,
  );
});

test("uses reasoning-inclusive fallback only when provider usage is unavailable", () => {
  const messages = [
    { role: "user", content: "u" },
    {
      role: "assistant",
      content: [{ type: "reasoning", text: "r".repeat(4_000) }],
    },
  ];
  const config = {
    bufferTokens: 1_000,
    contextWindow: 3_000,
    maxOutputTokens: 1_000,
    modelContextBudgetStrategy: "preflight-v1",
  };

  const estimated = shouldAutoCompact({ config, messages });
  assert.equal(estimated.estimatedTokenCount, 1_335);
  assert.equal(estimated.reason, "above_threshold");
  assert.equal(estimated.shouldCompact, true);
  assert.equal(estimated.tokenCount, 1_335);
  assert.equal(estimated.tokenSource, "estimate");

  const provider = shouldAutoCompact({
    config,
    messages,
    tokenOverride: { source: "provider_usage", tokenCount: 999 },
  });
  assert.equal(provider.estimatedTokenCount, 1_335);
  assert.equal(provider.reason, "below_threshold");
  assert.equal(provider.shouldCompact, false);
  assert.equal(provider.tokenCount, 999);
  assert.equal(provider.tokenSource, "provider_usage");
});

test("uses explicit output token reserve when it is below the compact cap", () => {
  const config = { contextWindow: 200_000, maxOutputTokens: 16_000 };
  assert.equal(getAutoCompactOutputReserveTokens(config), 16_000);
  assert.equal(getEffectiveContextWindowSize(config), 184_000);
  assert.equal(getAutoCompactThreshold(config), 171_000);
});

test("uses small effective output limits without raising them to the default", () => {
  const config = { contextWindow: 200_000, maxOutputTokens: 8_000 };
  assert.equal(getAutoCompactOutputReserveTokens(config), 8_000);
  assert.equal(getEffectiveContextWindowSize(config), 192_000);
  assert.equal(getAutoCompactThreshold(config), 179_000);
});

test("defaults to preflight-v1 when the effective output target is unknown", () => {
  const config = { contextWindow: 200_000 };
  assert.equal(getEffectiveContextWindowSize(config), 179_000);
  assert.equal(getAutoCompactThreshold(config), 166_000);
});

test("OTB06 兼容 legacy 输入也使用 21k reserve 和 94k threshold", () => {
  const config = {
    contextWindow: 128_000,
    maxOutputTokens: 64_000,
    modelContextBudgetStrategy: "legacy",
  };
  assert.equal(getAutoCompactOutputReserveTokens(config), 21_000);
  assert.equal(getEffectiveContextWindowSize(config), 107_000);
  assert.equal(getAutoCompactThreshold(config), 94_000);
});

test("OTB08 defaults to preflight-v1, preserves 21k, and removes the 95 percent threshold", () => {
  const config = { contextWindow: 128_000, maxOutputTokens: 64_000 };
  assert.equal(getAutoCompactOutputReserveTokens(config), 21_000);
  assert.equal(getEffectiveContextWindowSize(config), 107_000);
  assert.equal(getAutoCompactThreshold(config), 94_000);
  const decision = shouldAutoCompact({
    config,
    messages: ENOUGH_MESSAGES,
    tokenOverride: { source: "provider_usage", tokenCount: 94_000 },
  });
  assert.equal(decision.effectiveContextWindow, 107_000);
  assert.equal(decision.modelContextBudgetStrategy, "preflight-v1");
  assert.equal(decision.outputReserveTokens, 21_000);
  assert.equal(decision.shouldCompact, true);
  assert.equal(decision.threshold, 94_000);
  assert.equal(decision.thresholdPercent, 100);
});

test("keeps output reserves below 21k unchanged for preflight-v1", () => {
  const config = {
    contextWindow: 128_000,
    maxOutputTokens: 16_000,
    modelContextBudgetStrategy: "preflight-v1",
  };
  assert.equal(getAutoCompactOutputReserveTokens(config), 16_000);
  assert.equal(getEffectiveContextWindowSize(config), 112_000);
  assert.equal(getAutoCompactThreshold(config), 99_000);
});

test("兼容 legacy 输入仍以 preflight 阈值压缩并记录真实策略", () => {
  const config = {
    contextWindow: 128_000,
    maxOutputTokens: 32_000,
    modelContextBudgetStrategy: "legacy",
  };
  const below = shouldAutoCompact({
    config,
    messages: ENOUGH_MESSAGES,
    tokenOverride: { source: "provider_usage", tokenCount: 93_999 },
  });
  const above = shouldAutoCompact({
    config,
    messages: ENOUGH_MESSAGES,
    tokenOverride: { source: "provider_usage", tokenCount: 94_000 },
  });
  assert.equal(below.effectiveContextWindow, 107_000);
  assert.equal(below.outputReserveTokens, 21_000);
  assert.equal(below.reason, "below_threshold");
  assert.equal(below.threshold, 94_000);
  assert.equal(above.reason, "above_threshold");
  assert.equal(above.shouldCompact, true);
  assert.equal(above.thresholdPercent, 100);
  assert.equal(above.modelContextBudgetStrategy, "preflight-v1");
});

test("旧 percent override 不再改变统一算法", () => {
  assert.equal(
    getAutoCompactThreshold({
      contextWindow: 200_000,
      maxOutputTokens: 32_000,
      modelContextBudgetStrategy: "legacy",
      thresholdPercentOverride: 50,
    }),
    166_000,
  );
});

test("surfaces provider context usage as the token count truth source", () => {
  const decision = shouldAutoCompact({
    config: { contextWindow: 200_000, maxOutputTokens: 131_072 },
    messages: ENOUGH_MESSAGES,
    tokenOverride: {
      contextUsageTokenCount: 170_000,
      incrementalTokenCount: 1_000,
      source: "provider_usage",
      tokenCount: 171_000,
    },
  });
  assert.equal(decision.providerContextUsageTokenCount, 170_000);
  assert.equal(decision.providerIncrementalTokenCount, 1_000);
  assert.equal(decision.reason, "above_threshold");
  assert.equal(decision.shouldCompact, true);
  assert.equal(decision.tokenCount, 171_000);
});

test("normal request output target matrix", () => {
  for (const { modelLimit, expected } of [
    { expected: 32_000, modelLimit: undefined },
    { expected: 16_000, modelLimit: 16_000 },
    { expected: 64_000, modelLimit: 64_000 },
    { expected: 32_000, modelLimit: 0 },
    { expected: 32_000, modelLimit: -1 },
    { expected: 32_000, modelLimit: Number.NaN },
  ]) {
    assert.equal(
      resolveNormalRequestMaxOutputTokens({ modelMaxOutputTokens: modelLimit }),
      expected,
    );
  }
});

test("preflight-v1 model-step budget uses the positive available budget", () => {
  for (const { available, expected } of [
    { available: 62_999, expected: 62_999 },
    { available: 3_000, expected: 3_000 },
    { available: 2_999, expected: 2_999 },
    { available: 1, expected: 1 },
    { available: 0, expected: 64_000 },
    { available: -1, expected: 64_000 },
  ]) {
    assert.equal(
      resolveModelStepMaxOutputTokens({
        baselineMaxOutputTokens: 64_000,
        contextWindow: 128_000,
        estimatedCurrentUsage: 127_000 - available,
        modelContextBudgetStrategy: "preflight-v1",
      }),
      expected,
    );
  }
});

test("legacy 也应用 preflight cap，非法估算仍保留 baseline", () => {
  const common = { baselineMaxOutputTokens: 64_000, contextWindow: 128_000 };
  assert.equal(
    resolveModelStepMaxOutputTokens({
      ...common,
      estimatedCurrentUsage: 64_001,
      modelContextBudgetStrategy: "legacy",
    }),
    62_999,
  );
  assert.equal(
    resolveModelStepMaxOutputTokens({
      ...common,
      estimatedCurrentUsage: Number.NaN,
      modelContextBudgetStrategy: "preflight-v1",
    }),
    64_000,
  );
  assert.equal(
    resolveModelStepMaxOutputTokens({
      ...common,
      estimatedCurrentUsage: 64_001,
      modelContextBudgetStrategy: undefined,
    }),
    62_999,
  );
  assert.equal(
    resolveModelStepMaxOutputTokens({
      ...common,
      estimatedCurrentUsage: 116_000,
      modelContextBudgetStrategy: "preflight-v1",
    }),
    11_000,
  );
});
