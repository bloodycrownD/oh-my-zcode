import { type MessageWithParts } from "@zcode/contracts";
import { truncateText } from "./utils.js";

export const MIN_TRUNCATE_REMAINING = 200;
const BLOCK_SEPARATOR = "\n\n---\n\n";
const CURSOR_PREFIX = "rsct:match:";

export interface MessageEntry {
  index: number;
  id: string;
  role: "user" | "assistant";
  created: string;
  body: string;
  message: MessageWithParts;
}

export interface MessageBlock {
  entry: MessageEntry;
  text: string;
}

export interface AssembledBlocks {
  content: string;
  fullIndexes: Set<number>;
  includedEntries: MessageEntry[];
  truncated: boolean;
}

export function assembleBlocksAscending(
  header: string,
  blocks: MessageBlock[],
  budgetChars: number,
): AssembledBlocks {
  let remaining = Math.max(0, Math.floor(budgetChars) - header.length);
  const pieces: string[] = [];
  const fullIndexes = new Set<number>();
  const includedEntries: MessageEntry[] = [];
  let truncated = false;
  for (const block of blocks) {
    const separator = pieces.length > 0 ? BLOCK_SEPARATOR : "";
    const piece = separator + block.text;
    if (piece.length <= remaining) {
      pieces.push(piece);
      remaining -= piece.length;
      fullIndexes.add(block.entry.index);
      includedEntries.push(block.entry);
      continue;
    }
    if (remaining > MIN_TRUNCATE_REMAINING) {
      pieces.push(truncateText(piece, remaining));
      includedEntries.push(block.entry);
    }
    truncated = true;
    break;
  }
  return {
    content: `${header}${pieces.join("")}`,
    fullIndexes,
    includedEntries,
    truncated: truncated || includedEntries.length < blocks.length,
  };
}

export function assembleBlocksNewestFirst(
  header: string,
  blocks: MessageBlock[],
  budgetChars: number,
): AssembledBlocks {
  // 多扣一个分隔符，保证 partial 块拼接后总长仍在预算内。
  let remaining = Math.max(0, Math.floor(budgetChars) - header.length - BLOCK_SEPARATOR.length);
  const picked: MessageBlock[] = [];
  let partial: MessageBlock | undefined;
  let truncated = false;
  for (let index = blocks.length - 1; index >= 0; index--) {
    const block = blocks[index]!;
    const separator = picked.length > 0 ? BLOCK_SEPARATOR : "";
    const piece = separator + block.text;
    if (piece.length <= remaining) {
      picked.push(block);
      remaining -= piece.length;
      continue;
    }
    if (picked.length === 0 && remaining > MIN_TRUNCATE_REMAINING) {
      partial = { entry: block.entry, text: truncateText(block.text, remaining) };
    }
    truncated = true;
    break;
  }
  const ordered = [...(partial ? [partial] : []), ...[...picked].reverse()];
  const fullIndexes = new Set(picked.map((block) => block.entry.index));
  const pieces = ordered.map((block, index) =>
    index === 0 ? block.text : BLOCK_SEPARATOR + block.text,
  );
  return {
    content: `${header}${pieces.join("")}`,
    fullIndexes,
    includedEntries: ordered.map((block) => block.entry),
    truncated: truncated || ordered.length < blocks.length,
  };
}

export function buildQueryMatcher(
  query: string,
  options: { regex?: boolean; caseSensitive?: boolean },
): { ok: true; matches: (text: string) => boolean } | { ok: false; error: string } {
  const caseSensitive = options.caseSensitive === true;
  if (options.regex === true) {
    let regex: RegExp;
    try {
      regex = new RegExp(query, caseSensitive ? "" : "i");
    } catch (error) {
      return { ok: false, error: `Invalid regular expression: ${errorToMessage(error)}` };
    }
    return { ok: true, matches: (text) => regex.test(text) };
  }
  const terms = query.split(/\s+/u).filter((term) => term.length > 0);
  if (terms.length === 0) {
    return { ok: false, error: "query must contain at least one keyword." };
  }
  const normalizedTerms = caseSensitive ? terms : terms.map((term) => term.toLowerCase());
  return {
    ok: true,
    matches: (text) => {
      const haystack = caseSensitive ? text : text.toLowerCase();
      return normalizedTerms.every((term) => haystack.includes(term));
    },
  };
}

export function encodeCursor(offset: number): string {
  return `${CURSOR_PREFIX}${offset}`;
}

export function decodeCursor(cursor: string): number | undefined {
  if (!cursor.startsWith(CURSOR_PREFIX)) return undefined;
  const raw = cursor.slice(CURSOR_PREFIX.length);
  if (!/^\d+$/.test(raw)) return undefined;
  const offset = Number(raw);
  return Number.isSafeInteger(offset) ? offset : undefined;
}

export function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function errorToMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
