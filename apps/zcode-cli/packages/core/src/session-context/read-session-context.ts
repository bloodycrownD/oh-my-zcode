import {
  type MessageWithParts,
  type ReadSessionContextInput,
  type ReadSessionContextOutput,
  type ReadSessionContextReference,
  type SessionInfo,
} from "@zcode/contracts";
import { activeSessionMessages } from "../agent/session-history-hydrator.js";
import { dedupeParts, formatPartForContext } from "./parts.js";
import {
  assembleBlocksAscending,
  assembleBlocksNewestFirst,
  buildQueryMatcher,
  clampNumber,
  decodeCursor,
  encodeCursor,
  MIN_TRUNCATE_REMAINING,
  type MessageBlock,
  type MessageEntry,
} from "./transcript-assembly.js";
export {
  buildReferencedSessionContextReminderBody,
  extractSessionReferences,
} from "./references.js";

const DEFAULT_OUTPUT_CHAR_BUDGET = 24_000;
const MIN_OUTPUT_CHAR_BUDGET = 4_000;
const MAX_OUTPUT_CHAR_BUDGET = 48_000;
const DEFAULT_SEARCH_LIMIT = 10;
const DEFAULT_HANDOFF_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_CONTEXT_MESSAGES = 10;
// 为末尾的续读提示（cursor / beforeMessageId / afterMessageId）预留，保证总量不超预算。
const TRAILER_RESERVE_CHARS = 200;

export interface SessionContextBuildInput {
  messages: MessageWithParts[];
  session: SessionInfo;
  strategy: ReadSessionContextInput["strategy"];
  query?: string;
  regex?: boolean;
  caseSensitive?: boolean;
  context?: number;
  limit?: number;
  beforeMessageId?: string;
  afterMessageId?: string;
  cursor?: string;
  outputCharBudget?: number;
}

export interface SessionContextMaterial {
  content: string;
  messageCount: number;
  readableMessageCount: number;
  selectedMessageCount: number;
  matchCount?: number;
  truncated: boolean;
  references: ReadSessionContextReference[];
  nextCursor?: string;
}

export type SessionContextBuildResult =
  | ({ ok: true } & SessionContextMaterial)
  | { ok: false; error: string; messageCount: number };

interface AnchorRange {
  hasAfter: boolean;
  start: number;
  end: number;
}

export function buildSessionContextMaterial(
  input: SessionContextBuildInput,
): SessionContextBuildResult {
  const budget = clampOutputCharBudget(input.outputCharBudget);
  const entries = buildEntries(activeSessionMessages(input.messages));
  const readableCount = entries.filter((entry) => entry.body.length > 0).length;
  const header = buildHeader(input);
  if (readableCount === 0) {
    return {
      ok: true,
      content: `${header}No readable transcript content was found in the target session.`,
      messageCount: entries.length,
      readableMessageCount: 0,
      selectedMessageCount: 0,
      matchCount: input.strategy === "relevant" ? 0 : undefined,
      truncated: false,
      references: [],
    };
  }
  const anchors = resolveAnchors(entries, input);
  if (!anchors.ok) {
    return { ok: false, error: anchors.error, messageCount: entries.length };
  }
  return input.strategy === "handoff"
    ? buildHandoffResult(input, entries, anchors.range, header, budget, readableCount)
    : buildSearchResult(input, entries, anchors.range, header, budget, readableCount);
}

export function formatReadSessionContextModelContent(output: ReadSessionContextOutput): string {
  if (output.status === "not_found") {
    return `Session ${output.sessionId} was not found.`;
  }
  if (output.status === "failed") {
    return [
      `ReadSessionContext failed for ${output.sessionId}.`,
      output.error ? `Error: ${output.error}` : undefined,
      output.content,
    ]
      .filter(Boolean)
      .join("\n");
  }

  return [
    `ReadSessionContext returned ${output.source} context for ${output.sessionId}.`,
    output.title ? `Title: ${output.title}` : undefined,
    output.matchCount !== undefined ? `Matched messages: ${output.matchCount}.` : undefined,
    output.truncated ? "The returned context is truncated." : undefined,
    output.nextCursor ? `Next cursor: ${output.nextCursor}` : undefined,
    output.content,
  ]
    .filter(Boolean)
    .join("\n");
}

export function formatLocalSessionNotFound(input: {
  query?: string;
  sessionId: string;
  strategy: ReadSessionContextInput["strategy"];
}): ReadSessionContextOutput {
  return {
    status: "not_found",
    sessionId: input.sessionId,
    strategy: input.strategy,
    query: input.query,
    source: "none",
    content: `No persisted session was found for ${input.sessionId}.`,
    messageCount: 0,
    selectedMessageCount: 0,
    truncated: false,
  };
}

export function outputCharBudgetFromMaxTokens(maxTokens: number | undefined): number {
  if (maxTokens === undefined) return DEFAULT_OUTPUT_CHAR_BUDGET;
  return clampOutputCharBudget(maxTokens * 4);
}

function buildEntries(messages: MessageWithParts[]): MessageEntry[] {
  return messages.map((message, index) => {
    const info = message.info;
    const readable = !(info.role === "user" && info.visibility === "model-only");
    return {
      index,
      id: info.id,
      role: info.role,
      created: formatCreatedAt(info.time.created),
      body: readable ? formatMessageBody(message, false) : "",
      message,
    };
  });
}

function formatMessageBody(message: MessageWithParts, full: boolean): string {
  return dedupeParts(message.parts)
    .map((part) => formatPartForContext(part, { full }))
    .filter((text): text is string => Boolean(text?.trim()))
    .join("\n\n");
}

function formatMessageBlock(entry: MessageEntry): string {
  return [
    `[${entry.index + 1}] ${entry.role} ${entry.id}`,
    `created: ${entry.created}`,
    entry.body,
  ].join("\n");
}

function buildHeader(input: SessionContextBuildInput): string {
  const heading =
    input.strategy === "handoff" ? "Recent session handoff context" : "Relevant session context";
  return [
    `# ${heading}`,
    `Session: ${input.session.title} (${input.session.id})`,
    `Directory: ${input.session.directory}`,
    input.session.path ? `Path: ${input.session.path}` : undefined,
    `Strategy: ${input.strategy}`,
    input.strategy === "relevant" && input.query ? `Query: ${input.query}` : undefined,
    "",
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

function resolveAnchors(
  entries: MessageEntry[],
  input: { beforeMessageId?: string; afterMessageId?: string; session: SessionInfo },
): { ok: true; range: AnchorRange } | { ok: false; error: string } {
  let beforeIndex: number | undefined;
  let afterIndex: number | undefined;
  if (input.beforeMessageId !== undefined) {
    beforeIndex = entries.find((entry) => entry.id === input.beforeMessageId)?.index;
    if (beforeIndex === undefined) {
      return {
        ok: false,
        error: `Message ${input.beforeMessageId} was not found in the active conversation of session ${input.session.id}.`,
      };
    }
  }
  if (input.afterMessageId !== undefined) {
    afterIndex = entries.find((entry) => entry.id === input.afterMessageId)?.index;
    if (afterIndex === undefined) {
      return {
        ok: false,
        error: `Message ${input.afterMessageId} was not found in the active conversation of session ${input.session.id}.`,
      };
    }
  }
  return {
    ok: true,
    range: {
      hasAfter: afterIndex !== undefined,
      start: afterIndex === undefined ? 0 : afterIndex + 1,
      end: beforeIndex ?? entries.length,
    },
  };
}

function buildSearchResult(
  input: SessionContextBuildInput,
  entries: MessageEntry[],
  range: AnchorRange,
  header: string,
  budget: number,
  readableCount: number,
): SessionContextBuildResult {
  const query = input.query?.trim() ?? "";
  if (query.length === 0) {
    return {
      ok: false,
      error: "query is required when strategy is relevant.",
      messageCount: entries.length,
    };
  }
  const matcher = buildQueryMatcher(query, input);
  if (!matcher.ok) {
    return { ok: false, error: matcher.error, messageCount: entries.length };
  }

  const hits: MessageEntry[] = [];
  for (let index = range.start; index < range.end; index++) {
    const entry = entries[index];
    if (!entry || entry.body.length === 0) continue;
    if (matcher.matches(formatMessageBody(entry.message, true))) hits.push(entry);
  }
  const totalMatches = hits.length;

  const cursorOffset = input.cursor === undefined ? 0 : decodeCursor(input.cursor);
  if (cursorOffset === undefined) {
    return { ok: false, error: `Invalid cursor: ${input.cursor}`, messageCount: entries.length };
  }
  const limit = clampNumber(input.limit ?? DEFAULT_SEARCH_LIMIT, 1, MAX_LIMIT);
  if (totalMatches === 0 || cursorOffset >= totalMatches) {
    const note =
      totalMatches === 0
        ? `No messages matched query "${query}" in this session. Try shorter or different keywords, regex=true, or strategy="handoff" to read the session tail.`
        : `No more matches (total matches: ${totalMatches}).`;
    return {
      ok: true,
      content: `${header}${note}`,
      messageCount: entries.length,
      readableMessageCount: readableCount,
      selectedMessageCount: 0,
      matchCount: totalMatches,
      truncated: false,
      references: [],
    };
  }

  const context = clampNumber(input.context ?? 0, 0, MAX_CONTEXT_MESSAGES);
  const hitsPage = hits.slice(cursorOffset, cursorOffset + limit);
  const allHitIndexes = new Set(hits.map((hit) => hit.index));
  const hitIndexes = new Set(hitsPage.map((hit) => hit.index));
  const selectedIndexes = new Set<number>();
  for (const hit of hitsPage) {
    const from = Math.max(range.start, hit.index - context);
    const to = Math.min(range.end - 1, hit.index + context);
    for (let index = from; index <= to; index++) {
      // 未在本页的命中留给后续 cursor 页返回，避免作为上下文重复出现。
      if (allHitIndexes.has(index) && !hitIndexes.has(index)) continue;
      selectedIndexes.add(index);
    }
  }
  const blocks: MessageBlock[] = [...selectedIndexes]
    .sort((left, right) => left - right)
    .map((index) => entries[index]!)
    .filter((entry) => entry.body.length > 0)
    .map((entry) => ({ entry, text: formatMessageBlock(entry) }));
  const bodyBudget = Math.max(MIN_TRUNCATE_REMAINING, budget - TRAILER_RESERVE_CHARS);
  const assembled = assembleBlocksAscending(header, blocks, bodyBudget);

  let nextOffset: number | undefined;
  for (let position = 0; position < hitsPage.length; position++) {
    if (!assembled.fullIndexes.has(hitsPage[position]!.index)) {
      nextOffset = cursorOffset + position;
      break;
    }
  }
  if (nextOffset === undefined && cursorOffset + hitsPage.length < totalMatches) {
    nextOffset = cursorOffset + hitsPage.length;
  }
  if (nextOffset !== undefined && nextOffset >= totalMatches) nextOffset = undefined;
  // 单条命中超出预算时从下一条命中续读，避免游标原地打转。
  if (nextOffset !== undefined && nextOffset <= cursorOffset) {
    nextOffset = cursorOffset + 1 < totalMatches ? cursorOffset + 1 : undefined;
  }
  const nextCursor = nextOffset === undefined ? undefined : encodeCursor(nextOffset);
  const trailer = nextCursor
    ? `\n\nMore matches are available. Continue with cursor="${nextCursor}".`
    : "";

  return {
    ok: true,
    content: `${assembled.content}${trailer}`,
    messageCount: entries.length,
    readableMessageCount: readableCount,
    selectedMessageCount: assembled.includedEntries.length,
    matchCount: totalMatches,
    truncated: assembled.truncated || nextOffset !== undefined,
    references: buildReferences(assembled.includedEntries, (entry) =>
      hitIndexes.has(entry.index) ? "match" : "context",
    ),
    nextCursor,
  };
}

function buildHandoffResult(
  input: SessionContextBuildInput,
  entries: MessageEntry[],
  range: AnchorRange,
  header: string,
  budget: number,
  readableCount: number,
): SessionContextBuildResult {
  const readableInRange = entries
    .slice(range.start, range.end)
    .filter((entry) => entry.body.length > 0);
  const limit = clampNumber(input.limit ?? DEFAULT_HANDOFF_LIMIT, 1, MAX_LIMIT);
  if (readableInRange.length === 0) {
    return {
      ok: true,
      content: `${header}No readable messages were found in the selected range.`,
      messageCount: entries.length,
      readableMessageCount: readableCount,
      selectedMessageCount: 0,
      truncated: false,
      references: [],
    };
  }
  const bodyBudget = Math.max(MIN_TRUNCATE_REMAINING, budget - TRAILER_RESERVE_CHARS);

  if (range.hasAfter) {
    const limited = readableInRange.slice(0, limit);
    const blocks = limited.map((entry) => ({ entry, text: formatMessageBlock(entry) }));
    const assembled = assembleBlocksAscending(header, blocks, bodyBudget);
    const included = assembled.includedEntries;
    const moreAfter = included.length < readableInRange.length;
    const lastIncluded = included[included.length - 1];
    const trailer =
      moreAfter && lastIncluded
        ? `\n\nLater messages were omitted. Continue with strategy="handoff" and afterMessageId="${lastIncluded.id}".`
        : "";
    return {
      ok: true,
      content: `${assembled.content}${trailer}`,
      messageCount: entries.length,
      readableMessageCount: readableCount,
      selectedMessageCount: included.length,
      truncated: assembled.truncated || moreAfter,
      references: buildReferences(included, () => "handoff"),
    };
  }

  const limited = readableInRange.slice(-limit);
  const blocks = limited.map((entry) => ({ entry, text: formatMessageBlock(entry) }));
  const assembled = assembleBlocksNewestFirst(header, blocks, bodyBudget);
  const included = assembled.includedEntries;
  const moreBefore = included.length < readableInRange.length;
  const firstIncluded = included[0];
  const trailer =
    moreBefore && firstIncluded
      ? `\n\nEarlier messages were omitted. Continue with strategy="handoff" and beforeMessageId="${firstIncluded.id}".`
      : "";
  return {
    ok: true,
    content: `${assembled.content}${trailer}`,
    messageCount: entries.length,
    readableMessageCount: readableCount,
    selectedMessageCount: included.length,
    truncated: assembled.truncated || moreBefore,
    references: buildReferences(included, () => "handoff"),
  };
}

function buildReferences(
  entries: MessageEntry[],
  reasonFor: (entry: MessageEntry) => string,
): ReadSessionContextReference[] {
  return entries.map((entry) => ({
    messageId: entry.id,
    index: entry.index,
    role: entry.role,
    reason: reasonFor(entry),
  }));
}

function formatCreatedAt(value: number): string {
  try {
    return new Date(value).toISOString();
  } catch {
    return "unknown";
  }
}

function clampOutputCharBudget(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_OUTPUT_CHAR_BUDGET;
  return Math.max(MIN_OUTPUT_CHAR_BUDGET, Math.min(MAX_OUTPUT_CHAR_BUDGET, Math.floor(value)));
}
