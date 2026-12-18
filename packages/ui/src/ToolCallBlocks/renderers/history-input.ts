import type { HistoryAction, HistoryCardSummary, HistoryToolCallLike } from "./history-types.js";

export type HistoryGrepMode = "content" | "files_with_matches" | "count";

export interface ParsedHistoryInput {
  action: HistoryAction | null;
  param: Record<string, unknown>;
}

export type HistoryRecordSource = "history" | "legacy-read-session-context";

const HISTORY_ACTION_VALUES: readonly HistoryAction[] = ["read", "list", "glob", "grep"];
const GREP_ONLY_PARAM_KEYS = ["glob", "output_mode", "-i", "-n", "-A", "-B", "-C", "head_limit"];

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

export function readTrimmedString(value: unknown): string | undefined {
  const candidate = readNonEmptyString(value);
  return candidate === undefined ? undefined : candidate.trim();
}

export function toHistoryAction(value: unknown): HistoryAction | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  return HISTORY_ACTION_VALUES.find((action) => action === normalized) ?? null;
}

export function parseJsonRecord(value: string): Record<string, unknown> | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{")) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function inferHistoryAction(param: Record<string, unknown>): HistoryAction | null {
  if (typeof param.pattern !== "string") {
    return null;
  }
  return GREP_ONLY_PARAM_KEYS.some((key) => key in param) ? "grep" : "glob";
}

export function parseHistoryInput(input: unknown): ParsedHistoryInput {
  const direct = typeof input === "string" ? parseJsonRecord(input) : input;
  if (!isPlainRecord(direct)) {
    return { action: null, param: {} };
  }
  const action = toHistoryAction(direct.action);
  let param: Record<string, unknown> = direct;
  if (isPlainRecord(direct.param)) {
    param = direct.param;
  } else if (typeof direct.param === "string") {
    param = parseJsonRecord(direct.param) ?? {};
  }
  return { action: action ?? inferHistoryAction(param), param };
}

export function buildHistorySummary(
  action: HistoryAction | null,
  param: Record<string, unknown>,
): HistoryCardSummary | null {
  const pattern = readNonEmptyString(param.pattern);
  const path = readTrimmedString(param.path);
  const glob = readTrimmedString(param.glob);
  if (action === "grep") {
    return {
      kind: "grep",
      path: path ?? "/",
      ...(pattern !== undefined ? { pattern } : {}),
      ...(glob !== undefined ? { glob } : {}),
    };
  }
  if (action === "glob") {
    return {
      kind: "glob",
      ...(pattern !== undefined ? { pattern } : {}),
      path: path ?? "/",
    };
  }
  if (action === "read" || action === "list") {
    const resolvedPath = path ?? (action === "read" ? undefined : "/");
    return { kind: "path", ...(resolvedPath !== undefined ? { path: resolvedPath } : {}) };
  }
  if (pattern !== undefined) {
    return {
      kind: "grep",
      pattern,
      path: path ?? "/",
      ...(glob !== undefined ? { glob } : {}),
    };
  }
  return path !== undefined ? { kind: "path", path } : null;
}

export function readGrepModeHint(param: Record<string, unknown>): HistoryGrepMode {
  const value = param.output_mode;
  return value === "files_with_matches" || value === "count" ? value : "content";
}

function normalizeToolToken(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/gu, "");
}

export function detectHistoryRecordSource(toolCall: HistoryToolCallLike): HistoryRecordSource {
  const raw = isPlainRecord(toolCall.raw) ? toolCall.raw : undefined;
  const meta = raw && isPlainRecord(raw._meta) ? raw._meta : undefined;
  const zcode = meta && isPlainRecord(meta.zcode) ? meta.zcode : undefined;
  const candidates: unknown[] = [
    toolCall.toolName,
    toolCall.kind,
    toolCall.title,
    raw?.toolName,
    raw?.tool_name,
    raw?.kind,
    raw?.title,
    zcode?.toolName,
  ];
  for (const candidate of candidates) {
    const token = normalizeToolToken(candidate);
    if (token === "readsessioncontext") {
      return "legacy-read-session-context";
    }
    if (token === "history") {
      return "history";
    }
  }
  return "history";
}

export function readHistoryToolCallInput(toolCall: HistoryToolCallLike): unknown {
  if (toolCall.input !== undefined && toolCall.input !== null) {
    const isEmptyString = typeof toolCall.input === "string" && toolCall.input.trim().length === 0;
    if (!isEmptyString) {
      return toolCall.input;
    }
  }
  const raw = isPlainRecord(toolCall.raw) ? toolCall.raw : undefined;
  return raw?.rawInput ?? raw?.input;
}

export function readHistoryToolCallOutput(toolCall: HistoryToolCallLike): unknown {
  if (toolCall.output !== undefined && toolCall.output !== null) {
    const isEmptyString =
      typeof toolCall.output === "string" && toolCall.output.trim().length === 0;
    if (!isEmptyString) {
      return toolCall.output;
    }
  }
  const raw = isPlainRecord(toolCall.raw) ? toolCall.raw : undefined;
  return raw?.rawOutput ?? raw?.output;
}

export function extractDisplayText(value: unknown, depth = 0): string | undefined {
  if (depth > 5) {
    return undefined;
  }
  if (typeof value === "string") {
    return value.trim().length > 0 ? value : undefined;
  }
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => extractDisplayText(item, depth + 1))
      .filter((item): item is string => item !== undefined);
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  if (!isPlainRecord(value)) {
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
      return String(value);
    }
    return undefined;
  }
  for (const key of ["content", "output", "result", "text", "message", "error"]) {
    const text = extractDisplayText(value[key], depth + 1);
    if (text) {
      return text;
    }
  }
  const rawOutput = value.rawOutput;
  if (isPlainRecord(rawOutput)) {
    const text = extractDisplayText(rawOutput, depth + 1);
    if (text) {
      return text;
    }
  }
  return undefined;
}
