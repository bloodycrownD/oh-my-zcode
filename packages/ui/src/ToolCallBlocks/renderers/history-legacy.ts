import type {
  HistoryAction,
  HistoryCardResult,
  HistoryCardSummary,
  HistoryCardView,
  HistoryLegacyStrategy,
} from "./history-types.js";
import {
  extractDisplayText,
  isPlainRecord,
  parseJsonRecord,
  readTrimmedString,
} from "./history-input.js";

export interface LegacyReadSessionContextInput {
  sessionId?: string;
  query?: string;
  strategy?: HistoryLegacyStrategy;
}

const SESSION_ID_PATTERN = /\b(sess_[A-Za-z0-9._-]+)\b/u;

function readStrategy(value: unknown): HistoryLegacyStrategy | undefined {
  return value === "handoff" || value === "relevant" ? value : undefined;
}

function readLegacyRecordInput(record: Record<string, unknown>): LegacyReadSessionContextInput {
  const sessionId = readTrimmedString(record.sessionId) ?? readTrimmedString(record.session_id);
  const query =
    readTrimmedString(record.query) ??
    readTrimmedString(record.prompt) ??
    readTrimmedString(record.question);
  const strategy = readStrategy(record.strategy);
  return {
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(query !== undefined ? { query } : {}),
    ...(strategy !== undefined ? { strategy } : {}),
  };
}

export function parseLegacyReadSessionContextInput(input: unknown): LegacyReadSessionContextInput {
  if (typeof input === "string") {
    const parsed = parseJsonRecord(input);
    if (parsed) {
      return readLegacyRecordInput(parsed);
    }
    const query = readTrimmedString(input);
    return query !== undefined ? { query } : {};
  }
  return isPlainRecord(input) ? readLegacyRecordInput(input) : {};
}

export function extractReadSessionContextText(output: unknown): string | undefined {
  return extractDisplayText(output);
}

function readSessionIdFromText(text: string): string | undefined {
  return SESSION_ID_PATTERN.exec(text)?.[1];
}

function readQueryFromText(text: string): string | undefined {
  const matched = /^Query: (.+)$/mu.exec(text);
  return matched ? readTrimmedString(matched[1]) : undefined;
}

function readStrategyFromText(text: string): HistoryLegacyStrategy | undefined {
  const matched = /^Strategy: (relevant|handoff)$/mu.exec(text);
  const strategy = matched ? readStrategy(matched[1]) : undefined;
  if (strategy) {
    return strategy;
  }
  if (/^# Recent session handoff context$/mu.test(text)) {
    return "handoff";
  }
  return /^# Relevant session context$/mu.test(text) ? "relevant" : undefined;
}

function readLegacyStatus(
  record: Record<string, unknown> | undefined,
): "success" | "not_found" | "failed" | undefined {
  const status = record?.status;
  return status === "success" || status === "not_found" || status === "failed" ? status : undefined;
}

export function buildLegacyReadSessionContextView(
  input: unknown,
  output: unknown,
): HistoryCardView {
  const inputInfo = parseLegacyReadSessionContextInput(input);
  const outputRecord = isPlainRecord(output) ? output : undefined;
  const text = extractReadSessionContextText(output) ?? "";
  const sessionId =
    inputInfo.sessionId ??
    (outputRecord ? readTrimmedString(outputRecord.sessionId) : undefined) ??
    (outputRecord ? readTrimmedString(outputRecord.session_id) : undefined) ??
    readSessionIdFromText(text);
  const query =
    inputInfo.query ??
    (outputRecord ? readTrimmedString(outputRecord.query) : undefined) ??
    readQueryFromText(text);
  const strategy =
    inputInfo.strategy ??
    (outputRecord ? readStrategy(outputRecord.strategy) : undefined) ??
    readStrategyFromText(text);
  const action: HistoryAction = strategy === "handoff" ? "read" : query ? "grep" : "read";
  const summary: HistoryCardSummary = {
    kind: "session",
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(query !== undefined ? { query } : {}),
    ...(strategy !== undefined ? { strategy } : {}),
  };
  const result: HistoryCardResult =
    text.trim().length > 0 ? { kind: "legacy", text } : { kind: "empty" };
  const status = readLegacyStatus(outputRecord);
  const error = outputRecord ? readTrimmedString(outputRecord.error) : undefined;
  return {
    source: "legacy-read-session-context",
    action,
    summary,
    result,
    truncated: outputRecord?.truncated === true,
    ...(status !== undefined ? { status } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}
