import type { ModelToolContract } from "@zcode/contracts";
import { MicrocompactStrategy, MicrocompactTrigger } from "@zcode/contracts";
import type { LocalMicrocompactPolicyConfig } from "../deps.js";
import {
  cloneModelMessageContent,
  isRuntimeAttachmentEntry,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import { buildProviderRequestMessages } from "./provider-request-messages.js";
import {
  DEFAULT_MICROCOMPACT_PROTECTED_MESSAGES,
  maybeLocalMicrocompactMessages,
  type LocalMicrocompactBoundaryPayload,
} from "../../compact/microcompact.js";
import { resolveProtectedEntryStartIndex } from "../../compact/protected-zone.js";
import { estimateEntryTokenCounts } from "../../compact/drop-oldest-turns.js";
import {
  calibrateLocalTokens,
  estimateToolDefinitionTokens,
  resolveTokenEstimateCalibration,
} from "../../compact/usage-token-calibration.js";

export interface RuntimeMicrocompactResult {
  decision: ReturnType<typeof maybeLocalMicrocompactMessages>["decision"];
  entries: readonly RuntimeMessageEntry[];
  payload?: LocalMicrocompactBoundaryPayload;
  /** 写回前按最近 provider usage 算出的本地 token 比例；写回让锚点失效后后续步骤仍沿用这一次的比例。 */
  tokenCalibration?: ReturnType<typeof resolveTokenEstimateCalibration>;
  removedReasoningBlocks?: number;
}

export function maybeLocalMicrocompactRuntimeEntries(input: {
  config?: LocalMicrocompactPolicyConfig;
  entries: readonly RuntimeMessageEntry[];
  lastAssistantCompletedAtMs?: number;
  nowMs?: number;
  useMidConversationSystem?: boolean;
  /** 工具定义参与 usage 校准比例的分母；不传时不做校准，退回纯本地估算。 */
  tools?: readonly ModelToolContract[];
  /** 流水线起始时算好的校准，步骤 1 与后续步骤复用同一 scale。 */
  tokenCalibration?: ReturnType<typeof resolveTokenEstimateCalibration>;
}): RuntimeMicrocompactResult {
  const projection = buildProviderRequestMessages({
    entries: input.entries,
    applyCacheControl: false,
    useMidConversationSystem: input.useMidConversationSystem,
  });
  const tokenCalibration =
    input.tokenCalibration ??
    (input.tools === undefined
      ? undefined
      : resolveTokenEstimateCalibration({
          projection,
          toolDefinitionLocalTokens: estimateToolDefinitionTokens(input.tools),
        }));

  // 统一保护区口径：按运行时原始对话条目计数，再把边界映射到 provider 投影消息。
  const protectedEntryStartIndex = resolveProtectedEntryStartIndex(
    input.entries,
    positiveInt(input.config?.protectedMessages) ?? DEFAULT_MICROCOMPACT_PROTECTED_MESSAGES,
  );
  const protectedEntries = new Set(input.entries.slice(protectedEntryStartIndex));
  let projectedProtectedStartIndex = projection.messages.length;
  projection.sourceEntries.forEach((source, projectedIndex) => {
    if (source && protectedEntries.has(source)) {
      projectedProtectedStartIndex = Math.min(projectedProtectedStartIndex, projectedIndex);
    }
  });

  const result = maybeLocalMicrocompactMessages({
    config: input.config,
    lastAssistantCompletedAtMs: input.lastAssistantCompletedAtMs,
    messages: projection.messages,
    tokenCalibration,
    protectedStartIndex: projectedProtectedStartIndex,
    resolveToolResultName: (message, index) => {
      const source = projection.sourceEntries[index];
      return source && !isRuntimeAttachmentEntry(source)
        ? source.message.toolName
        : message.toolName;
    },
    nowMs: input.nowMs,
  });

  const trigger: MicrocompactTrigger | undefined = result.decision.trigger;
  if (!trigger) {
    return {
      decision: result.decision,
      entries: input.entries,
      tokenCalibration,
    };
  }

  let entries = [...input.entries];
  if (result.payload) {
    entries = applyToolTruncationToEntries({
      entries,
      messages: result.messages,
      payload: result.payload,
    });
  }

  // 新增：保护区外 reasoning 整块移除（不改签名/providerOptions；保护区内原样保留）。
  let removedReasoningBlocks = 0;
  const removedEntryIndexes = new Set<number>();
  for (let index = 0; index < entries.length && index < protectedEntryStartIndex; index += 1) {
    const entry = entries[index]!;
    if (isRuntimeAttachmentEntry(entry) || entry.message.role !== "assistant") continue;
    const content = entry.message.content;
    if (typeof content === "string" || !Array.isArray(content)) continue;
    const filtered = content.filter((block) => {
      if (block && typeof block === "object" && "type" in block && block.type === "reasoning") {
        removedReasoningBlocks += 1;
        return false;
      }
      return true;
    });
    if (filtered.length === content.length) continue;
    const toolCalls = entry.message.toolCalls ?? [];
    if (filtered.length === 0 && toolCalls.length === 0) {
      removedEntryIndexes.add(index);
      entries[index] = entry;
      continue;
    }
    entries[index] = {
      ...entry,
      message: { ...entry.message, content: filtered },
    };
  }
  if (removedEntryIndexes.size > 0) {
    entries = entries.filter((_, index) => !removedEntryIndexes.has(index));
  }

  if (!result.payload && removedReasoningBlocks === 0) {
    return {
      decision: result.decision,
      entries: input.entries,
      tokenCalibration,
    };
  }

  const preTokenCount = result.decision.estimatedTokenCount;
  const postLocalTokens = estimateEntryTokenCounts(
    entries,
    input.useMidConversationSystem,
  ).reduce((total, count) => total + count, 0);
  const postTokenCount = calibrateLocalTokens(postLocalTokens, tokenCalibration);
  const tokensSaved = Math.max(0, preTokenCount - postTokenCount);
  const payload: LocalMicrocompactBoundaryPayload = {
    clearedMessageCount: result.payload?.clearedMessageCount ?? 0,
    clearedToolCallIds: result.payload?.clearedToolCallIds ?? [],
    keptToolCallIds: result.payload?.keptToolCallIds ?? [],
    postMicrocompactTokenCount: postTokenCount,
    preMicrocompactTokenCount: preTokenCount,
    strategy: MicrocompactStrategy.LocalToolIoTruncate,
    tokensSaved,
    trigger: result.payload?.trigger ?? trigger,
    truncatedToolCallIds: result.payload?.truncatedToolCallIds ?? [],
  };

  return {
    decision: {
      ...result.decision,
      reason: "applied",
      estimatedTokenCount: preTokenCount,
      trigger: payload.trigger,
    },
    entries,
    payload,
    tokenCalibration,
    ...(removedReasoningBlocks > 0 ? { removedReasoningBlocks } : {}),
  };
}

function applyToolTruncationToEntries(input: {
  entries: RuntimeMessageEntry[];
  messages: ReturnType<typeof maybeLocalMicrocompactMessages>["messages"];
  payload: LocalMicrocompactBoundaryPayload;
}): RuntimeMessageEntry[] {
  const entries = [...input.entries];
  const clearedToolCallIds = new Set<string>(input.payload.clearedToolCallIds);
  const truncatedInputByIds = new Set<string>(input.payload.truncatedToolCallIds ?? []);
  for (const id of clearedToolCallIds) truncatedInputByIds.add(id);
  const clearedContentByToolCallId = new Map(
    input.messages
      .filter(
        (message) =>
          message.role === "tool" &&
          message.toolCallId &&
          clearedToolCallIds.has(message.toolCallId),
      )
      .map((message) => [message.toolCallId!, cloneModelMessageContent(message.content)]),
  );
  const truncatedInputByToolCallId = new Map<string, unknown>();
  for (const message of input.messages) {
    for (const toolCall of message.toolCalls ?? []) {
      if (truncatedInputByIds.has(toolCall.id)) {
        truncatedInputByToolCallId.set(toolCall.id, toolCall.input);
      }
    }
  }

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (isRuntimeAttachmentEntry(entry)) continue;
    if (entry.message.role === "assistant" && entry.message.toolCalls) {
      let changed = false;
      const toolCalls = entry.message.toolCalls.map((toolCall) => {
        const input = truncatedInputByToolCallId.get(toolCall.id);
        if (input === undefined) return toolCall;
        changed = true;
        return { ...toolCall, input: input as typeof toolCall.input };
      });
      if (!changed) continue;
      entries[index] = { ...entry, message: { ...entry.message, toolCalls } };
      continue;
    }
    if (entry.message.role !== "tool" || !entry.message.toolCallId) continue;
    const clearedContent = clearedContentByToolCallId.get(entry.message.toolCallId);
    if (!clearedContent) continue;
    entries[index] = {
      ...entry,
      message: {
        ...entry.message,
        content: clearedContent,
      },
    };
  }
  return entries;
}

function positiveInt(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.floor(value);
}
