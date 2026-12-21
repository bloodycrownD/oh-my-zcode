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

export interface CompressionTriggerEvaluation {
  trigger: MicrocompactTrigger;
  estimatedTokenCount: number;
  tokenCalibration?: TokenEstimateCalibration;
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
}): CompressionTriggerEvaluation | undefined {
  const local = estimateEntryTokenCounts(input.entries, input.useMidConversationSystem);
  const tokenCalibration = resolveInitialCalibration(
    input.entries,
    input.useMidConversationSystem,
    input.tools,
  ).calibration;
  const localTotal = local.reduce((total, count) => total + count, 0);
  const estimatedTokenCount = calibrateLocalTokens(localTotal, tokenCalibration);
  const config = input.config;
  if (config?.force === true) {
    return {
      trigger: config.forcedTrigger ?? MicrocompactTrigger.Manual,
      estimatedTokenCount,
      tokenCalibration,
    };
  }
  if (estimatedTokenCount >= input.compression.compressTokens) {
    return { trigger: MicrocompactTrigger.TokenPressure, estimatedTokenCount, tokenCalibration };
  }
  const idleMinutes = input.compression.policy.idleMinutes;
  if (
    idleMinutes > 0 &&
    input.lastAssistantCompletedAtMs !== undefined &&
    Number.isFinite(input.lastAssistantCompletedAtMs)
  ) {
    const elapsedMs = (input.nowMs ?? Date.now()) - input.lastAssistantCompletedAtMs;
    if (elapsedMs > idleMinutes * 60_000) {
      return { trigger: MicrocompactTrigger.TimeBased, estimatedTokenCount, tokenCalibration };
    }
  }
  return undefined;
}

export function resolveInitialCalibration(
  entries: readonly RuntimeMessageEntry[],
  useMidConversationSystem: boolean | undefined,
  tools: readonly ModelToolContract[],
): ReturnType<typeof estimateEntryTokenCountsWithUsage> {
  return estimateEntryTokenCountsWithUsage(
    entries,
    useMidConversationSystem,
    estimateToolDefinitionTokens(tools),
  );
}
