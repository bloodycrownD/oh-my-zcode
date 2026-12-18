import type {
  HistoryAction,
  HistoryCardResult,
  HistoryCardView,
  HistoryGrepCountView,
  HistoryGrepGroupView,
  HistoryGrepLineView,
  HistoryListEntryView,
  HistoryReadLineView,
  HistoryToolCallLike,
} from "./history-types.js";
import {
  buildHistorySummary,
  detectHistoryRecordSource,
  extractDisplayText,
  isPlainRecord,
  parseHistoryInput,
  readGrepModeHint,
  readHistoryToolCallInput,
  readHistoryToolCallOutput,
  readTrimmedString,
  toHistoryAction,
} from "./history-input.js";
import { buildLegacyReadSessionContextView } from "./history-legacy.js";
import { parseHistoryTextResult } from "./history-text.js";

type HistoryStatus = "success" | "not_found" | "failed";
type GrepResult = Extract<HistoryCardResult, { kind: "grep" }>;

function readStatus(value: unknown): HistoryStatus | undefined {
  return value === "success" || value === "not_found" || value === "failed" ? value : undefined;
}

function readNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function isStructuredHistoryOutput(value: Record<string, unknown>): boolean {
  if (toHistoryAction(value.action) !== null) {
    return true;
  }
  return (
    readStatus(value.status) !== undefined &&
    ["entries", "paths", "matches", "files", "startLine", "path"].some((key) => key in value)
  );
}

function toListEntries(value: unknown): HistoryListEntryView[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const entries: HistoryListEntryView[] = [];
  for (const item of value) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const path = readTrimmedString(item.path);
    if (path === undefined) {
      continue;
    }
    const name = readTrimmedString(item.name) ?? path.split("/").filter(Boolean).pop() ?? path;
    const summary = readTrimmedString(item.summary);
    entries.push({
      path,
      name,
      kind: item.kind === "directory" ? "directory" : "file",
      ...(summary !== undefined ? { summary } : {}),
    });
  }
  return entries;
}

function readStructuredRead(
  output: Record<string, unknown>,
  fallbackPath: string,
): Extract<HistoryCardResult, { kind: "read" }> {
  const path = readTrimmedString(output.path) ?? fallbackPath;
  const startLine = readNonNegativeInteger(output.startLine);
  const endLine = readNonNegativeInteger(output.endLine);
  const totalLines = readNonNegativeInteger(output.totalLines);
  const content = typeof output.content === "string" ? output.content.replace(/\r\n?/gu, "\n") : "";
  const lines: HistoryReadLineView[] = [];
  if (content.length > 0) {
    const baseLine = startLine ?? 1;
    const rows = content.split("\n");
    for (let index = 0; index < rows.length; index += 1) {
      lines.push({ lineNumber: baseLine + index, text: rows[index] ?? "" });
    }
  }
  const derivedTotal = lines.length > 0 ? (startLine ?? 1) + lines.length - 1 : undefined;
  const resolvedTotal = totalLines ?? derivedTotal;
  return {
    kind: "read",
    path,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(resolvedTotal !== undefined ? { totalLines: resolvedTotal } : {}),
    lines,
  };
}

function readStructuredGrepGroups(matches: unknown): HistoryGrepGroupView[] {
  if (!Array.isArray(matches)) {
    return [];
  }
  const groups: HistoryGrepGroupView[] = [];
  const byPath = new Map<string, HistoryGrepGroupView>();
  for (const item of matches) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const path = readTrimmedString(item.path);
    const line = readNonNegativeInteger(item.line);
    if (path === undefined || line === undefined) {
      continue;
    }
    const before = Array.isArray(item.before)
      ? item.before.filter((value): value is string => typeof value === "string")
      : [];
    const after = Array.isArray(item.after)
      ? item.after.filter((value): value is string => typeof value === "string")
      : [];
    let group = byPath.get(path);
    if (!group) {
      group = { path, lines: [] };
      byPath.set(path, group);
      groups.push(group);
    }
    before.forEach((contextText, index) => {
      const lineNumber = line - before.length + index;
      const viewLine: HistoryGrepLineView = {
        kind: "context",
        ...(lineNumber >= 1 ? { lineNumber } : {}),
        text: contextText,
      };
      group.lines.push(viewLine);
    });
    group.lines.push({
      kind: "match",
      lineNumber: line,
      text: typeof item.text === "string" ? item.text : "",
    });
    after.forEach((contextText, index) => {
      group.lines.push({ kind: "context", lineNumber: line + 1 + index, text: contextText });
    });
  }
  return groups;
}

function tryReadCountItems(files: readonly unknown[]): HistoryGrepCountView[] | undefined {
  const items: HistoryGrepCountView[] = [];
  for (const file of files) {
    if (typeof file !== "string") {
      return undefined;
    }
    const separator = file.lastIndexOf(":");
    const countText = separator > 0 ? file.slice(separator + 1) : "";
    if (!file.startsWith("/") || separator <= 0 || !/^\d+$/u.test(countText)) {
      return undefined;
    }
    items.push({ path: file.slice(0, separator), count: Number(countText) });
  }
  return items;
}

function buildStructuredGrepResult(
  output: Record<string, unknown>,
  param: Record<string, unknown>,
  totalCount: number | undefined,
): GrepResult {
  if (Array.isArray(output.matches)) {
    return {
      kind: "grep",
      mode: "content",
      groups: readStructuredGrepGroups(output.matches),
      ...(totalCount !== undefined ? { totalCount } : {}),
    };
  }
  if (Array.isArray(output.files)) {
    const files: unknown[] = output.files;
    const modeHint = readGrepModeHint(param);
    const countItems = modeHint === "files_with_matches" ? undefined : tryReadCountItems(files);
    if (countItems !== undefined) {
      const count = totalCount ?? countItems.length;
      return { kind: "grep", mode: "count", items: countItems, totalCount: count };
    }
    const paths = files.filter((file): file is string => typeof file === "string");
    return { kind: "grep", mode: "files", paths, totalCount: totalCount ?? paths.length };
  }
  return {
    kind: "grep",
    mode: "content",
    groups: [],
    ...(totalCount !== undefined ? { totalCount } : {}),
  };
}

function buildStructuredHistoryView(
  output: Record<string, unknown>,
  inputAction: HistoryAction | null,
  param: Record<string, unknown>,
): HistoryCardView {
  const action = toHistoryAction(output.action) ?? inputAction;
  const status = readStatus(output.status);
  const error = readTrimmedString(output.error);
  const truncated = output.truncated === true;
  const nextOffset = readNonNegativeInteger(output.nextOffset);
  const totalCount = readNonNegativeInteger(output.totalCount);
  let summary = buildHistorySummary(action, param);
  if (
    action === "read" &&
    (summary === null || (summary.kind === "path" && summary.path === undefined))
  ) {
    const path = readTrimmedString(output.path);
    if (path !== undefined) {
      summary = { kind: "path", path };
    }
  }
  const base = {
    source: "history" as const,
    action,
    summary,
    truncated,
    ...(nextOffset !== undefined ? { nextOffset } : {}),
    ...(totalCount !== undefined ? { totalCount } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(error !== undefined ? { error } : {}),
  };
  if (status === "failed" || status === "not_found") {
    const detail = error ?? (typeof output.content === "string" ? output.content : undefined);
    return {
      ...base,
      result: detail !== undefined ? { kind: "text", text: detail } : { kind: "empty" },
    };
  }
  if (action === "list") {
    const entries = toListEntries(output.entries);
    const count = totalCount ?? entries.length;
    return { ...base, totalCount: count, result: { kind: "list", entries, totalCount: count } };
  }
  if (action === "read") {
    const fallbackPath = summary?.kind === "path" ? (summary.path ?? "") : "";
    const result = readStructuredRead(output, fallbackPath);
    const count = totalCount ?? result.totalLines;
    return {
      ...base,
      ...(count !== undefined ? { totalCount: count } : {}),
      result,
    };
  }
  if (action === "glob") {
    const paths = Array.isArray(output.paths)
      ? output.paths.filter((path): path is string => typeof path === "string")
      : [];
    const count = totalCount ?? paths.length;
    return { ...base, totalCount: count, result: { kind: "glob", paths, totalCount: count } };
  }
  if (action === "grep") {
    const result = buildStructuredGrepResult(output, param, totalCount);
    return { ...base, result };
  }
  const text = extractDisplayText(output);
  return { ...base, result: text !== undefined ? { kind: "text", text } : { kind: "empty" } };
}

export function buildHistoryCardView(input: unknown, output: unknown): HistoryCardView {
  const parsedInput = parseHistoryInput(input);
  if (isPlainRecord(output) && isStructuredHistoryOutput(output)) {
    return buildStructuredHistoryView(output, parsedInput.action, parsedInput.param);
  }
  const text = typeof output === "string" ? output : extractDisplayText(output);
  if (text === undefined || text.trim().length === 0) {
    return {
      source: "history",
      action: parsedInput.action,
      summary: buildHistorySummary(parsedInput.action, parsedInput.param),
      result: { kind: "empty" },
      truncated: false,
    };
  }
  const parsed = parseHistoryTextResult(
    text,
    parsedInput.action,
    readGrepModeHint(parsedInput.param),
    readNonNegativeInteger(parsedInput.param.offset) ?? 0,
  );
  const action = parsed.action ?? parsedInput.action;
  let summary = buildHistorySummary(action, parsedInput.param);
  if (
    action === "read" &&
    parsed.result.kind === "read" &&
    (summary === null || (summary.kind === "path" && summary.path === undefined))
  ) {
    summary = { kind: "path", path: parsed.result.path };
  }
  return {
    source: "history",
    action,
    summary,
    result: parsed.result,
    truncated: parsed.truncated,
    ...(parsed.nextOffset !== undefined ? { nextOffset: parsed.nextOffset } : {}),
    ...(parsed.totalCount !== undefined ? { totalCount: parsed.totalCount } : {}),
    ...(parsed.status !== undefined ? { status: parsed.status } : {}),
    ...(parsed.error !== undefined ? { error: parsed.error } : {}),
  };
}

export function resolveHistoryCardView(toolCall: HistoryToolCallLike): HistoryCardView {
  const input = readHistoryToolCallInput(toolCall);
  const output = readHistoryToolCallOutput(toolCall);
  if (detectHistoryRecordSource(toolCall) === "legacy-read-session-context") {
    return buildLegacyReadSessionContextView(input, output);
  }
  return buildHistoryCardView(input, output);
}

export { buildLegacyReadSessionContextView };
