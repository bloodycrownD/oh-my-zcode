export type HistoryAction = "read" | "list" | "glob" | "grep";

export type HistoryLegacyStrategy = "relevant" | "handoff";

export type HistoryCardSummary =
  | { kind: "path"; path?: string }
  | { kind: "glob"; pattern?: string; path?: string }
  | { kind: "grep"; pattern?: string; path?: string; glob?: string }
  | {
      kind: "session";
      sessionId?: string;
      query?: string;
      strategy?: HistoryLegacyStrategy;
    };

export interface HistoryListEntryView {
  path: string;
  name: string;
  kind: "directory" | "file";
  summary?: string;
}

export interface HistoryReadLineView {
  lineNumber?: number;
  text: string;
}

export interface HistoryGrepLineView {
  kind: "match" | "context";
  lineNumber?: number;
  text: string;
}

export interface HistoryGrepGroupView {
  path: string;
  lines: HistoryGrepLineView[];
}

export interface HistoryGrepCountView {
  path: string;
  count: number;
}

export type HistoryCardResult =
  | { kind: "list"; entries: HistoryListEntryView[]; totalCount: number }
  | {
      kind: "read";
      path: string;
      startLine?: number;
      endLine?: number;
      totalLines?: number;
      lines: HistoryReadLineView[];
    }
  | { kind: "glob"; paths: string[]; totalCount: number }
  | { kind: "grep"; mode: "content"; groups: HistoryGrepGroupView[]; totalCount?: number }
  | { kind: "grep"; mode: "files"; paths: string[]; totalCount: number }
  | { kind: "grep"; mode: "count"; items: HistoryGrepCountView[]; totalCount: number }
  | { kind: "legacy"; text: string }
  | { kind: "text"; text: string }
  | { kind: "empty" };

export interface HistoryCardView {
  source: "history" | "legacy-read-session-context";
  action: HistoryAction | null;
  summary: HistoryCardSummary | null;
  result: HistoryCardResult;
  truncated: boolean;
  nextOffset?: number;
  totalCount?: number;
  status?: "success" | "not_found" | "failed";
  error?: string;
}

export interface HistoryToolCallLike {
  toolName?: string | null;
  kind?: string | null;
  title?: string | null;
  input?: unknown;
  output?: unknown;
  raw?: unknown;
}
