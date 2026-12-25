import { SESSION_ENTRY_CONTEXT_TOKEN_CALIBRATION } from "@zcode/contracts";
import type { ModelToolContract } from "@zcode/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  TOKEN_CALIBRATION_SCALE_MAX,
  TOKEN_CALIBRATION_SCALE_MIN,
  tokenCalibrationCacheKey,
  type TokenCalibrationCache,
  type TokenCalibrationCacheKey,
  type TokenEstimateCalibration,
} from "../../compact/usage-token-calibration.js";

/** 新鲜比例与缓存相差不到这个比例时不重复落盘，避免每个模型步都写一次会话条目。 */
const PERSIST_RELATIVE_DELTA = 0.02;

function isTokenCalibrationCache(value: unknown): value is TokenCalibrationCache {
  if (!value || typeof value !== "object") return false;
  const cache = value as Record<string, unknown>;
  return (
    typeof cache.modelKey === "string" &&
    typeof cache.toolsKey === "string" &&
    typeof cache.scale === "number" &&
    Number.isFinite(cache.scale) &&
    cache.scale > 0 &&
    typeof cache.fixedLocalTokens === "number" &&
    Number.isFinite(cache.fixedLocalTokens) &&
    cache.fixedLocalTokens >= 0
  );
}

/** 冷启动时读回该会话上一次保存的校准比例；读不到或格式不对就当没有缓存。 */
export async function loadContextTokenCalibrationCache(
  runtime: AgentRuntimeInternal,
): Promise<void> {
  if (!runtime.sessionStore?.sessionEntries) return;
  try {
    const entries = await runtime.sessionStore.sessionEntries({
      sessionID: runtime.sessionId,
      type: SESSION_ENTRY_CONTEXT_TOKEN_CALIBRATION,
    });
    const latest = entries?.at(-1)?.data;
    if (isTokenCalibrationCache(latest)) runtime.contextTokenCalibrationCache = latest;
  } catch (error) {
    runtime.logger?.debug("Context token calibration cache load failed", {
      error: error instanceof Error ? error.message : String(error),
      event: "context_token_calibration.load_failed",
    });
  }
}

/**
 * 用新鲜锚点刷新校准比例缓存：内存立即生效，会话条目异步落盘（失败只影响冷启动的第一轮）。
 * 比例与模型、工具面绑定，任一变化都整体替换，旧值不会被套到新模型上。
 */
export function refreshContextTokenCalibrationCache(
  runtime: AgentRuntimeInternal,
  input: {
    calibration: TokenEstimateCalibration;
    key: TokenCalibrationCacheKey;
  },
): void {
  const current = runtime.contextTokenCalibrationCache;
  const unchanged =
    current &&
    current.modelKey === input.key.modelKey &&
    current.toolsKey === input.key.toolsKey &&
    Math.abs(current.scale - input.calibration.scale) <=
      PERSIST_RELATIVE_DELTA * Math.max(current.scale, input.calibration.scale) &&
    current.fixedLocalTokens === input.calibration.fixedLocalTokens;
  if (unchanged) return;
  const cache: TokenCalibrationCache = {
    modelKey: input.key.modelKey,
    toolsKey: input.key.toolsKey,
    scale: input.calibration.scale,
    fixedLocalTokens: input.calibration.fixedLocalTokens,
  };
  runtime.contextTokenCalibrationCache = cache;
  if (!runtime.sessionPersisted || !runtime.sessionStore?.saveSessionEntry) return;
  const timestamp = Date.now();
  void runtime.sessionStore
    .saveSessionEntry({
      id: `${runtime.sessionId}:runtime-context-token-calibration`,
      sessionID: runtime.sessionId,
      type: SESSION_ENTRY_CONTEXT_TOKEN_CALIBRATION,
      touchSession: false,
      time: { created: timestamp, updated: timestamp },
      data: cache,
    })
    .catch((error: unknown) => {
      runtime.logger?.debug("Context token calibration cache persistence failed", {
        error: error instanceof Error ? error.message : String(error),
        event: "context_token_calibration.persist_failed",
      });
    });
}

export function currentTokenCalibrationCacheKey(
  model: { providerId: string; modelId: string },
  tools: readonly ModelToolContract[],
): TokenCalibrationCacheKey {
  return tokenCalibrationCacheKey({
    providerId: model.providerId,
    modelId: model.modelId,
    tools,
  });
}

/**
 * 新鲜锚点的比例落在合理区间外被丢弃时留一条 warn：比例和区间不是 token 数，不会被日志脱敏，
 * 事后能据此判断「估算突然偏高/偏低」是不是 usage 与请求内容不再对应。
 */
export function logRejectedTokenCalibrationScale(
  logger: { warn: (message: string, context?: Record<string, unknown>) => void } | undefined,
  traceContext: Record<string, unknown>,
  scale: number,
): void {
  logger?.warn("Context token calibration anchor rejected", {
    ...traceContext,
    event: "context_token_calibration.anchor_rejected",
    module: "core.runtime",
    calibrationScale: Number(scale.toFixed(4)),
    scaleMax: TOKEN_CALIBRATION_SCALE_MAX,
    scaleMin: TOKEN_CALIBRATION_SCALE_MIN,
  });
}
