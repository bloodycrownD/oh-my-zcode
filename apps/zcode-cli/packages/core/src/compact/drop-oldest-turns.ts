import {
  isRuntimeAttachmentEntry,
  systemReminderAttachmentEntry,
} from "../agent/message-history.js";
import type { RuntimeMessageEntry } from "../agent/message-history.js";
import { buildProviderRequestMessages } from "../runtime/helpers/provider-request-messages.js";
import { CoreErrorType, createCoreError } from "../runtime/deps.js";
import { estimateMessageTokens } from "./manual.js";

export const CONTEXT_COMPRESSION_TRUNCATED_NOTICE = "【消息被截断，更多消息请调用 History 恢复】";
export const CONTEXT_COMPRESSION_COMPRESSED_NOTICE =
  "【消息被压缩，需要调用 History 工具恢复记忆】";
export const CONTEXT_COMPRESSION_TRUNCATED_NOTICE_WITHOUT_HISTORY =
  "【消息被截断，更早的消息不在上下文中】";
export const CONTEXT_COMPRESSION_COMPRESSED_NOTICE_WITHOUT_HISTORY = "【消息被压缩】";
export const CONTEXT_COMPRESSION_PROTECTED_ZONE_ERROR_MESSAGE = "保护区与固定开销超过初始阈值";

export interface DropOldestTurnsInput {
  entries: readonly RuntimeMessageEntry[];
  baselineTokens: number;
  /** 保护区：最近多少条消息不裁不截。 */
  protectedMessages: number;
  useMidConversationSystem?: boolean;
  /** 不看初始阈值，把保护区之外的回合全部截掉（提示过长恢复的最后手段）。 */
  dropAllRemovable?: boolean;
}

export interface DropOldestTurnsResult {
  entries: RuntimeMessageEntry[];
  droppedTurnCount: number;
  droppedEntryCount: number;
  preTokenCount: number;
  postTokenCount: number;
}

/** 保护区（最近 N 条消息）加上固定开销都装不进初始阈值：和固定开销超限同样处理，直接报错。 */
export function throwProtectedZoneExceeded(input: {
  postTokenCount: number;
  baselineTokens: number;
  protectedMessages: number;
}): never {
  // 数值字段名避开 "token" 字样，否则日志脱敏会把排查数字替换成 [Redacted]。
  throw createCoreError(
    CoreErrorType.ModelError,
    `${CONTEXT_COMPRESSION_PROTECTED_ZONE_ERROR_MESSAGE}：保护区（最近 ${input.protectedMessages} 条消息）与固定开销约 ${input.postTokenCount} tokens，初始阈值 ${input.baselineTokens} tokens；请调大初始阈值或减小保护区消息数`,
    {
      context: {
        providerCode: "context_compression_protected_zone_exceeded",
        reason: "context_compression_protected_zone_exceeded",
        source: "compaction",
        keptEstimate: input.postTokenCount,
        baselineEstimate: input.baselineTokens,
        protectedMessages: input.protectedMessages,
      },
      recoverable: false,
    },
  );
}

/**
 * 第二级程序化压缩：从最早的回合开始整回合移除，直到估算占用不超过初始阈值，或者已经砍到
 * 保护区边缘。保护区是最近 N 条消息；与保护区重叠的那个回合整体保留，不会砍出半个回合。
 * 砍到保护区边缘仍超过初始阈值时直接报错（dropAllRemovable 除外）。
 */
export function dropOldestTurnsForRequest(input: DropOldestTurnsInput): DropOldestTurnsResult {
  const tokenCounts = estimateEntryTokenCounts(input.entries, input.useMidConversationSystem);
  const preTokenCount = tokenCounts.reduce((total, count) => total + count, 0);
  const protectedStartIndex = resolveDropProtectedStartIndex(
    input.entries,
    input.protectedMessages,
  );
  const empty: DropOldestTurnsResult = {
    entries: [...input.entries],
    droppedTurnCount: 0,
    droppedEntryCount: 0,
    preTokenCount,
    postTokenCount: preTokenCount,
  };
  const removableEnds = findTurnStartIndexes(input.entries).filter(
    (index) => index < protectedStartIndex,
  );
  const removableStart = removableEnds[0];
  if (removableStart === undefined) {
    assertWithinBaseline(input, preTokenCount);
    return empty;
  }

  let total = preTokenCount;
  let droppedTurnCount = 0;
  let cutEnd = removableStart;
  for (let index = 0; index < removableEnds.length; index += 1) {
    const shouldDrop = input.dropAllRemovable === true || total > input.baselineTokens;
    if (!shouldDrop) break;
    const from = removableEnds[index];
    const to = index + 1 < removableEnds.length ? removableEnds[index + 1] : protectedStartIndex;
    for (let entryIndex = from; entryIndex < to; entryIndex += 1) {
      total -= tokenCounts[entryIndex] ?? 0;
    }
    droppedTurnCount += 1;
    cutEnd = to;
  }
  assertWithinBaseline(input, total);
  if (droppedTurnCount === 0) return empty;

  return {
    entries: [...input.entries.slice(0, removableStart), ...input.entries.slice(cutEnd)],
    droppedTurnCount,
    droppedEntryCount: cutEnd - removableStart,
    preTokenCount,
    postTokenCount: total,
  };
}

function assertWithinBaseline(input: DropOldestTurnsInput, total: number): void {
  if (input.dropAllRemovable !== true && total > input.baselineTokens) {
    throwProtectedZoneExceeded({
      postTokenCount: total,
      baselineTokens: input.baselineTokens,
      protectedMessages: input.protectedMessages,
    });
  }
}

/**
 * 最近 N 条消息是保护区；保护区落在哪个回合里，那个回合从头开始全部保留。
 * 保护区之前没有任何回合起点时，全部保留。
 */
function resolveDropProtectedStartIndex(
  entries: readonly RuntimeMessageEntry[],
  protectedMessages: number,
): number {
  const zoneStart = Math.max(0, entries.length - Math.max(0, Math.floor(protectedMessages)));
  const boundaries = findTurnStartIndexes(entries);
  let containing: number | undefined;
  for (const index of boundaries) {
    if (index > zoneStart) break;
    containing = index;
  }
  return containing ?? boundaries[0] ?? entries.length;
}

/** 生成请求侧的两条提示；没有发生对应级别时返回空数组。 */
export function buildContextCompressionNoticeEntries(input: {
  compressed: boolean;
  truncated: boolean;
  hasHistoryTool: boolean;
}): { truncatedNotice?: RuntimeMessageEntry; compressedNotice?: RuntimeMessageEntry } {
  const truncatedText = input.hasHistoryTool
    ? CONTEXT_COMPRESSION_TRUNCATED_NOTICE
    : CONTEXT_COMPRESSION_TRUNCATED_NOTICE_WITHOUT_HISTORY;
  const compressedText = input.hasHistoryTool
    ? CONTEXT_COMPRESSION_COMPRESSED_NOTICE
    : CONTEXT_COMPRESSION_COMPRESSED_NOTICE_WITHOUT_HISTORY;
  return {
    ...(input.truncated
      ? { truncatedNotice: systemReminderAttachmentEntry("context_compression", truncatedText) }
      : {}),
    ...(input.compressed
      ? { compressedNotice: systemReminderAttachmentEntry("context_compression", compressedText) }
      : {}),
  };
}

/** 把「被截断」提示放到剩余对话的最前面（上下文前缀之后）。 */
export function insertTruncatedNotice(
  entries: readonly RuntimeMessageEntry[],
  notice: RuntimeMessageEntry,
): RuntimeMessageEntry[] {
  const firstTurnStart = findTurnStartIndexes(entries)[0];
  if (firstTurnStart === undefined) return [...entries];
  return [...entries.slice(0, firstTurnStart), notice, ...entries.slice(firstTurnStart)];
}

export function findTurnStartIndexes(entries: readonly RuntimeMessageEntry[]): number[] {
  const indexes: number[] = [];
  entries.forEach((entry, index) => {
    if (isRuntimeAttachmentEntry(entry)) return;
    if (entry.message.role !== "user") return;
    // 系统提醒等合成用户消息也会落成 user 角色；只有真实用户消息才算回合起点。
    if (entry.metadata && entry.metadata.source !== "real_user") return;
    indexes.push(index);
  });
  return indexes;
}

export function estimateEntryTokenCounts(
  entries: readonly RuntimeMessageEntry[],
  useMidConversationSystem: boolean | undefined,
): number[] {
  const entryIndexes = new Map<RuntimeMessageEntry, number>();
  entries.forEach((entry, index) => entryIndexes.set(entry, index));
  const counts = Array.from<number>({ length: entries.length }).fill(0);
  const projection = buildProviderRequestMessages({
    entries,
    applyCacheControl: false,
    useMidConversationSystem,
  });
  projection.messages.forEach((message, index) => {
    const source = projection.sourceEntries[index];
    if (!source) return;
    const entryIndex = entryIndexes.get(source);
    if (entryIndex === undefined) return;
    counts[entryIndex] += estimateMessageTokens([message]);
  });
  return counts;
}
