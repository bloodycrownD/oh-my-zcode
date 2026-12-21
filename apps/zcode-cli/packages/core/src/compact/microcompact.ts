import {
  MicrocompactStrategy,
  MicrocompactTrigger,
  modelMessageContentToText,
  type MicrocompactBoundaryPayload,
  type ModelMessageContent,
  type ToolCallId,
} from "@zcode/contracts";
import type { CompactModelMessage } from "./manual.js";
import { estimateMessageTokens } from "./manual.js";
import { calibrateLocalTokens, type TokenEstimateCalibration } from "./usage-token-calibration.js";

export const MICROCOMPACT_TRUNCATION_MARK = "[已截断";
export const DEFAULT_MICROCOMPACT_IDLE_THRESHOLD_MINUTES = 60;
export const DEFAULT_MICROCOMPACT_MIN_TOKEN_SAVINGS = 256;
export const DEFAULT_MICROCOMPACT_PROTECTED_MESSAGES = 20;
export const DEFAULT_MICROCOMPACT_FIELD_CAP_CHARS = 1500;
export const DEFAULT_MICROCOMPACT_RESULT_TRUNCATE_NOTICE =
  "\n[已截断：原长 {length} 字符，完整内容可用 History 工具查看]";
export const DEFAULT_MICROCOMPACT_RESULT_TRUNCATE_NOTICE_WITHOUT_HISTORY =
  "\n[已截断：原长 {length} 字符]";
export const DEFAULT_MICROCOMPACT_INPUT_TRUNCATE_NOTICE = "[已截断：原长 {length} 字符]";

export interface LocalMicrocompactPolicyConfig {
  enabled?: boolean;
  thresholdTokens?: number;
  idleThresholdMinutes?: number;
  compactableToolNames?: readonly string[];
  clearErrorResults?: boolean;
  minTokenSavings?: number;
  protectedMessages?: number;
  fieldCapChars?: number;
  /** 不看阈值与闲置时间直接触发（手动 /compact、提示过长恢复）。 */
  force?: boolean;
  /** 人工触发时使用的触发源，缺省为 manual。 */
  forcedTrigger?: MicrocompactTrigger;
  resultTruncateNotice?: string;
  inputTruncateNotice?: string;
}

export interface LocalMicrocompactMessage extends CompactModelMessage {
  isError?: boolean;
  toolCalls?: Array<{ id: string; input: unknown; name: string }>;
  toolCallId?: string;
  toolName?: string;
}

export type LocalMicrocompactBoundaryPayload = Omit<
  MicrocompactBoundaryPayload,
  "traceId" | "turnId"
>;

export interface LocalMicrocompactDecision {
  estimatedTokenCount: number;
  reason:
    | "disabled"
    | "not_triggered"
    | "no_candidates"
    | "nothing_to_truncate"
    | "below_min_savings"
    | "applied";
  thresholdTokens?: number;
  trigger?: MicrocompactTrigger;
}

export interface LocalMicrocompactResult<T extends LocalMicrocompactMessage> {
  decision: LocalMicrocompactDecision;
  messages: T[];
  payload?: LocalMicrocompactBoundaryPayload;
}

interface ToolResultCandidate {
  index: number;
  toolCallId: string;
}

interface ToolInputCandidate {
  index: number;
  toolCallIndex: number;
  toolCallId: string;
  input: unknown;
}

/**
 * 第一级程序化压缩：把保护区（最近 N 条消息）之外过长的工具结果与工具调用输入截断到字符上限。
 * 消息条数不变，工具调用 id、名称、报错标记都不变，输入仍是合法 JSON 对象。
 */
export function maybeLocalMicrocompactMessages<T extends LocalMicrocompactMessage>(input: {
  config?: LocalMicrocompactPolicyConfig;
  lastAssistantCompletedAtMs?: number;
  messages: readonly T[];
  resolveToolResultName?: (message: T, index: number) => string | undefined;
  nowMs?: number;
  /** 最近 provider usage 校准后的比例；省略时退回纯本地字符估算。 */
  tokenCalibration?: TokenEstimateCalibration;
  /** 由运行时按统一保护区口径换算得到的投影消息起点；省略时按投影消息数量自行计算。 */
  protectedStartIndex?: number;
}): LocalMicrocompactResult<T> {
  const config = input.config ?? {};
  let messages = input.messages.map(cloneLocalMicrocompactMessage);
  const estimatedTokenCount = calibrateLocalTokens(
    estimateMessageTokens(messages),
    input.tokenCalibration,
  );
  const thresholdTokens = positiveInt(config.thresholdTokens);

  if (config.enabled === false) {
    return {
      decision: { estimatedTokenCount, reason: "disabled", thresholdTokens },
      messages,
    };
  }

  const trigger = resolveMicrocompactTrigger({
    config,
    estimatedTokenCount,
    lastAssistantCompletedAtMs: input.lastAssistantCompletedAtMs,
    nowMs: input.nowMs,
    thresholdTokens,
  });
  if (!trigger) {
    return {
      decision: { estimatedTokenCount, reason: "not_triggered", thresholdTokens },
      messages,
    };
  }

  const protectedStartIndex =
    input.protectedStartIndex !== undefined
      ? input.protectedStartIndex
      : resolveProtectedStartIndex(messages, config);
  const resultCandidates = collectTruncatableToolResults(
    messages,
    config,
    input.resolveToolResultName,
  );
  const inputCandidates = collectToolCallInputs(messages, config);
  const hasReasoningCandidates = messages
    .slice(0, protectedStartIndex)
    .some(
      (message) =>
        message.role === "assistant" &&
        typeof message.content !== "string" &&
        message.content.some(
          (block) =>
            block && typeof block === "object" && "type" in block && block.type === "reasoning",
        ),
    );
  if (resultCandidates.length === 0 && inputCandidates.length === 0 && !hasReasoningCandidates) {
    return {
      decision: { estimatedTokenCount, reason: "no_candidates", thresholdTokens, trigger },
      messages,
    };
  }

  const fieldCapChars = positiveInt(config.fieldCapChars) ?? DEFAULT_MICROCOMPACT_FIELD_CAP_CHARS;
  const resultNotice = config.resultTruncateNotice ?? DEFAULT_MICROCOMPACT_RESULT_TRUNCATE_NOTICE;
  const inputNotice = config.inputTruncateNotice ?? DEFAULT_MICROCOMPACT_INPUT_TRUNCATE_NOTICE;

  let truncatedResultCount = 0;
  const truncatedResultIds: string[] = [];
  const keptResultIds: string[] = [];
  for (const candidate of resultCandidates) {
    if (candidate.index >= protectedStartIndex) {
      keptResultIds.push(candidate.toolCallId);
      continue;
    }
    const message = messages[candidate.index];
    if (!message) continue;
    const content = truncateToolResultContent(message.content, fieldCapChars, resultNotice);
    if (content === message.content) {
      keptResultIds.push(candidate.toolCallId);
      continue;
    }
    messages[candidate.index] = { ...message, content };
    truncatedResultCount += 1;
    truncatedResultIds.push(candidate.toolCallId);
  }

  let truncatedInputCount = 0;
  const truncatedInputIds: string[] = [];
  for (const candidate of inputCandidates) {
    if (candidate.index >= protectedStartIndex) continue;
    const message = messages[candidate.index];
    const toolCall = message?.toolCalls?.[candidate.toolCallIndex];
    if (!message || !toolCall) continue;
    const truncated = truncateToolCallInput(candidate.input, fieldCapChars, inputNotice);
    if (truncated === candidate.input) continue;
    const toolCalls = message.toolCalls ? [...message.toolCalls] : [];
    toolCalls[candidate.toolCallIndex] = { ...toolCall, input: truncated };
    messages[candidate.index] = { ...message, toolCalls };
    truncatedInputCount += 1;
    truncatedInputIds.push(candidate.toolCallId);
  }

  // 保护区外 reasoning 整块移除；只有 reasoning 的 assistant 条目一并移除。
  let removedReasoningBlocks = 0;
  const removedReasoningEntryIndexes = new Set<number>();
  for (let index = 0; index < messages.length && index < protectedStartIndex; index += 1) {
    const message = messages[index]!;
    if (message.role !== "assistant" || typeof message.content === "string") continue;
    const filtered = message.content.filter((block) => {
      if (block && typeof block === "object" && "type" in block && block.type === "reasoning") {
        removedReasoningBlocks += 1;
        return false;
      }
      return true;
    });
    if (filtered.length === message.content.length) continue;
    if (filtered.length === 0 && (message.toolCalls?.length ?? 0) === 0) {
      removedReasoningEntryIndexes.add(index);
      continue;
    }
    messages[index] = { ...message, content: filtered as ModelMessageContent };
  }
  if (removedReasoningEntryIndexes.size > 0) {
    messages = messages.filter((_, index) => !removedReasoningEntryIndexes.has(index));
  }

  if (truncatedResultCount === 0 && truncatedInputCount === 0 && removedReasoningBlocks === 0) {
    return {
      decision: { estimatedTokenCount, reason: "nothing_to_truncate", thresholdTokens, trigger },
      messages,
    };
  }

  const postTokenCount = calibrateLocalTokens(
    estimateMessageTokens(messages),
    input.tokenCalibration,
  );
  const tokensSaved = Math.max(0, estimatedTokenCount - postTokenCount);
  const minSavings = positiveInt(config.minTokenSavings) ?? DEFAULT_MICROCOMPACT_MIN_TOKEN_SAVINGS;
  if (tokensSaved < minSavings && removedReasoningBlocks === 0) {
    return {
      decision: { estimatedTokenCount, reason: "below_min_savings", thresholdTokens, trigger },
      messages: input.messages.map(cloneLocalMicrocompactMessage),
    };
  }

  return {
    decision: { estimatedTokenCount, reason: "applied", thresholdTokens, trigger },
    messages,
    payload: {
      clearedMessageCount: truncatedResultCount,
      clearedToolCallIds: truncatedResultIds as ToolCallId[],
      keptToolCallIds: keptResultIds as ToolCallId[],
      postMicrocompactTokenCount: postTokenCount,
      preMicrocompactTokenCount: estimatedTokenCount,
      strategy: MicrocompactStrategy.LocalToolIoTruncate,
      tokensSaved,
      trigger,
      truncatedToolCallIds: Array.from(
        new Set([...truncatedResultIds, ...truncatedInputIds]),
      ) as ToolCallId[],
    },
  };
}

function resolveMicrocompactTrigger(input: {
  config: LocalMicrocompactPolicyConfig;
  estimatedTokenCount: number;
  lastAssistantCompletedAtMs?: number;
  nowMs?: number;
  thresholdTokens?: number;
}): MicrocompactTrigger | undefined {
  if (input.config.force === true) {
    return input.config.forcedTrigger ?? MicrocompactTrigger.Manual;
  }

  // 占用达到压缩阈值时优先走完整占用流水线；闲置只适用于未达阈值的轻量步骤 1。
  if (input.thresholdTokens !== undefined && input.estimatedTokenCount >= input.thresholdTokens) {
    return MicrocompactTrigger.TokenPressure;
  }

  const idleThresholdMinutes = resolveIdleThresholdMinutes(input.config.idleThresholdMinutes);
  if (
    idleThresholdMinutes !== undefined &&
    input.lastAssistantCompletedAtMs !== undefined &&
    Number.isFinite(input.lastAssistantCompletedAtMs)
  ) {
    const elapsedMs = (input.nowMs ?? Date.now()) - input.lastAssistantCompletedAtMs;
    if (elapsedMs > idleThresholdMinutes * 60_000) {
      return MicrocompactTrigger.TimeBased;
    }
  }

  return undefined;
}

/** 返回 undefined 表示闲置触发已关闭。 */
function resolveIdleThresholdMinutes(value: number | undefined): number | undefined {
  if (value === undefined) return DEFAULT_MICROCOMPACT_IDLE_THRESHOLD_MINUTES;
  if (!Number.isFinite(value) || value <= 0) return undefined;
  return Math.floor(value);
}

/**
 * 保护区是最近 N 条消息，与回合无关。回合的大小不可控（一个长任务回合可以有几百条消息），
 * 按回合保护会让保护区自己就占到几十万 token。
 */
function resolveProtectedStartIndex<T extends LocalMicrocompactMessage>(
  messages: readonly T[],
  config: LocalMicrocompactPolicyConfig,
): number {
  const protectedMessages =
    positiveInt(config.protectedMessages) ?? DEFAULT_MICROCOMPACT_PROTECTED_MESSAGES;
  return Math.max(0, messages.length - protectedMessages);
}

function collectTruncatableToolResults<T extends LocalMicrocompactMessage>(
  messages: readonly T[],
  config: LocalMicrocompactPolicyConfig,
  resolveToolResultName?: (message: T, index: number) => string | undefined,
): ToolResultCandidate[] {
  const compactableTools = config.compactableToolNames
    ? new Set(config.compactableToolNames)
    : undefined;
  const candidates: ToolResultCandidate[] = [];

  messages.forEach((message, index) => {
    if (message.role !== "tool") return;
    if (!message.toolCallId) return;
    const toolName = resolveToolResultName
      ? resolveToolResultName(message, index)
      : message.toolName;
    if (toolName && compactableTools && !compactableTools.has(toolName)) return;
    if (message.isError && config.clearErrorResults !== true) return;
    if (hasMediaToolResultContent(message.content)) return;
    candidates.push({ index, toolCallId: message.toolCallId });
  });

  return candidates;
}

function collectToolCallInputs<T extends LocalMicrocompactMessage>(
  messages: readonly T[],
  config: LocalMicrocompactPolicyConfig,
): ToolInputCandidate[] {
  const compactableTools = config.compactableToolNames
    ? new Set(config.compactableToolNames)
    : undefined;
  const candidates: ToolInputCandidate[] = [];

  messages.forEach((message, index) => {
    if (message.role !== "assistant" || !message.toolCalls) return;
    message.toolCalls.forEach((toolCall, toolCallIndex) => {
      if (compactableTools && !compactableTools.has(toolCall.name)) return;
      candidates.push({
        index,
        input: toolCall.input,
        toolCallId: toolCall.id,
        toolCallIndex,
      });
    });
  });

  return candidates;
}

/** 返回原引用表示无需截断。 */
function truncateToolResultContent(
  content: ModelMessageContent,
  capChars: number,
  notice: string,
): ModelMessageContent {
  if (typeof content === "string") {
    return truncateText(content, capChars, notice);
  }
  let changed = false;
  const blocks = content.map((block) => {
    if (!block || typeof block !== "object" || !("type" in block) || block.type !== "text") {
      return block;
    }
    const text = truncateText(block.text, capChars, notice);
    if (text === block.text) return block;
    changed = true;
    return { ...block, text };
  });
  return changed ? (blocks as ModelMessageContent) : content;
}

/** 递归截断对象里过长的字符串字段；返回原引用表示没有改动。 */
export function truncateToolCallInput(input: unknown, capChars: number, notice: string): unknown {
  return truncateValue(input, capChars, notice, 0);
}

function truncateValue(value: unknown, capChars: number, notice: string, depth: number): unknown {
  if (typeof value === "string") {
    return truncateText(value, capChars, notice);
  }
  if (depth >= 8 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let changed = false;
    const items = value.map((item) => {
      const next = truncateValue(item, capChars, notice, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? items : value;
  }
  let changed = false;
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const next = truncateValue(item, capChars, notice, depth + 1);
    if (next !== item) changed = true;
    output[key] = next;
  }
  return changed ? output : value;
}

function truncateText(text: string, capChars: number, notice: string): string {
  if (text.length <= capChars || text.includes(MICROCOMPACT_TRUNCATION_MARK)) return text;
  return text.slice(0, capChars) + notice.replace("{length}", String(text.length));
}

function hasMediaToolResultContent(content: ModelMessageContent): boolean {
  if (!Array.isArray(content)) return false;
  return content.some((block) => {
    if (!block || typeof block !== "object" || !("type" in block)) return false;
    // video 与 image/file 同为受保护媒体：Read 视频/图片结果不能被截断。
    return block.type === "image" || block.type === "video" || block.type === "file";
  });
}

export function isMicrocompactTruncatedText(text: string): boolean {
  return text.includes(MICROCOMPACT_TRUNCATION_MARK);
}

export function microcompactResultTextLength(content: ModelMessageContent): number {
  return modelMessageContentToText(content).length;
}

function cloneLocalMicrocompactMessage<T extends LocalMicrocompactMessage>(message: T): T {
  return {
    ...message,
    content: cloneContent(message.content),
    ...(message.toolCalls
      ? { toolCalls: message.toolCalls.map((toolCall) => ({ ...toolCall })) }
      : {}),
  };
}

function cloneContent(content: ModelMessageContent): ModelMessageContent {
  if (typeof content === "string") return content;
  return content.map((block) => {
    if ("source" in block && block.source) {
      return { ...block, source: { ...block.source } };
    }
    if ("providerOptions" in block && block.providerOptions) {
      return { ...block, providerOptions: { ...block.providerOptions } };
    }
    return { ...block };
  }) as ModelMessageContent;
}

function positiveInt(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}
