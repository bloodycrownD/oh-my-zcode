import {
  isRuntimeAttachmentEntry,
  systemReminderAttachmentEntry,
} from "../agent/message-history.js";
import type { RuntimeMessageEntry } from "../agent/message-history.js";
import { persistedTokenUsageBaseline } from "../agent/message-history-usage.js";
import { buildProviderRequestMessages } from "../runtime/helpers/provider-request-messages.js";
import { estimateMessageTokens } from "./manual.js";
import {
  calibrateLocalTokens,
  resolveTokenEstimateCalibration,
  type TokenEstimateCalibration,
} from "./usage-token-calibration.js";

export const CONTEXT_COMPRESSION_TRUNCATED_NOTICE = "【消息被截断，更多消息请调用 History 恢复】";
export const CONTEXT_COMPRESSION_COMPRESSED_NOTICE =
  "【消息被压缩，需要调用 History 工具恢复记忆】";
export const CONTEXT_COMPRESSION_TRUNCATED_NOTICE_WITHOUT_HISTORY =
  "【消息被截断，更早的消息不在上下文中】";
export const CONTEXT_COMPRESSION_COMPRESSED_NOTICE_WITHOUT_HISTORY = "【消息被压缩】";
export interface DropOldestTurnsInput {
  entries: readonly RuntimeMessageEntry[];
  baselineTokens: number;
  /** 保护区：最近多少条消息不裁不截。 */
  protectedMessages: number;
  useMidConversationSystem?: boolean;
  /** 不看初始阈值，把保护区之外能截的消息全部截掉（提示过长恢复的最后手段）。 */
  dropAllRemovable?: boolean;
  /** 最近请求 provider usage 校准出的本地 token 比例；无锚点时省略，退回纯本地估算。 */
  tokenCalibration?: TokenEstimateCalibration;
}

export interface DropOldestTurnsResult {
  entries: RuntimeMessageEntry[];
  /** 被截掉的回合数：截掉的 user 消息数与 assistant 消息数取大；0 表示没有截。 */
  droppedTurnCount: number;
  /** 被截掉的条目总数。 */
  droppedEntryCount: number;
  preTokenCount: number;
  postTokenCount: number;
}

/**
 * 第二级程序化压缩：按消息截断。从最早可截的消息开始往后截，直到估算占用不超过初始阈值，
 * 或者截到保护区（最近 N 条消息）边缘。按消息而不是按回合：代理式会话里一个用户回合可以有
 * 上百条消息，整回合保护会让第二级一条都截不掉。截断点不落在工具结果上（工具结果必须紧跟
 * 带对应调用的 assistant 消息），落点是工具结果时退回它所属的 assistant 消息整体保留。
 * 截到保护区边缘仍超过初始阈值时不报错，照常发送、接受略超。
 */
export function dropOldestTurnsForRequest(input: DropOldestTurnsInput): DropOldestTurnsResult {
  const tokenCounts = estimateEntryTokenCounts(input.entries, input.useMidConversationSystem);
  const localPreTokenCount = tokenCounts.reduce((total, count) => total + count, 0);
  const calibration = input.tokenCalibration;
  const preTokenCount = calibrateLocalTokens(localPreTokenCount, calibration);
  const empty: DropOldestTurnsResult = {
    entries: [...input.entries],
    droppedTurnCount: 0,
    droppedEntryCount: 0,
    preTokenCount,
    postTokenCount: preTokenCount,
  };
  const droppable = resolveDroppableRange(input.entries, input.protectedMessages);
  if (!droppable) return empty;

  const scale = calibration?.scale ?? 1;
  // 有 usage 校准比例时按浮点比例累减（包括工具定义固定开销），最后再取整上报。
  let total = calibration
    ? (localPreTokenCount + calibration.fixedLocalTokens) * scale
    : localPreTokenCount;
  let cutEnd = droppable.first;
  let droppedAssistantCount = 0;
  let droppedUserCount = 0;
  for (let index = droppable.first; index < droppable.last; index += 1) {
    const role = cuttableMessageRole(input.entries[index]!);
    if (!role) continue;
    const shouldDrop = input.dropAllRemovable === true || total > input.baselineTokens;
    if (!shouldDrop) break;
    total -= (tokenCounts[index] ?? 0) * scale;
    cutEnd = index + 1;
    if (role === "assistant") droppedAssistantCount += 1;
    else if (role === "user") droppedUserCount += 1;
  }
  if (cutEnd === droppable.first) return empty;

  // 截断点落在工具结果上：退回到它所属的 assistant 消息，整体保留（中间的附件与 system 不算）。
  while (cutEnd > droppable.first) {
    const entry = input.entries[cutEnd]!;
    if (
      !isRuntimeAttachmentEntry(entry) &&
      entry.message.role !== "system" &&
      entry.message.role !== "tool"
    )
      break;
    cutEnd -= 1;
  }
  const kept = [...input.entries.slice(0, droppable.first), ...input.entries.slice(cutEnd)];
  const keptLocalTokens = kept.reduce(
    (sum, _entry, index) =>
      sum + (tokenCounts[index < droppable.first ? index : index - droppable.first + cutEnd] ?? 0),
    0,
  );
  return {
    entries: kept,
    droppedTurnCount: Math.max(1, droppedAssistantCount, droppedUserCount),
    droppedEntryCount: input.entries.length - kept.length,
    preTokenCount,
    postTokenCount: calibrateLocalTokens(keptLocalTokens, calibration),
  };
}

/**
 * 可截范围 [first, last)：第一条非 system 的消息到保护区起点之间。
 * 附件（上下文前缀、系统提醒）与 system 条目不截；保护区按消息条数计，附件与 system 不算。
 * 没有可截消息时返回 undefined。
 */
function resolveDroppableRange(
  entries: readonly RuntimeMessageEntry[],
  protectedMessages: number,
): { first: number; last: number } | undefined {
  const messages: number[] = [];
  entries.forEach((entry, index) => {
    if (!cuttableMessageRole(entry)) return;
    messages.push(index);
  });
  const first = messages[0];
  if (first === undefined) return undefined;
  const zoneSize = Math.max(0, Math.floor(protectedMessages));
  const last = messages[Math.max(0, messages.length - zoneSize)];
  return last === undefined || last <= first ? undefined : { first, last };
}

/** 参与截断与保护区计数的条目：非附件、非 system 的消息；返回它的角色，其余返回 undefined。 */
function cuttableMessageRole(
  entry: RuntimeMessageEntry,
): "user" | "assistant" | "tool" | undefined {
  if (isRuntimeAttachmentEntry(entry) || entry.message.role === "system") return undefined;
  return entry.message.role;
}

function isToolResultEntry(entry: RuntimeMessageEntry): boolean {
  return !isRuntimeAttachmentEntry(entry) && entry.message.role === "tool";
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

/** 把「被截断」提示放到截断点上：第一条非 system 的消息之前（上下文前缀之后）。 */
export function insertTruncatedNotice(
  entries: readonly RuntimeMessageEntry[],
  notice: RuntimeMessageEntry,
): RuntimeMessageEntry[] {
  const cutPoint = entries.findIndex((entry) => cuttableMessageRole(entry) !== undefined);
  if (cutPoint < 0) return [...entries];
  return [...entries.slice(0, cutPoint), notice, ...entries.slice(cutPoint)];
}

export interface EntryTokenEstimate {
  tokenCounts: number[];
  /** 有 provider usage 锚点时，最近请求的 usage 与本地估算之比。 */
  calibration?: TokenEstimateCalibration;
}

export function estimateEntryTokenCountsWithUsage(
  entries: readonly RuntimeMessageEntry[],
  useMidConversationSystem: boolean | undefined,
  toolDefinitionLocalTokens?: number,
  onCalibrationRejected?: (scale: number) => void,
): EntryTokenEstimate {
  const entryIndexes = new Map<RuntimeMessageEntry, number>();
  entries.forEach((entry, index) => entryIndexes.set(entry, index));
  const counts = Array.from<number>({ length: entries.length }).fill(0);
  const projection = buildProviderRequestMessages({
    entries,
    applyCacheControl: false,
    useMidConversationSystem,
  });
  // 没有来源条目的投影消息（提醒、通知等附件单独渲染出的消息）记到不可截断的前缀条目上。
  // 校准比例的分母是投影消息总和，逐条目总和必须与它相等；之前这部分只进分母不进分子，
  // 估算值会被压低「提醒类内容占比」，真实用量越过触发线后压缩迟迟不触发。
  const unattributedSinkIndex = entries.findIndex(
    (entry) => isRuntimeAttachmentEntry(entry) || entry.message.role === "system",
  );
  const sinkIndex = unattributedSinkIndex >= 0 ? unattributedSinkIndex : 0;
  const messageTokenCounts: number[] = [];
  projection.messages.forEach((message, index) => {
    const messageTokens = estimateMessageTokens([message]);
    messageTokenCounts.push(messageTokens);
    const source = projection.sourceEntries[index];
    const entryIndex = source ? entryIndexes.get(source) : undefined;
    counts[entryIndex ?? sinkIndex] += messageTokens;
  });
  let anchorProjectionIndex: number | undefined;
  let anchorInputTokens: number | undefined;
  for (let index = projection.sourceEntries.length - 1; index >= 0; index -= 1) {
    const source = projection.sourceEntries[index];
    // 条目下标与投影下标并不总是一一对应，锚点必须按投影位置来切「上次请求的本地量」。
    if (!source || isRuntimeAttachmentEntry(source) || source.message.role !== "assistant")
      continue;
    const baseline = persistedTokenUsageBaseline(source.tokens);
    if (!baseline) continue;
    anchorProjectionIndex = index;
    anchorInputTokens = baseline.inputTokens;
    break;
  }
  const calibration =
    toolDefinitionLocalTokens === undefined || anchorProjectionIndex === undefined
      ? undefined
      : resolveTokenEstimateCalibration({
          projection,
          toolDefinitionLocalTokens,
          messageTokenCounts,
          anchorProjectionIndex,
          anchorInputTokens,
          onScaleRejected: onCalibrationRejected,
        });
  return { tokenCounts: counts, calibration };
}

export function estimateEntryTokenCounts(
  entries: readonly RuntimeMessageEntry[],
  useMidConversationSystem: boolean | undefined,
): number[] {
  return estimateEntryTokenCountsWithUsage(entries, useMidConversationSystem).tokenCounts;
}
