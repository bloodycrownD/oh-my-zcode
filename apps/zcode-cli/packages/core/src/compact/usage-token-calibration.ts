import type { ModelToolContract } from "@zcode/contracts";
import type { RuntimeMessageEntry } from "../agent/message-history.js";
import { findLatestCommittedAssistantUsage } from "../agent/message-history-usage.js";
import { estimateTokens } from "../context/utils.js";
import { estimateMessageTokens, type CompactModelMessage } from "./manual.js";

export interface TokenEstimateCalibration {
  /** 最近一次请求的 provider inputTokens 与它的本地估算（含工具定义）之比。 */
  scale: number;
  /** 工具定义等不随对话裁剪变化的固定开销，本地 token 口径。 */
  fixedLocalTokens: number;
}

export interface TokenEstimateProjection {
  messages: readonly CompactModelMessage[];
  sourceEntries: readonly (RuntimeMessageEntry | undefined)[];
}

/**
 * 用最近一次请求的 provider inputTokens 校准本地 token 估算：本地估算只保留相对权重，
 * 全局比例按 usage / 上次请求本地估算 折算。上次请求 = 最近已提交 assistant 之前的投影消息 + 工具定义。
 */
export function resolveTokenEstimateCalibration(input: {
  projection: TokenEstimateProjection;
  toolDefinitionLocalTokens?: number;
  /** 已算好的逐条投影消息本地估算；不传则按投影消息现算。 */
  messageTokenCounts?: readonly number[];
}): TokenEstimateCalibration | undefined {
  const latest = findLatestCommittedAssistantUsage(input.projection.sourceEntries);
  if (!latest) return undefined;
  const fixedLocalTokens = input.toolDefinitionLocalTokens ?? 0;
  const previousPromptLocalTokens =
    (input.messageTokenCounts
      ? input.messageTokenCounts
          .slice(0, latest.messageIndex)
          .reduce((total, count) => total + count, 0)
      : estimateMessageTokens(input.projection.messages.slice(0, latest.messageIndex))) +
    fixedLocalTokens;
  if (!Number.isFinite(previousPromptLocalTokens) || previousPromptLocalTokens <= 0) return undefined;
  const inputTokens = latest.baseline.inputTokens;
  if (!Number.isFinite(inputTokens) || inputTokens <= 0) return undefined;
  return { scale: inputTokens / previousPromptLocalTokens, fixedLocalTokens };
}

/** 按 usage 校准比例折算整段上下文的本地估算（消息本地权重 + 工具定义固定权重）。 */
export function calibrateLocalTokens(
  localTokens: number,
  calibration: TokenEstimateCalibration | undefined,
): number {
  if (!calibration) return localTokens;
  return Math.ceil((localTokens + calibration.fixedLocalTokens) * calibration.scale);
}

/** 只缩放指定本地权重，不叠加固定开销（用于固定开销子集或单条目的权重）。 */
export function scaleLocalTokens(
  localTokens: number,
  calibration: TokenEstimateCalibration | undefined,
): number {
  if (!calibration) return localTokens;
  return Math.ceil(localTokens * calibration.scale);
}

export function estimateToolDefinitionTokens(tools: readonly ModelToolContract[]): number {
  let tokens = 0;
  for (const tool of tools) {
    try {
      tokens += estimateTokens(
        JSON.stringify({
          description: tool.description,
          name: tool.name,
          inputSchema: tool.inputSchema,
        }),
      );
    } catch {
      tokens += estimateTokens(tool.name + (tool.description ?? ""));
    }
  }
  return tokens;
}
