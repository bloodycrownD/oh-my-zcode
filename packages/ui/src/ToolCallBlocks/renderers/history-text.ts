import type {
  HistoryAction,
  HistoryCardResult,
  HistoryGrepCountView,
  HistoryGrepGroupView,
  HistoryGrepLineView,
  HistoryListEntryView,
  HistoryReadLineView,
} from "./history-types.js";
import { readTrimmedString, toHistoryAction, type HistoryGrepMode } from "./history-input.js";

type ReadResult = Extract<HistoryCardResult, { kind: "read" }>;
type GrepResult = Extract<HistoryCardResult, { kind: "grep" }>;

export interface ParsedHistoryText {
  action: HistoryAction | null;
  status?: "success" | "not_found" | "failed";
  error?: string;
  truncated: boolean;
  nextOffset?: number;
  totalCount?: number;
  result: HistoryCardResult;
}

interface ParsedGrepLine {
  path: string;
  lineNumber?: number;
  text: string;
  context: boolean;
}

interface FooterInfo {
  body: string;
  count?: number;
  nextOffset?: number;
  truncated: boolean;
}

const FOOTER_PATTERN = /\n\n共 (\d+) (?:条|行)，继续用 offset=(\d+)$/u;
const FAILURE_PATTERN = /^History (read|list|glob|grep) (failed|not found): ([\s\S]*)$/u;
const READ_HEADER_PATTERN =
  /^History read (.*) \((?:lines (\d+)-(\d+) of (\d+)|no lines at offset (\d+) of (\d+))\)$/u;
const EMPTY_LIST_PATTERN = /^No entries \(total: (\d+)\)\.$/u;
// 虚拟路径段只含 [A-Za-z0-9._/-]（见 core history-path），不含空白与冒号；
// 用它截断路径，避免正文里的 ": " / ":数字: " / "-数字- " 把路径切错或把上下文误判为匹配行。
const NUMBERED_MATCH_PATTERN = /^(\/[^\s:]+):(\d+): ([\s\S]*)$/u;
const NUMBERED_CONTEXT_PATTERN = /^(\/[^\s:]+)-(\d+)- ([\s\S]*)$/u;
const PLAIN_MATCH_PATTERN = /^(\/[^\s:]+): ([\s\S]*)$/u;
const PLAIN_CONTEXT_PATTERN = /^(\/[^\s:]+)- ([\s\S]*)$/u;

function toInteger(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function stripFooter(text: string): FooterInfo {
  const matched = FOOTER_PATTERN.exec(text);
  if (!matched) {
    return { body: text, truncated: false };
  }
  const count = toInteger(matched[1]);
  const nextOffset = toInteger(matched[2]);
  return {
    body: text.slice(0, matched.index),
    ...(count !== undefined ? { count } : {}),
    ...(nextOffset !== undefined ? { nextOffset } : {}),
    truncated: true,
  };
}

function parseReadBody(body: string): ReadResult | undefined {
  const headerEnd = body.indexOf("\n");
  const header = headerEnd >= 0 ? body.slice(0, headerEnd) : body;
  const matched = READ_HEADER_PATTERN.exec(header);
  if (!matched) {
    return undefined;
  }
  const path = matched[1] ?? "";
  let startLine: number | undefined;
  let endLine: number | undefined;
  let totalLines: number | undefined;
  if (matched[2] !== undefined) {
    startLine = toInteger(matched[2]);
    endLine = toInteger(matched[3]);
    totalLines = toInteger(matched[4]);
  } else {
    startLine = toInteger(matched[5]);
    totalLines = toInteger(matched[6]);
    endLine = startLine !== undefined ? startLine - 1 : undefined;
  }
  const bodyLines = headerEnd >= 0 ? body.slice(headerEnd + 1) : "";
  const lines: HistoryReadLineView[] = [];
  if (bodyLines.length > 0) {
    const rows = bodyLines.split("\n");
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index] ?? "";
      const numbered = /^(\d+)\t([\s\S]*)$/u.exec(row);
      if (numbered) {
        const lineNumber = toInteger(numbered[1]);
        lines.push({
          ...(lineNumber !== undefined ? { lineNumber } : {}),
          text: numbered[2] ?? "",
        });
        continue;
      }
      const fallbackNumber = startLine !== undefined ? startLine + index : undefined;
      lines.push({
        ...(fallbackNumber !== undefined ? { lineNumber: fallbackNumber } : {}),
        text: row,
      });
    }
  }
  return {
    kind: "read",
    path,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(totalLines !== undefined ? { totalLines } : {}),
    lines,
  };
}

function parseListBody(
  body: string,
): { entries: HistoryListEntryView[]; totalCount?: number } | undefined {
  const empty = EMPTY_LIST_PATTERN.exec(body);
  if (empty) {
    const totalCount = toInteger(empty[1]);
    return { entries: [], ...(totalCount !== undefined ? { totalCount } : {}) };
  }
  if (body.length === 0) {
    return { entries: [] };
  }
  const entries: HistoryListEntryView[] = [];
  for (const line of body.split("\n")) {
    if (line.length === 0) {
      continue;
    }
    const separatorIndex = line.indexOf(" — ");
    const display = separatorIndex >= 0 ? line.slice(0, separatorIndex) : line;
    if (!display.startsWith("/")) {
      return undefined;
    }
    const isDirectory = display.endsWith("/");
    const path = isDirectory ? display.replace(/\/+$/u, "") || "/" : display;
    const name = path.split("/").filter(Boolean).pop() ?? path;
    const summary =
      separatorIndex >= 0 ? readTrimmedString(line.slice(separatorIndex + 3)) : undefined;
    entries.push({
      path,
      name,
      kind: isDirectory ? "directory" : "file",
      ...(summary !== undefined ? { summary } : {}),
    });
  }
  return { entries };
}

function parseGlobBody(body: string): { paths: string[] } | undefined {
  if (body === "No paths matched." || body.length === 0) {
    return { paths: [] };
  }
  const paths = body.split("\n").filter((line) => line.length > 0);
  return paths.every((path) => path.startsWith("/")) ? { paths } : undefined;
}

function parseGrepContentLine(line: string): ParsedGrepLine | undefined {
  const numberedMatch = NUMBERED_MATCH_PATTERN.exec(line);
  if (numberedMatch) {
    const lineNumber = toInteger(numberedMatch[2]);
    return {
      path: numberedMatch[1] ?? "",
      ...(lineNumber !== undefined ? { lineNumber } : {}),
      text: numberedMatch[3] ?? "",
      context: false,
    };
  }
  const numberedContext = NUMBERED_CONTEXT_PATTERN.exec(line);
  if (numberedContext) {
    const lineNumber = toInteger(numberedContext[2]);
    return {
      path: numberedContext[1] ?? "",
      ...(lineNumber !== undefined ? { lineNumber } : {}),
      text: numberedContext[3] ?? "",
      context: true,
    };
  }
  const plainMatch = PLAIN_MATCH_PATTERN.exec(line);
  if (plainMatch) {
    return { path: plainMatch[1] ?? "", text: plainMatch[2] ?? "", context: false };
  }
  const plainContext = PLAIN_CONTEXT_PATTERN.exec(line);
  if (plainContext) {
    return { path: plainContext[1] ?? "", text: plainContext[2] ?? "", context: true };
  }
  return undefined;
}

function emptyGrepResult(mode: HistoryGrepMode): GrepResult {
  if (mode === "files_with_matches") {
    return { kind: "grep", mode: "files", paths: [], totalCount: 0 };
  }
  if (mode === "count") {
    return { kind: "grep", mode: "count", items: [], totalCount: 0 };
  }
  return { kind: "grep", mode: "content", groups: [] };
}

function parseGrepBody(body: string, modeHint: HistoryGrepMode): GrepResult | undefined {
  if (body === "No matches found." || body.length === 0) {
    return emptyGrepResult(modeHint);
  }
  const lines = body.split("\n");
  const contentLines: ParsedGrepLine[] = [];
  let allContent = true;
  for (const line of lines) {
    const parsed = parseGrepContentLine(line);
    if (!parsed) {
      allContent = false;
      break;
    }
    contentLines.push(parsed);
  }
  if (allContent) {
    const groups: HistoryGrepGroupView[] = [];
    const byPath = new Map<string, HistoryGrepGroupView>();
    for (const parsedLine of contentLines) {
      let group = byPath.get(parsedLine.path);
      if (!group) {
        group = { path: parsedLine.path, lines: [] };
        byPath.set(parsedLine.path, group);
        groups.push(group);
      }
      const viewLine: HistoryGrepLineView = {
        kind: parsedLine.context ? "context" : "match",
        ...(parsedLine.lineNumber !== undefined ? { lineNumber: parsedLine.lineNumber } : {}),
        text: parsedLine.text,
      };
      group.lines.push(viewLine);
    }
    return { kind: "grep", mode: "content", groups };
  }
  const counts: HistoryGrepCountView[] = [];
  let allCounts = true;
  for (const line of lines) {
    const separator = line.lastIndexOf(":");
    const countText = separator > 0 ? line.slice(separator + 1) : "";
    if (!line.startsWith("/") || separator <= 0 || !/^\d+$/u.test(countText)) {
      allCounts = false;
      break;
    }
    counts.push({ path: line.slice(0, separator), count: Number(countText) });
  }
  if (allCounts) {
    return { kind: "grep", mode: "count", items: counts, totalCount: counts.length };
  }
  if (lines.every((line) => line.startsWith("/"))) {
    return { kind: "grep", mode: "files", paths: lines, totalCount: lines.length };
  }
  return undefined;
}

export function parseHistoryTextResult(
  text: string,
  fallbackAction: HistoryAction | null,
  grepModeHint: HistoryGrepMode = "content",
  pageOffset = 0,
): ParsedHistoryText {
  const normalized = text.replace(/\r\n?/gu, "\n");
  // list/glob/grep 的 offset 是 0 基分页游标；非截断尾页没有 footer 总数，
  // 由 offset + 本页条数恢复分页前总数（truncated=false 表示后面没有更多条目）。
  const baseOffset = Number.isSafeInteger(pageOffset) && pageOffset > 0 ? pageOffset : 0;
  const failure = FAILURE_PATTERN.exec(normalized);
  if (failure) {
    const action = toHistoryAction(failure[1]) ?? fallbackAction;
    const detail = (failure[3] ?? "").trim();
    return {
      action,
      status: failure[2] === "not found" ? "not_found" : "failed",
      ...(detail.length > 0 ? { error: detail } : {}),
      truncated: false,
      result: { kind: "text", text: detail },
    };
  }
  const footer = stripFooter(normalized);
  const body = footer.body;
  const header = /^History (read|list|glob|grep) /u.exec(body);
  const action = (header ? toHistoryAction(header[1]) : null) ?? fallbackAction;
  const base = {
    action,
    truncated: footer.truncated,
    ...(footer.nextOffset !== undefined ? { nextOffset: footer.nextOffset } : {}),
    ...(footer.count !== undefined ? { totalCount: footer.count } : {}),
  };
  if (action === "read") {
    const parsed = parseReadBody(body);
    if (parsed) {
      const totalCount = footer.count ?? parsed.totalLines;
      return { ...base, ...(totalCount !== undefined ? { totalCount } : {}), result: parsed };
    }
  } else if (action === "list") {
    const parsed = parseListBody(body);
    if (parsed) {
      const totalCount = footer.count ?? parsed.totalCount ?? baseOffset + parsed.entries.length;
      return {
        ...base,
        totalCount,
        result: { kind: "list", entries: parsed.entries, totalCount },
      };
    }
  } else if (action === "glob") {
    const parsed = parseGlobBody(body);
    if (parsed) {
      const totalCount = footer.count ?? baseOffset + parsed.paths.length;
      return { ...base, totalCount, result: { kind: "glob", paths: parsed.paths, totalCount } };
    }
  } else if (action === "grep") {
    const parsed = parseGrepBody(body, grepModeHint);
    if (parsed) {
      if (parsed.mode === "content") {
        const totalCount = footer.count;
        return {
          ...base,
          ...(totalCount !== undefined ? { totalCount } : {}),
          result: {
            kind: "grep",
            mode: "content",
            groups: parsed.groups,
            ...(totalCount !== undefined ? { totalCount } : {}),
          },
        };
      }
      const totalCount = footer.count ?? baseOffset + parsed.totalCount;
      return {
        ...base,
        totalCount,
        result: { ...parsed, totalCount },
      };
    }
  }
  return { ...base, result: { kind: "text", text: body } };
}
