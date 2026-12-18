import { HISTORY_OUTPUT_MAX_BYTES, type HistoryOutput } from "@zcode/contracts";
import { formatHistoryModelContent } from "./history-format.js";

export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * 单一口径：模型文本（与 resultBudget 同一把尺）与结构化输出 JSON 都不超过硬上限，
 * 避免 resultBudget 再截一次产生第二层截断。
 */
export function outputFitsHistoryBudget(output: HistoryOutput): boolean {
  if (utf8ByteLength(JSON.stringify(output)) > HISTORY_OUTPUT_MAX_BYTES) return false;
  return utf8ByteLength(formatHistoryModelContent(output)) <= HISTORY_OUTPUT_MAX_BYTES;
}

/** 对单调变大的前缀做二分，返回使 check 成立的最长前缀产物。 */
export function longestFittingPrefix<T>(
  text: string,
  check: (prefix: string) => T | undefined,
): T | undefined {
  const whole = check(text);
  if (whole !== undefined) return whole;
  const characters = Array.from(text);
  let low = 0;
  let high = characters.length - 1;
  let best: T | undefined;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const result = check(characters.slice(0, middle).join(""));
    if (result !== undefined) {
      best = result;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}

export interface PackedHistoryItems<T> {
  items: T[];
  output: HistoryOutput;
}

/**
 * 按顺序逐项填充：装不下就停并给出 nextOffset；第一条就装不下时用 fitFirstItem
 * 截断该条本身后仍放入，标记 truncated 并跳到下一项。
 */
export function packHistoryItems<T>(
  candidates: readonly T[],
  offset: number,
  total: number,
  buildOutput: (items: T[], truncated: boolean, nextOffset: number | undefined) => HistoryOutput,
  fitFirstItem: (item: T, buildCandidate: (item: T) => HistoryOutput) => T,
): PackedHistoryItems<T> {
  if (candidates.length === 0) {
    return { items: [], output: buildOutput([], false, undefined) };
  }
  const items: T[] = [];
  const buildSingle = (item: T): HistoryOutput => buildOutput([item], true, offset + 1);
  for (const item of candidates) {
    const nextCount = items.length + 1;
    const hasMore = offset + nextCount < total;
    const nextOffset = hasMore ? offset + nextCount : undefined;
    const candidate = [...items, item];
    if (outputFitsHistoryBudget(buildOutput(candidate, hasMore, nextOffset))) {
      items.push(item);
      continue;
    }
    if (items.length === 0) {
      items.push(fitFirstItem(item, buildSingle));
      return { items, output: buildOutput(items, true, offset + 1) };
    }
    return { items, output: buildOutput(items, true, offset + items.length) };
  }
  const truncated = offset + items.length < total;
  return {
    items,
    output: buildOutput(items, truncated, truncated ? offset + items.length : undefined),
  };
}
