import type { ModelToolContract } from "@zcode/contracts";
import type { LocalMicrocompactPolicyConfig } from "../deps.js";
import {
  cloneModelMessageContent,
  isRuntimeAttachmentEntry,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import { buildProviderRequestMessages } from "./provider-request-messages.js";
import { maybeLocalMicrocompactMessages } from "../../compact/microcompact.js";
import {
  estimateToolDefinitionTokens,
  resolveTokenEstimateCalibration,
} from "../../compact/usage-token-calibration.js";

export interface RuntimeMicrocompactResult {
  decision: ReturnType<typeof maybeLocalMicrocompactMessages>["decision"];
  entries: readonly RuntimeMessageEntry[];
  payload?: ReturnType<typeof maybeLocalMicrocompactMessages>["payload"];
  /** 写回前按最近 provider usage 算出的本地 token 比例；写回让锚点失效后第二级仍沿用这一次的比例。 */
  tokenCalibration?: ReturnType<typeof resolveTokenEstimateCalibration>;
}

export function maybeLocalMicrocompactRuntimeEntries(input: {
  config?: LocalMicrocompactPolicyConfig;
  entries: readonly RuntimeMessageEntry[];
  lastAssistantCompletedAtMs?: number;
  nowMs?: number;
  useMidConversationSystem?: boolean;
  /** 工具定义参与 usage 校准比例的分母；不传时不做校准，退回纯本地估算。 */
  tools?: readonly ModelToolContract[];
}): RuntimeMicrocompactResult {
  const projection = buildProviderRequestMessages({
    entries: input.entries,
    applyCacheControl: false,
    useMidConversationSystem: input.useMidConversationSystem,
  });
  const tokenCalibration =
    input.tools === undefined
      ? undefined
      : resolveTokenEstimateCalibration({
          projection,
          toolDefinitionLocalTokens: estimateToolDefinitionTokens(input.tools),
        });
  const result = maybeLocalMicrocompactMessages({
    config: input.config,
    lastAssistantCompletedAtMs: input.lastAssistantCompletedAtMs,
    messages: projection.messages,
    tokenCalibration,
    // 候选分类读取权威目标身份，token 估算继续使用真实 provider 包装。
    resolveToolResultName: (message, index) => {
      const source = projection.sourceEntries[index];
      return source && !isRuntimeAttachmentEntry(source)
        ? source.message.toolName
        : message.toolName;
    },
    // 回合边界只认真实的用户消息；系统提醒等附件也会投影成 user 角色，不能算作回合。
    nowMs: input.nowMs,
  });

  if (!result.payload) {
    return {
      decision: result.decision,
      entries: input.entries,
      tokenCalibration,
    };
  }

  const entries = [...input.entries];
  const clearedToolCallIds = new Set<string>(result.payload.clearedToolCallIds);
  const truncatedInputToolCallIds = new Set<string>(
    result.payload.truncatedToolCallIds?.filter((id) => !clearedToolCallIds.has(id)) ?? [],
  );
  const clearedContentByToolCallId = new Map(
    result.messages
      .filter(
        (message) =>
          message.role === "tool" &&
          message.toolCallId &&
          clearedToolCallIds.has(message.toolCallId),
      )
      .map((message) => [message.toolCallId!, cloneModelMessageContent(message.content)]),
  );
  const truncatedInputByToolCallId = new Map<string, unknown>();
  for (const message of result.messages) {
    for (const toolCall of message.toolCalls ?? []) {
      if (truncatedInputToolCallIds.has(toolCall.id)) {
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
    // microcompact 只改被清理的 tool result；对该 entry 做 copy-on-write，
    // 避免为了保护 MessageHistory 的只读借用而深拷贝整段历史。
    entries[index] = {
      ...entry,
      message: {
        ...entry.message,
        content: clearedContent,
      },
    };
  }

  return {
    decision: result.decision,
    entries,
    payload: result.payload,
    tokenCalibration,
  };
}
