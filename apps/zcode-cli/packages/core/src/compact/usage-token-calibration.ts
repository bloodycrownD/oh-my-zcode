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
  /**
   * 锚点 assistant 在投影消息数组里的下标。传入时按它切「上次请求的本地量」；
   * 不传则退回旧做法，直接把锚点的运行时条目下标当投影下标用。
   */
  anchorProjectionIndex?: number;
  /** anchorProjectionIndex 对应那条 assistant 的 provider inputTokens。 */
  anchorInputTokens?: number;
}): TokenEstimateCalibration | undefined {
  const latest =
    input.anchorProjectionIndex === undefined
      ? findLatestCommittedAssistantUsage(input.projection.sourceEntries)
      : undefined;
  const anchorIndex = input.anchorProjectionIndex ?? latest?.messageIndex;
  if (anchorIndex === undefined) return undefined;
  const fixedLocalTokens = input.toolDefinitionLocalTokens ?? 0;
  const previousPromptLocalTokens =
    (input.messageTokenCounts
      ? input.messageTokenCounts.slice(0, anchorIndex).reduce((total, count) => total + count, 0)
      : estimateMessageTokens(input.projection.messages.slice(0, anchorIndex))) + fixedLocalTokens;
  if (!Number.isFinite(previousPromptLocalTokens) || previousPromptLocalTokens <= 0)
    return undefined;
  const inputTokens = input.anchorInputTokens ?? latest?.baseline.inputTokens;
  if (inputTokens === undefined || !Number.isFinite(inputTokens) || inputTokens <= 0) {
    return undefined;
  }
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

/**
 * 校准比例缓存的适用条件。模型决定分词，换模型后旧比例不能再用；工具面只影响固定开销。
 * toolsKey 记录缓存保存时的工具集指纹，仅用于判断能否原样适用。
 */
export interface TokenCalibrationCacheKey {
  modelKey: string;
  toolsKey: string;
}

export interface TokenCalibrationCache extends TokenCalibrationCacheKey {
  scale: number;
  fixedLocalTokens: number;
}

export function tokenCalibrationCacheKey(input: {
  providerId?: string;
  modelId?: string;
  tools?: readonly ModelToolContract[];
}): TokenCalibrationCacheKey {
  let toolsHash = 5381;
  for (const tool of input.tools ?? []) {
    const source =
      tool.name + "\n" + (tool.description ?? "") + "\n" + JSON.stringify(tool.inputSchema);
    for (let i = 0; i < source.length; i += 1) {
      toolsHash = ((toolsHash << 5) + toolsHash + source.charCodeAt(i)) | 0;
    }
  }
  return {
    modelKey: `${input.providerId ?? ""}/${input.modelId ?? ""}`,
    toolsKey: String(toolsHash),
  };
}

/**
 * 缓存在模型未变时可用；内容构成无法校验，交给新鲜锚点在下一次请求后覆盖。
 * 工具集与保存时不同（冷启动时 MCP 握手超时、插件增减都会改工具集）仍然沿用比例，只把固定
 * 开销换成当前值：之前工具集一变就整份作废，冷启动第一轮恰好退回裸估算，而这正是缓存要兜的场景。
 * currentFixedLocalTokens 传当前工具定义的本地估算；不传则沿用缓存里的固定开销。
 */
export function resolveUsableTokenCalibrationCache(
  cache: TokenCalibrationCache | undefined,
  key: TokenCalibrationCacheKey,
  currentFixedLocalTokens?: number,
): TokenEstimateCalibration | undefined {
  if (!cache || cache.modelKey !== key.modelKey) return undefined;
  if (!Number.isFinite(cache.scale) || cache.scale <= 0) return undefined;
  const fixedLocalTokens =
    cache.toolsKey === key.toolsKey ||
    currentFixedLocalTokens === undefined ||
    !Number.isFinite(currentFixedLocalTokens)
      ? cache.fixedLocalTokens
      : currentFixedLocalTokens;
  return { scale: cache.scale, fixedLocalTokens };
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
