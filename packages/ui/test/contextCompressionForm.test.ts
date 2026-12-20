import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CONTEXT_COMPRESSION_DEFAULTS,
  contextCompressionFromForm,
  contextCompressionToForm,
  thresholdToTokens,
  type ContextCompressionForm,
} from "../src/settings/contextCompressionForm.js";

function form(patch: Partial<ContextCompressionForm> = {}): ContextCompressionForm {
  return { ...contextCompressionToForm(undefined), ...patch };
}

test("缺省配置映射为默认表单", () => {
  const draft = contextCompressionToForm(undefined);
  assert.deepEqual(
    { value: Number(draft.compressThreshold.value), unit: draft.compressThreshold.unit },
    CONTEXT_COMPRESSION_DEFAULTS.compressThreshold,
  );
  assert.deepEqual(
    { value: Number(draft.baselineThreshold.value), unit: draft.baselineThreshold.unit },
    CONTEXT_COMPRESSION_DEFAULTS.baselineThreshold,
  );
  assert.equal(draft.protectedMessages, "20");
  assert.equal(draft.fieldCapChars, "1500");
  assert.equal(draft.idleMinutes, "60");
  assert.equal(draft.enabled, true);
  assert.equal(draft.agentSummaryEnabled, false);
  assert.equal(draft.agentSummaryAggregateTokens, "50000");
});

test("阈值按窗口换算，窗口未知按 200,000", () => {
  assert.equal(thresholdToTokens({ value: 65, unit: "percent" }, 100_000), 65_000);
  assert.equal(thresholdToTokens({ value: 65, unit: "percent" }, null), 130_000);
  assert.equal(thresholdToTokens({ value: 80_000, unit: "tokens" }, 100_000), 80_000);
});

test("表单与配置往返一致，混用单位保持", () => {
  const config = contextCompressionFromForm(
    form({
      compressThreshold: { value: "80000", unit: "tokens" },
      baselineThreshold: { value: "20", unit: "percent" },
      idleMinutes: "0",
      agentSummaryEnabled: true,
      agentSummaryAggregateTokens: "5000",
      enabled: false,
    }),
    100_000,
  );
  assert.ok("config" in config);
  assert.equal(config.config.enabled, false);
  assert.deepEqual(config.config.compressThreshold, { value: 80_000, unit: "tokens" });
  assert.deepEqual(config.config.baselineThreshold, { value: 20, unit: "percent" });
  assert.equal(config.config.idleMinutes, 0);
  assert.equal(config.config.agentSummaryEnabled, true);
  assert.equal(config.config.agentSummaryAggregateTokens, 5000);
  const back = contextCompressionToForm(config.config);
  assert.equal(back.compressThreshold.value, "80000");
  assert.equal(back.compressThreshold.unit, "tokens");
  assert.equal(back.enabled, false);
  assert.equal(back.agentSummaryEnabled, true);
  assert.equal(back.agentSummaryAggregateTokens, "5000");
});

test("非法输入不写回：越界、非整数、初始阈值不小于压缩阈值", () => {
  const tooHigh = contextCompressionFromForm(
    form({ compressThreshold: { value: "99", unit: "percent" } }),
    100_000,
  );
  assert.deepEqual(tooHigh, { invalidField: "compressThreshold" });
  const tooLowTokens = contextCompressionFromForm(
    form({ baselineThreshold: { value: "300", unit: "tokens" } }),
    100_000,
  );
  assert.deepEqual(tooLowTokens, { invalidField: "baselineThreshold" });
  const fraction = contextCompressionFromForm(form({ protectedMessages: "2.5" }), 100_000);
  assert.deepEqual(fraction, { invalidField: "protectedMessages" });
  const inverted = contextCompressionFromForm(
    form({
      compressThreshold: { value: "20", unit: "percent" },
      baselineThreshold: { value: "50", unit: "percent" },
    }),
    100_000,
  );
  assert.deepEqual(inverted, { invalidField: "baselineThreshold" });
  const tooSmallSummary = contextCompressionFromForm(
    form({ agentSummaryAggregateTokens: "999" }),
    100_000,
  );
  assert.deepEqual(tooSmallSummary, { invalidField: "agentSummaryAggregateTokens" });
  const fractionSummary = contextCompressionFromForm(
    form({ agentSummaryAggregateTokens: "5000.5" }),
    100_000,
  );
  assert.deepEqual(fractionSummary, { invalidField: "agentSummaryAggregateTokens" });
});
