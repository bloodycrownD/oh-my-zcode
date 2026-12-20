import type { ContextCompressionConfig } from "@zcode/shared";

export type ContextCompressionUnit = "percent" | "tokens";

export interface ContextCompressionThresholdForm {
  value: string;
  unit: ContextCompressionUnit;
}

export interface ContextCompressionForm {
  enabled: boolean;
  compressThreshold: ContextCompressionThresholdForm;
  baselineThreshold: ContextCompressionThresholdForm;
  protectedMessages: string;
  fieldCapChars: string;
  idleMinutes: string;
  agentSummaryEnabled: boolean;
  agentSummaryAggregateTokens: string;
}

export const CONTEXT_COMPRESSION_DEFAULTS = {
  compressThreshold: { value: 65, unit: "percent" as ContextCompressionUnit },
  baselineThreshold: { value: 30, unit: "percent" as ContextCompressionUnit },
  protectedMessages: 20,
  fieldCapChars: 1500,
  idleMinutes: 60,
  agentSummaryEnabled: false,
  agentSummaryAggregateTokens: 50_000,
} as const;

export const CONTEXT_COMPRESSION_RANGES = {
  percent: { min: 5, max: 95 },
  tokens: { min: 10_000, max: 10_000_000 },
  protectedMessages: { min: 1, max: 200 },
  fieldCapChars: { min: 200, max: 20_000 },
  idleMinutes: { min: 0, max: 1440 },
  agentSummaryAggregateTokens: { min: 1_000, max: 100_000 },
} as const;

/** 与代理侧一致：窗口未知按 200,000。 */
export const CONTEXT_COMPRESSION_FALLBACK_WINDOW_TOKENS = 200_000;

export function thresholdToTokens(
  threshold: { value: number; unit: ContextCompressionUnit },
  contextWindowTokens: number | null | undefined,
): number {
  if (threshold.unit === "tokens") return Math.round(threshold.value);
  const window =
    contextWindowTokens && contextWindowTokens > 0
      ? contextWindowTokens
      : CONTEXT_COMPRESSION_FALLBACK_WINDOW_TOKENS;
  return Math.round((window * threshold.value) / 100);
}

function toThresholdForm(
  threshold: Partial<{ value: number; unit: ContextCompressionUnit }> | undefined,
  fallback: { value: number; unit: ContextCompressionUnit },
): ContextCompressionThresholdForm {
  const unit: ContextCompressionUnit = threshold?.unit === "tokens" ? "tokens" : fallback.unit;
  const value = Number.isFinite(threshold?.value) ? (threshold?.value as number) : fallback.value;
  return { value: String(value), unit };
}
export function contextCompressionToForm(
  config: ContextCompressionConfig | undefined,
): ContextCompressionForm {
  return {
    enabled: config?.enabled !== false,
    compressThreshold: toThresholdForm(
      config?.compressThreshold,
      CONTEXT_COMPRESSION_DEFAULTS.compressThreshold,
    ),
    baselineThreshold: toThresholdForm(
      config?.baselineThreshold,
      CONTEXT_COMPRESSION_DEFAULTS.baselineThreshold,
    ),
    protectedMessages: String(
      config?.protectedMessages ?? CONTEXT_COMPRESSION_DEFAULTS.protectedMessages,
    ),
    fieldCapChars: String(config?.fieldCapChars ?? CONTEXT_COMPRESSION_DEFAULTS.fieldCapChars),
    idleMinutes: String(config?.idleMinutes ?? CONTEXT_COMPRESSION_DEFAULTS.idleMinutes),
    agentSummaryEnabled:
      config?.agentSummaryEnabled ?? CONTEXT_COMPRESSION_DEFAULTS.agentSummaryEnabled,
    agentSummaryAggregateTokens: String(
      config?.agentSummaryAggregateTokens ??
        CONTEXT_COMPRESSION_DEFAULTS.agentSummaryAggregateTokens,
    ),
  };
}

export type ContextCompressionField =
  | "compressThreshold"
  | "baselineThreshold"
  | "protectedMessages"
  | "fieldCapChars"
  | "idleMinutes"
  | "agentSummaryAggregateTokens";

export function validateContextCompressionForm(
  form: ContextCompressionForm,
  contextWindowTokens: number | null | undefined,
): { valid: true } | { valid: false; field: ContextCompressionField } {
  for (const key of ["compressThreshold", "baselineThreshold"] as const) {
    const threshold = form[key];
    const value = Number(threshold.value);
    const range = CONTEXT_COMPRESSION_RANGES[threshold.unit];
    if (!Number.isFinite(value) || value < range.min || value > range.max) {
      return { valid: false, field: key };
    }
  }
  const intFields: Array<[ContextCompressionField, string, { min: number; max: number }]> = [
    ["protectedMessages", form.protectedMessages, CONTEXT_COMPRESSION_RANGES.protectedMessages],
    ["fieldCapChars", form.fieldCapChars, CONTEXT_COMPRESSION_RANGES.fieldCapChars],
    ["idleMinutes", form.idleMinutes, CONTEXT_COMPRESSION_RANGES.idleMinutes],
    [
      "agentSummaryAggregateTokens",
      form.agentSummaryAggregateTokens,
      CONTEXT_COMPRESSION_RANGES.agentSummaryAggregateTokens,
    ],
  ];
  for (const [field, raw, range] of intFields) {
    const value = Number(raw);
    if (!Number.isInteger(value) || value < range.min || value > range.max) {
      return { valid: false, field };
    }
  }
  const compress = thresholdToTokens(
    { value: Number(form.compressThreshold.value), unit: form.compressThreshold.unit },
    contextWindowTokens,
  );
  const baseline = thresholdToTokens(
    { value: Number(form.baselineThreshold.value), unit: form.baselineThreshold.unit },
    contextWindowTokens,
  );
  if (baseline >= compress) return { valid: false, field: "baselineThreshold" };
  return { valid: true };
}

/** 表单转成可写盘的配置；非法时返回出错字段，不写回。 */
export function contextCompressionFromForm(
  form: ContextCompressionForm,
  contextWindowTokens: number | null | undefined,
): { config: ContextCompressionConfig } | { invalidField: ContextCompressionField } {
  const verdict = validateContextCompressionForm(form, contextWindowTokens);
  if (!verdict.valid) return { invalidField: verdict.field };
  return {
    config: {
      enabled: form.enabled,
      compressThreshold: {
        value: Number(form.compressThreshold.value),
        unit: form.compressThreshold.unit,
      },
      baselineThreshold: {
        value: Number(form.baselineThreshold.value),
        unit: form.baselineThreshold.unit,
      },
      protectedMessages: Number(form.protectedMessages),
      fieldCapChars: Number(form.fieldCapChars),
      idleMinutes: Number(form.idleMinutes),
      agentSummaryEnabled: form.agentSummaryEnabled,
      agentSummaryAggregateTokens: Number(form.agentSummaryAggregateTokens),
    },
  };
}
