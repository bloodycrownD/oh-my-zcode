import type { ModelToolContract } from "@zcode/contracts";
import { MicrocompactTrigger } from "@zcode/contracts";
import {
  estimateEntryTokenCounts,
  estimateEntryTokenCountsWithUsage,
} from "../../compact/drop-oldest-turns.js";
import {
  calibrateLocalTokens,
  estimateToolDefinitionTokens,
  type TokenEstimateCalibration,
} from "../../compact/usage-token-calibration.js";
import type { ResolvedContextCompression } from "../../compact/context-compression-policy.js";
import type { LocalMicrocompactPolicyConfig } from "../../compact/microcompact.js";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";

export interface CompressionTriggerEstimate {
  estimatedTokenCount: number;
  scale: number;
  calibrationFromCache: boolean;
}

export interface CompressionTriggerEvaluation {
  trigger: MicrocompactTrigger;
  estimatedTokenCount: number;
  /** 实际参与估算的校准；没有新鲜锚点时可能是沿用的缓存。 */
  tokenCalibration?: TokenEstimateCalibration;
  /** tokenCalibration 是否来自缓存（没有新鲜 usage 锚点）。 */
  calibrationFromCache?: boolean;
}

/** 自动路径触发判定：强制 > 占用阈值 > 闲置；同时命中占用与闲置时走完整占用流水线，避免大历史只做步骤 1 后仍超窗。 */
export function evaluateAutoCompressionTrigger(input: {
  config?: LocalMicrocompactPolicyConfig;
  compression: ResolvedContextCompression;
  entries: readonly RuntimeMessageEntry[];
  tools: readonly ModelToolContract[];
  useMidConversationSystem?: boolean;
  lastAssistantCompletedAtMs?: number;
  nowMs?: number;
  /**
   * 没有新鲜 usage 锚点时沿用的历史校准比例（回滚、恢复、冷启动后的第一轮）。
   * 只在能让估算变大时采用：本地估算对中文为主的对话会明显低估，宁可高估也不能漏触发。
   */
  fallbackCalibration?: TokenEstimateCalibration;
  /** 不论是否触发都回传一次估算明细，供调用方留诊断日志。 */
  onEstimate?: (estimate: CompressionTriggerEstimate) => void;
}): CompressionTriggerEvaluation | undefined {
  const local = estimateEntryTokenCounts(input.entries, input.useMidConversationSystem);
  const tokenCalibration = resolveInitialCalibration(
    input.entries,
    input.useMidConversationSystem,
    input.tools,
  ).calibration;
  const localTotal = local.reduce((total, count) => total + count, 0);
  // 沿用缓存时只允许把估算抬高：本地估算对中文为主的对话会明显低估，宁可高估也不能漏触发。
  // 把下限折算进比例本身，触发判定和后续流水线用的就是同一份校准。
  const calibrationFromCache = !tokenCalibration && input.fallbackCalibration !== undefined;
  const tokenCalibrationToApply: TokenEstimateCalibration | undefined = tokenCalibration
    ? tokenCalibration
    : input.fallbackCalibration
      ? {
          ...input.fallbackCalibration,
          scale: Math.max(
            input.fallbackCalibration.scale,
            localTotal / Math.max(1, localTotal + input.fallbackCalibration.fixedLocalTokens),
          ),
        }
      : undefined;
  const estimatedTokenCount = calibrateLocalTokens(localTotal, tokenCalibrationToApply);
  input.onEstimate?.({
    estimatedTokenCount,
    scale: tokenCalibrationToApply?.scale ?? 1,
    calibrationFromCache,
  });
  const config = input.config;
  const evaluation = {
    estimatedTokenCount,
    tokenCalibration: tokenCalibrationToApply,
    ...(calibrationFromCache ? { calibrationFromCache } : {}),
  };
  if (config?.force === true) {
    return { trigger: config.forcedTrigger ?? MicrocompactTrigger.Manual, ...evaluation };
  }
  if (estimatedTokenCount >= input.compression.compressTokens) {
    return { trigger: MicrocompactTrigger.TokenPressure, ...evaluation };
  }
  const idleMinutes = input.compression.policy.idleMinutes;
  if (
    idleMinutes > 0 &&
    input.lastAssistantCompletedAtMs !== undefined &&
    Number.isFinite(input.lastAssistantCompletedAtMs)
  ) {
    const elapsedMs = (input.nowMs ?? Date.now()) - input.lastAssistantCompletedAtMs;
    if (elapsedMs > idleMinutes * 60_000) {
      return { trigger: MicrocompactTrigger.TimeBased, ...evaluation };
    }
  }
  return undefined;
}

export function resolveInitialCalibration(
  entries: readonly RuntimeMessageEntry[],
  useMidConversationSystem: boolean | undefined,
  tools: readonly ModelToolContract[],
  onCalibrationRejected?: (scale: number) => void,
): ReturnType<typeof estimateEntryTokenCountsWithUsage> {
  return estimateEntryTokenCountsWithUsage(
    entries,
    useMidConversationSystem,
    estimateToolDefinitionTokens(tools),
    onCalibrationRejected,
  );
}
