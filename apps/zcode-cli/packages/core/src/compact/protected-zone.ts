import { isRuntimeAttachmentEntry, type RuntimeMessageEntry } from "../agent/message-history.js";

/**
 * 参与保护区计数的原始对话条目：user/assistant/tool，排除附件、system 与合成提醒/摘要消息。
 * 合成摘要（compact_summary）虽水合为 user 消息，但不占保护区名额。
 */
export function isProtectedCountableEntry(entry: RuntimeMessageEntry): boolean {
  if (isRuntimeAttachmentEntry(entry)) return false;
  const role = entry.message.role;
  if (role !== "user" && role !== "assistant" && role !== "tool") return false;
  const source = entry.metadata?.source;
  if (source !== undefined && source !== "real_user") return false;
  return true;
}

/**
 * 统一保护区起点（entries 数组下标）：最近 protectedMessages 条原始对话消息整体保护；
 * 若边界切入 assistant toolCalls + 紧随 tool 结果组，把整组保护起点前移到该 assistant。
 */
export function resolveProtectedEntryStartIndex(
  entries: readonly RuntimeMessageEntry[],
  protectedMessages: number,
): number {
  const countableIndices: number[] = [];
  entries.forEach((entry, index) => {
    if (isProtectedCountableEntry(entry)) countableIndices.push(index);
  });
  const zoneSize = Math.max(0, Math.floor(Number.isFinite(protectedMessages) ? protectedMessages : 0));
  if (zoneSize === 0 || countableIndices.length === 0) return entries.length;
  let start =
    countableIndices[Math.max(0, countableIndices.length - zoneSize)] ?? entries.length;

  // toolCallId → 结果条目下标；跨保护区边界的工具组整体保留（保护优先）。
  const resultIndicesByCallId = new Map<string, number[]>();
  entries.forEach((entry, index) => {
    if (isRuntimeAttachmentEntry(entry) || entry.message.role !== "tool") return;
    const id = entry.message.toolCallId;
    if (!id) return;
    const list = resultIndicesByCallId.get(id) ?? [];
    list.push(index);
    resultIndicesByCallId.set(id, list);
  });

  let changed = true;
  while (changed && start > 0) {
    changed = false;
    for (let index = start - 1; index >= 0; index -= 1) {
      const entry = entries[index]!;
      if (isRuntimeAttachmentEntry(entry) || entry.message.role !== "assistant") continue;
      const crosses = (entry.message.toolCalls ?? []).some((toolCall) =>
        (resultIndicesByCallId.get(toolCall.id) ?? []).some((resultIndex) => resultIndex >= start),
      );
      if (!crosses) continue;
      start = index;
      changed = true;
      break;
    }
  }
  return start;
}
