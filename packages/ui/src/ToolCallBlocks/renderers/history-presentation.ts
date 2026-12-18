import type {
  HistoryAction,
  HistoryCardResult,
  HistoryCardView,
  HistoryGrepGroupView,
  HistoryGrepLineView,
} from "./history-types.js";

export type HistoryReadResult = Extract<HistoryCardResult, { kind: "read" }>;

export type HistoryFormatMessage = (
  descriptor: { id: string },
  values?: Record<string, string | number>,
) => string;

export interface VisibleItem<T> {
  item: T;
  text: string;
}

export interface GrepDisplayRow {
  text: string;
  header: boolean;
  path?: string;
  matchCount?: number;
  line?: HistoryGrepLineView;
}

export interface HistorySummaryDisplay {
  primaryText: string;
  primaryMono: boolean;
  secondaryPath?: string;
  secondaryGlobLabel?: string;
}

export type HistoryContentState =
  | { mode: "tool-error"; text: string }
  | { mode: "output-error"; labelId: string; detail?: string }
  | { mode: "result" };

export const HISTORY_ACTION_LABEL_IDS: Record<HistoryAction, string> = {
  list: "chat.toolCall.history.action.list",
  read: "chat.toolCall.history.action.read",
  glob: "chat.toolCall.history.action.glob",
  grep: "chat.toolCall.history.action.grep",
};

const HISTORY_PREVIEW_ITEM_LIMIT = 60;
const HISTORY_PREVIEW_TEXT_CHARS = 8_000;

export function previewText(text: string): { text: string; truncated: boolean } {
  if (text.length <= HISTORY_PREVIEW_TEXT_CHARS) {
    return { text, truncated: false };
  }
  const newline = text.lastIndexOf("\n", HISTORY_PREVIEW_TEXT_CHARS);
  const end = newline > HISTORY_PREVIEW_TEXT_CHARS / 2 ? newline : HISTORY_PREVIEW_TEXT_CHARS;
  return { text: `${text.slice(0, end)}…`, truncated: true };
}

export function selectVisibleItems<T>(
  items: readonly T[],
  expanded: boolean,
  textOf: (item: T) => string,
  maxItems = HISTORY_PREVIEW_ITEM_LIMIT,
  maxChars = HISTORY_PREVIEW_TEXT_CHARS,
): { items: VisibleItem<T>[]; truncated: boolean } {
  if (expanded) {
    return { items: items.map((item) => ({ item, text: textOf(item) })), truncated: false };
  }
  const visible: VisibleItem<T>[] = [];
  let chars = 0;
  let truncated = false;
  for (const item of items) {
    if (visible.length >= maxItems || chars >= maxChars) {
      truncated = true;
      break;
    }
    const text = textOf(item);
    const remaining = maxChars - chars;
    if (text.length > remaining) {
      visible.push({ item, text: `${text.slice(0, remaining)}…` });
      truncated = true;
      break;
    }
    visible.push({ item, text });
    chars += text.length;
  }
  return { items: visible, truncated: truncated || visible.length < items.length };
}

export function buildGrepDisplayRows(groups: readonly HistoryGrepGroupView[]): GrepDisplayRow[] {
  const rows: GrepDisplayRow[] = [];
  for (const group of groups) {
    let matchCount = 0;
    for (const line of group.lines) {
      if (line.kind === "match") {
        matchCount += 1;
      }
    }
    rows.push({ text: group.path, header: true, path: group.path, matchCount });
    for (const line of group.lines) {
      rows.push({ text: line.text, header: false, line });
    }
  }
  return rows;
}

export function buildHistorySummaryDisplay(
  view: HistoryCardView,
  formatMessage: HistoryFormatMessage,
  fallback: string,
): HistorySummaryDisplay {
  const summary = view.summary;
  if (summary === null) {
    return { primaryText: fallback, primaryMono: false };
  }
  if (summary.kind === "path") {
    return summary.path !== undefined
      ? { primaryText: summary.path, primaryMono: true }
      : { primaryText: fallback, primaryMono: false };
  }
  if (summary.kind === "glob") {
    return {
      ...(summary.pattern !== undefined
        ? { primaryText: summary.pattern, primaryMono: true }
        : { primaryText: fallback, primaryMono: false }),
      ...(summary.path !== undefined ? { secondaryPath: summary.path } : {}),
    };
  }
  if (summary.kind === "grep") {
    const base: HistorySummaryDisplay =
      summary.pattern !== undefined
        ? { primaryText: summary.pattern, primaryMono: true }
        : { primaryText: fallback, primaryMono: false };
    return {
      ...base,
      ...(summary.path !== undefined ? { secondaryPath: summary.path } : {}),
      ...(summary.glob !== undefined
        ? {
            secondaryGlobLabel: formatMessage(
              { id: "chat.toolCall.history.globFilter" },
              { glob: summary.glob },
            ),
          }
        : {}),
    };
  }
  let text: string | undefined;
  if (summary.sessionId !== undefined && summary.query !== undefined) {
    text = formatMessage(
      { id: "chat.toolCall.history.legacy.summaryWithQuery" },
      { sessionId: summary.sessionId, query: summary.query },
    );
  } else if (summary.sessionId !== undefined && summary.strategy === "handoff") {
    text = formatMessage(
      { id: "chat.toolCall.history.legacy.summaryHandoff" },
      { sessionId: summary.sessionId },
    );
  } else if (summary.sessionId !== undefined) {
    text = formatMessage(
      { id: "chat.toolCall.history.legacy.summarySession" },
      { sessionId: summary.sessionId },
    );
  } else if (summary.query !== undefined) {
    text = formatMessage(
      { id: "chat.toolCall.history.legacy.summaryQuery" },
      { query: summary.query },
    );
  }
  return { primaryText: text ?? fallback, primaryMono: false };
}

export function buildReadRangeLabel(
  result: HistoryReadResult,
  formatMessage: HistoryFormatMessage,
): string {
  const firstLine = result.lines[0]?.lineNumber;
  const lastLine = result.lines[result.lines.length - 1]?.lineNumber;
  const start = result.startLine ?? firstLine ?? 1;
  const end = result.endLine ?? lastLine ?? Math.max(start - 1, 0);
  const total = result.totalLines ?? Math.max(end, result.lines.length);
  return result.lines.length > 0
    ? formatMessage(
        { id: "chat.toolCall.history.read.range" },
        { start: String(start), end: String(end), total: String(total) },
      )
    : formatMessage(
        { id: "chat.toolCall.history.read.empty" },
        { start: String(start), total: String(total) },
      );
}

export function buildTruncatedLabel(
  view: HistoryCardView,
  formatMessage: HistoryFormatMessage,
): string | undefined {
  if (!view.truncated) {
    return undefined;
  }
  return view.nextOffset !== undefined
    ? formatMessage({ id: "chat.toolCall.history.truncated" }, { offset: String(view.nextOffset) })
    : formatMessage({ id: "chat.toolCall.history.truncatedNoOffset" });
}

export function resolveHistoryContentState(
  view: HistoryCardView,
  toolCallStatus: string,
  errorText: string | undefined,
): HistoryContentState {
  if (toolCallStatus === "failed" && errorText !== undefined && errorText.trim().length > 0) {
    return { mode: "tool-error", text: errorText };
  }
  if (view.status === "failed" || view.status === "not_found") {
    const detail =
      view.error ??
      (view.result.kind === "text" || view.result.kind === "legacy" ? view.result.text : undefined);
    return {
      mode: "output-error",
      labelId:
        view.status === "not_found"
          ? "chat.toolCall.history.notFound"
          : "chat.toolCall.history.failed",
      ...(detail !== undefined && detail.trim().length > 0 ? { detail } : {}),
    };
  }
  return { mode: "result" };
}
