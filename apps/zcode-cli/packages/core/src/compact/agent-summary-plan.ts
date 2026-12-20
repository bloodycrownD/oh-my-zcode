import type { MessageId } from "@zcode/contracts";
import { estimateTokens } from "../context/utils.js";
import { resolveProtectedEntryStartIndex } from "./protected-zone.js";
import {
  isOriginalTextConversationEntry,
  visibleTextContent,
  visibleTextContentRaw,
} from "./truncate-old-text.js";
import {
  isCompactSummaryRuntimeEntry,
  type RuntimeMessageEntry,
} from "../agent/message-history.js";
import {
  scaleLocalTokens,
  type TokenEstimateCalibration,
} from "./usage-token-calibration.js";

export const MAX_AGENT_SUMMARY_BATCHES = 64;

export interface AgentSummaryCandidate {
  /** 在运行时 entries 数组中的原始下标；保护区外候选。 */
  index: number;
  sourceMessageId?: MessageId;
  /** 兼容旧调用方的别名；新代码使用 sourceMessageId。 */
  messageId?: MessageId;
  historyPath?: string;
  role: "user" | "assistant";
  text: string;
  tokens: number;
  /** 上一轮活跃 compact_summary 摘要作为候选，随新消息一起合并进新摘要。 */
  origin?: "compact_summary";
}

export interface AgentSummaryBatch {
  batchIndex: number;
  firstCandidateIndex: number;
  lastCandidateIndex: number;
  candidates: AgentSummaryCandidate[];
}

/**
 * 按统一保护区口径从运行条目里收集可总结候选：保护区外原始 user/assistant 可见文本，
 * 以及当前活跃的 compact_summary 摘要（带 origin=compact_summary）。
 * 其他合成占位、附件、system 与工具条目跳过；按运行顺序从老到新返回。
 */
export function collectAgentSummaryCandidates(
  entries: readonly RuntimeMessageEntry[],
  protectedMessages: number,
  tokenCalibration?: TokenEstimateCalibration,
): AgentSummaryCandidate[] {
  const protectedFromIndex = resolveProtectedEntryStartIndex(entries, protectedMessages);
  const candidates: AgentSummaryCandidate[] = [];
  for (let index = 0; index < protectedFromIndex; index += 1) {
    const entry = entries[index]!;
    if (entry.kind === "attachment") continue;
    if (entry.message.role !== "user" && entry.message.role !== "assistant") continue;
    const isPriorSummary = isCompactSummaryRuntimeEntry(entry);
    if (!isPriorSummary && !isOriginalTextConversationEntry(entry)) continue;
    const text = (isPriorSummary
      ? visibleTextContentRaw(entry)
      : visibleTextContent(entry)
    ).trim();
    if (!text) continue;
    const sourceMessageId = entry.sourceMessageId;
    candidates.push({
      index,
      ...(sourceMessageId ? { sourceMessageId } : {}),
      role: entry.message.role,
      text,
      tokens: scaleLocalTokens(estimateTokens(text), tokenCalibration),
      ...(isPriorSummary ? { origin: "compact_summary" as const } : {}),
    });
  }
  return candidates;
}

/** 按从老到新的顺序贪心聚合成批；单条超过上限时独立成批，不跨候选拆分。 */
export function planAgentSummaryBatches(
  candidates: readonly AgentSummaryCandidate[],
  aggregateTokens: number,
): AgentSummaryBatch[] {
  const limit = Math.max(1, Math.floor(aggregateTokens));
  const batches: AgentSummaryBatch[] = [];
  let current: AgentSummaryCandidate[] = [];
  let currentTokens = 0;
  const flush = () => {
    if (current.length === 0) return;
    batches.push({
      batchIndex: batches.length,
      firstCandidateIndex: current[0]!.index,
      lastCandidateIndex: current.at(-1)!.index,
      candidates: current,
    });
    current = [];
    currentTokens = 0;
  };
  for (const candidate of candidates) {
    const tokens = candidate.tokens ?? estimateTokens(candidate.text);
    if (current.length > 0 && currentTokens + tokens > limit) flush();
    current.push(candidate);
    currentTokens += tokens;
    if (currentTokens >= limit) flush();
  }
  flush();
  return batches;
}
