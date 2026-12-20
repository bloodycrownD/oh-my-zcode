import {
  isRuntimeAttachmentEntry,
  systemReminderAttachmentEntry,
  type RuntimeMessageEntry,
  type RuntimeMessageMessageEntry,
} from "../agent/message-history.js";
import { resolveProtectedEntryStartIndex } from "./protected-zone.js";

export const OLD_TOOLS_REMOVED_MARK = "[工具记录已移除";
export const OLD_TOOLS_REMOVED_NOTICE =
  "[工具记录已移除] 较早的工具调用记录已移除，更多内容请使用 History 工具读取原文。";
export const OLD_TOOLS_REMOVED_NOTICE_WITHOUT_HISTORY = "[工具记录已移除] 较早的工具调用记录已移除。";

export interface RemoveOldToolsResult {
  entries: RuntimeMessageEntry[];
  removedToolCallCount: number;
  removedToolCallIdList: string[];
  removedEntryCount: number;
  changed: boolean;
}

/**
 * 步骤 2：成对移除保护区外的工具调用与对应工具结果，每个连续区段前插一条合成 user 提醒占位。
 * 跨保护区的工具组整组保留（保护优先）；不修改会话库、不写入 system 角色消息。
 */
export function removeOldToolEntries(input: {
  entries: readonly RuntimeMessageEntry[];
  protectedMessages: number;
  hasHistoryTool: boolean;
}): RemoveOldToolsResult {
  const protectedFromIndex = resolveProtectedEntryStartIndex(
    input.entries,
    input.protectedMessages,
  );
  const resultIndicesByCallId = new Map<string, number[]>();
  input.entries.forEach((entry, index) => {
    if (isRuntimeAttachmentEntry(entry) || entry.message.role !== "tool") return;
    const id = entry.message.toolCallId;
    if (!id) return;
    const list = resultIndicesByCallId.get(id) ?? [];
    list.push(index);
    resultIndicesByCallId.set(id, list);
  });

  const removeCallIds = new Set<string>();
  input.entries.forEach((entry, index) => {
    if (index >= protectedFromIndex) return;
    if (isRuntimeAttachmentEntry(entry) || entry.message.role !== "assistant") return;
    for (const toolCall of entry.message.toolCalls ?? []) {
      const resultIndices = resultIndicesByCallId.get(toolCall.id) ?? [];
      // 结果在保护区内（或调用在保护区内）时整组保留；无结果的旧调用可移除。
      if (resultIndices.some((resultIndex) => resultIndex >= protectedFromIndex)) continue;
      removeCallIds.add(toolCall.id);
    }
  });

  if (removeCallIds.size === 0) {
    return {
      entries: [...input.entries],
      removedToolCallCount: 0,
      removedToolCallIdList: [],
      removedEntryCount: 0,
      changed: false,
    };
  }

  const notice = input.hasHistoryTool ? OLD_TOOLS_REMOVED_NOTICE : OLD_TOOLS_REMOVED_NOTICE_WITHOUT_HISTORY;
  const output: RuntimeMessageEntry[] = [];
  const removedToolCallIdList: string[] = [];
  let removedEntryCount = 0;
  let inRemovedSpan = false;

  const startSpan = () => {
    if (inRemovedSpan) return;
    inRemovedSpan = true;
    const previous = output.at(-1);
    const alreadyNotice =
      previous &&
      isRuntimeAttachmentEntry(previous) &&
      previous.metadata.source === "context_compression" &&
      previous.content.includes(OLD_TOOLS_REMOVED_MARK);
    if (!alreadyNotice) {
      output.push(systemReminderAttachmentEntry("context_compression", notice));
    }
  };

  for (let index = 0; index < input.entries.length; index += 1) {
    const entry = input.entries[index]!;
    if (index >= protectedFromIndex) {
      output.push(entry);
      continue;
    }
    if (isRuntimeAttachmentEntry(entry)) {
      output.push(entry);
      continue;
    }

    if (entry.message.role === "assistant") {
      const calls = entry.message.toolCalls ?? [];
      const keptCalls = calls.filter((toolCall) => !removeCallIds.has(toolCall.id));
      if (keptCalls.length === calls.length) {
        inRemovedSpan = false;
        output.push(entry);
        continue;
      }
      startSpan();
      for (const toolCall of calls) {
        if (removeCallIds.has(toolCall.id)) removedToolCallIdList.push(toolCall.id);
      }
      removedEntryCount += 1;
      const { toolCalls: _removed, ...messageWithoutCalls } = entry.message;
      const updatedMessage: RuntimeMessageMessageEntry["message"] = {
        ...messageWithoutCalls,
        ...(keptCalls.length > 0 ? { toolCalls: keptCalls } : {}),
      };
      if (!hasRemainingAssistantContent(updatedMessage.content, keptCalls.length > 0)) {
        continue;
      }
      output.push({ ...entry, message: updatedMessage });
      continue;
    }

    if (entry.message.role === "tool") {
      if (entry.message.toolCallId && removeCallIds.has(entry.message.toolCallId)) {
        startSpan();
        removedEntryCount += 1;
        continue;
      }
      inRemovedSpan = false;
      output.push(entry);
      continue;
    }

    // user / system 等非工具条目结束当前被移除区段。
    inRemovedSpan = false;
    output.push(entry);
  }

  return {
    entries: output,
    removedToolCallCount: removedToolCallIdList.length,
    removedToolCallIdList,
    removedEntryCount,
    changed: true,
  };
}

function hasRemainingAssistantContent(
  content: RuntimeMessageMessageEntry["message"]["content"],
  hasToolCalls: boolean,
): boolean {
  if (hasToolCalls) return true;
  if (typeof content === "string") return content.trim().length > 0;
  return content.some((block) => {
    if (!block || typeof block !== "object" || !("type" in block)) return false;
    if (block.type === "text") return block.text.trim().length > 0;
    return block.type !== "reasoning";
  });
}
