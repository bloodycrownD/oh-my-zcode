import {
  CONTEXT_COMPRESSION_FALLBACK_WINDOW_TOKENS,
  CONTEXT_COMPRESSION_LIMITS,
  DEFAULT_CONTEXT_COMPRESSION_POLICY,
  resolveContextCompressionThresholds,
  type ContextCompressionPolicy,
  type ContextCompressionThreshold,
  type ContextCompressionThresholdUnit,
} from "@zcode/contracts";

/** 用户可写的配置形态：所有字段都可省略，省略即默认值。 */
export type ContextCompressionUserConfig = Partial<
  Omit<ContextCompressionPolicy, "compressThreshold" | "baselineThreshold">
> & {
  enabled?: boolean;
  compressThreshold?: Partial<ContextCompressionThreshold>;
  baselineThreshold?: Partial<ContextCompressionThreshold>;
};

export interface ResolvedContextCompressionPolicy extends ContextCompressionPolicy {
  enabled: boolean;
}

export interface ResolvedContextCompression {
  policy: ResolvedContextCompressionPolicy;
  compressTokens: number;
  baselineTokens: number;
  /** 配置里有不合法的值、被默认值替换时列出原因。 */
  issues: string[];
}

function isUnit(value: unknown): value is ContextCompressionThresholdUnit {
  return value === "percent" || value === "tokens";
}

export function resolveContextCompressionThreshold(
  input: Partial<ContextCompressionThreshold> | undefined,
  fallback: ContextCompressionThreshold,
  issues: string[],
  label: string,
): ContextCompressionThreshold {
  if (input === undefined) return fallback;
  const value = input?.value;
  const unit = input?.unit;
  if (typeof value !== "number" || !Number.isFinite(value) || !isUnit(unit)) {
    issues.push(`${label} 缺少合法的 value/unit，回落默认值`);
    return fallback;
  }
  const limits = CONTEXT_COMPRESSION_LIMITS[unit];
  if (value < limits.min || value > limits.max) {
    issues.push(
      `${label}=${value}${unit === "percent" ? "%" : " tokens"} 超出范围 [${limits.min}, ${limits.max}]，回落默认值`,
    );
    return fallback;
  }
  return { value, unit };
}

function resolveBoundedInt(
  value: unknown,
  fallback: number,
  limits: { min: number; max: number },
  issues: string[],
  label: string,
): number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    if (value !== undefined) issues.push(`${label} 不是整数，回落默认值`);
    return fallback;
  }
  if (value < limits.min || value > limits.max) {
    issues.push(`${label}=${value} 超出范围 [${limits.min}, ${limits.max}]，回落默认值`);
    return fallback;
  }
  return value;
}

/**
 * 把用户配置补齐成完整策略并换算成 token。
 * 非法值逐项回落默认值；换算后初始阈值不小于压缩阈值时，两个阈值一起回落。
 */
export function resolveContextCompression(
  input: ContextCompressionUserConfig | undefined,
  contextWindowTokens: number | undefined,
): ResolvedContextCompression {
  const issues: string[] = [];
  const defaults = DEFAULT_CONTEXT_COMPRESSION_POLICY;
  let compressThreshold = resolveContextCompressionThreshold(
    input?.compressThreshold,
    defaults.compressThreshold,
    issues,
    "compressThreshold",
  );
  let baselineThreshold = resolveContextCompressionThreshold(
    input?.baselineThreshold,
    defaults.baselineThreshold,
    issues,
    "baselineThreshold",
  );
  const protectedMessages = resolveBoundedInt(
    input?.protectedMessages,
    defaults.protectedMessages,
    CONTEXT_COMPRESSION_LIMITS.protectedMessages,
    issues,
    "protectedMessages",
  );
  const fieldCapChars = resolveBoundedInt(
    input?.fieldCapChars,
    defaults.fieldCapChars,
    CONTEXT_COMPRESSION_LIMITS.fieldCapChars,
    issues,
    "fieldCapChars",
  );
  const idleMinutes = resolveBoundedInt(
    input?.idleMinutes,
    defaults.idleMinutes,
    CONTEXT_COMPRESSION_LIMITS.idleMinutes,
    issues,
    "idleMinutes",
  );
  let agentSummaryEnabled = defaults.agentSummaryEnabled;
  if (input?.agentSummaryEnabled !== undefined) {
    if (typeof input.agentSummaryEnabled === "boolean") {
      agentSummaryEnabled = input.agentSummaryEnabled;
    } else {
      issues.push("agentSummaryEnabled 不是布尔值，回落默认值");
    }
  }
  const agentSummaryAggregateTokens = resolveBoundedInt(
    input?.agentSummaryAggregateTokens,
    defaults.agentSummaryAggregateTokens,
    CONTEXT_COMPRESSION_LIMITS.agentSummaryAggregateTokens,
    issues,
    "agentSummaryAggregateTokens",
  );

  const window =
    Number.isFinite(contextWindowTokens) && (contextWindowTokens ?? 0) > 0
      ? (contextWindowTokens as number)
      : CONTEXT_COMPRESSION_FALLBACK_WINDOW_TOKENS;
  let thresholds = resolveContextCompressionThresholds(
    { ...defaults, compressThreshold, baselineThreshold },
    window,
  );
  if (thresholds.baselineTokens >= thresholds.compressTokens) {
    issues.push(
      `换算后初始阈值 (${thresholds.baselineTokens}) 不小于压缩阈值 (${thresholds.compressTokens})，两个阈值回落默认值`,
    );
    compressThreshold = defaults.compressThreshold;
    baselineThreshold = defaults.baselineThreshold;
    thresholds = resolveContextCompressionThresholds(defaults, window);
  }

  return {
    policy: {
      enabled: input?.enabled !== false,
      compressThreshold,
      baselineThreshold,
      protectedMessages,
      fieldCapChars,
      idleMinutes,
      agentSummaryEnabled,
      agentSummaryAggregateTokens,
    },
    ...thresholds,
    issues,
  };
}
