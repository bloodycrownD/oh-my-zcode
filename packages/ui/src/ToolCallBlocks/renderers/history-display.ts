import type { HistoryCardView, HistoryListEntryView } from "./history-types.js";
import { buildGrepDisplayRows, buildReadRangeLabel } from "./history-presentation.js";
import type { HistoryFormatMessage } from "./history-presentation.js";

export type HistoryDisplayRow =
  | { kind: "section"; text: string; countLabel?: string }
  | { kind: "entry"; path: string; displayPath: string; directory: boolean; summary?: string }
  | { kind: "path"; path: string }
  | { kind: "line"; lineNumber?: number; text: string; context: boolean }
  | { kind: "count"; path: string; countLabel: string };

export type HistoryDisplay =
  | { kind: "text"; text: string }
  | { kind: "rows"; rows: HistoryDisplayRow[] }
  | { kind: "empty" };

function formatMessage(
  format: HistoryFormatMessage,
  id: string,
  values?: Record<string, string | number>,
): string {
  return format({ id }, values);
}

function entryRow(entry: HistoryListEntryView): HistoryDisplayRow {
  const directory = entry.kind === "directory";
  return {
    kind: "entry",
    path: entry.path,
    displayPath: directory ? (entry.path === "/" ? "/" : `${entry.path}/`) : entry.path,
    directory,
    ...(entry.summary !== undefined ? { summary: entry.summary } : {}),
  };
}

function lineRow(
  text: string,
  lineNumber: number | undefined,
  context: boolean,
): HistoryDisplayRow {
  return {
    kind: "line",
    ...(lineNumber !== undefined ? { lineNumber } : {}),
    text,
    context,
  };
}

export function historyDisplayRowText(row: HistoryDisplayRow): string {
  switch (row.kind) {
    case "entry":
    case "path":
    case "count":
      return row.path;
    case "line":
      return row.text;
    case "section":
      return row.text;
  }
}

export function buildHistoryDisplay(
  view: HistoryCardView,
  format: HistoryFormatMessage,
): HistoryDisplay {
  const result = view.result;
  if (result.kind === "legacy" || result.kind === "text") {
    return { kind: "text", text: result.text };
  }
  if (result.kind === "empty") {
    return { kind: "empty" };
  }
  const rows: HistoryDisplayRow[] = [];
  if (result.kind === "list") {
    rows.push({
      kind: "section",
      text: formatMessage(format, "chat.toolCall.history.list.count", {
        count: String(result.totalCount),
      }),
    });
    for (const entry of result.entries) {
      rows.push(entryRow(entry));
    }
    return { kind: "rows", rows };
  }
  if (result.kind === "read") {
    rows.push({ kind: "section", text: buildReadRangeLabel(result, format) });
    for (const line of result.lines) {
      rows.push(lineRow(line.text, line.lineNumber, false));
    }
    return { kind: "rows", rows };
  }
  if (result.kind === "glob") {
    rows.push({
      kind: "section",
      text: formatMessage(format, "chat.toolCall.history.glob.count", {
        count: String(result.totalCount),
      }),
    });
    for (const path of result.paths) {
      rows.push({ kind: "path", path });
    }
    return { kind: "rows", rows };
  }
  if (result.mode === "files") {
    rows.push({
      kind: "section",
      text: formatMessage(format, "chat.toolCall.history.grep.filesCount", {
        count: String(result.totalCount),
      }),
    });
    for (const path of result.paths) {
      rows.push({ kind: "path", path });
    }
    return { kind: "rows", rows };
  }
  if (result.mode === "count") {
    rows.push({
      kind: "section",
      text: formatMessage(format, "chat.toolCall.history.grep.filesCount", {
        count: String(result.totalCount),
      }),
    });
    for (const item of result.items) {
      rows.push({
        kind: "count",
        path: item.path,
        countLabel: formatMessage(format, "chat.toolCall.history.grep.countUnit", {
          count: String(item.count),
        }),
      });
    }
    return { kind: "rows", rows };
  }
  const grepRows = buildGrepDisplayRows(result.groups);
  if (grepRows.length === 0) {
    rows.push({
      kind: "section",
      text: formatMessage(format, "chat.toolCall.history.grep.empty"),
    });
    return { kind: "rows", rows };
  }
  for (const row of grepRows) {
    if (row.header) {
      rows.push({
        kind: "section",
        text: row.path ?? "",
        ...(row.matchCount !== undefined
          ? {
              countLabel: formatMessage(format, "chat.toolCall.history.grep.matches", {
                count: String(row.matchCount),
              }),
            }
          : {}),
      });
      continue;
    }
    if (row.line) {
      rows.push(lineRow(row.line.text, row.line.lineNumber, row.line.kind === "context"));
    }
  }
  return { kind: "rows", rows };
}
