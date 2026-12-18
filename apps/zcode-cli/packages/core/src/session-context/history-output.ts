import type {
  HistoryAction,
  HistoryGrepMatch,
  HistoryListEntry,
  HistoryOutput,
} from "@zcode/contracts";
import { longestFittingPrefix, outputFitsHistoryBudget, packHistoryItems } from "./history-budget.js";

export function packHistoryListEntries(
  entries: HistoryListEntry[],
  offset: number,
  limit: number,
): HistoryOutput {
  const candidates = entries.slice(offset, offset + limit);
  return packHistoryItems<HistoryListEntry>(
    candidates,
    offset,
    entries.length,
    (items, truncated, nextOffset) => listOutput(items, entries.length, truncated, nextOffset),
    (entry, buildCandidate) => fitListEntry(entry, buildCandidate),
  ).output;
}

export function packHistoryReadLines(input: {
  path: string;
  lines: string[];
  offset: number;
  limit: number;
}): HistoryOutput {
  const totalLines = input.lines.length;
  const candidates = input.lines.slice(input.offset - 1, input.offset - 1 + input.limit);
  return packHistoryItems<string>(
    candidates,
    input.offset,
    totalLines,
    (items, truncated, nextOffset) =>
      readOutput(input.path, items, input.offset, totalLines, truncated, nextOffset),
    (line, buildCandidate) =>
      fitTextCandidate(line, (prefix) => buildCandidate(prefix)),
  ).output;
}

export function packHistoryGlobPaths(
  paths: string[],
  offset: number,
  limit: number,
): HistoryOutput {
  const candidates = paths.slice(offset, offset + limit);
  return packHistoryItems<string>(
    candidates,
    offset,
    paths.length,
    (items, truncated, nextOffset) => globOutput(items, paths.length, truncated, nextOffset),
    (path, buildCandidate) =>
      fitTextCandidate(path, (prefix) => buildCandidate(prefix)),
  ).output;
}

export function packHistoryGrepMatches(
  matches: HistoryGrepMatch[],
  offset: number,
  limit: number,
): HistoryOutput {
  const candidates = matches.slice(offset, offset + limit);
  return packHistoryItems<HistoryGrepMatch>(
    candidates,
    offset,
    matches.length,
    (items, truncated, nextOffset) =>
      grepMatchesOutput(items, matches.length, truncated, nextOffset),
    (match, buildCandidate) => fitGrepMatch(match, buildCandidate),
  ).output;
}

export function packHistoryGrepFiles(
  files: string[],
  offset: number,
  limit: number,
): HistoryOutput {
  const candidates = files.slice(offset, offset + limit);
  return packHistoryItems<string>(
    candidates,
    offset,
    files.length,
    (items, truncated, nextOffset) => grepFilesOutput(items, files.length, truncated, nextOffset),
    (file, buildCandidate) => fitTextCandidate(file, (prefix) => buildCandidate(prefix)),
  ).output;
}

export function historyFailureOutput(
  action: HistoryAction,
  status: "not_found" | "failed",
  error: string,
  path?: string,
): HistoryOutput {
  const output: HistoryOutput = {
    status,
    action,
    source: "none",
    truncated: false,
    error,
  };
  if (action === "read" && path !== undefined) output.path = path;
  return output;
}

function fitTextCandidate(
  text: string,
  buildCandidate: (prefix: string) => HistoryOutput,
): string {
  return (
    longestFittingPrefix(text, (prefix) =>
      outputFitsHistoryBudget(buildCandidate(prefix)) ? prefix : undefined,
    ) ?? ""
  );
}

function fitListEntry(
  entry: HistoryListEntry,
  buildCandidate: (entry: HistoryListEntry) => HistoryOutput,
): HistoryListEntry {
  const check = (candidate: HistoryListEntry): HistoryListEntry | undefined =>
    outputFitsHistoryBudget(buildCandidate(candidate)) ? candidate : undefined;
  const direct = check(entry);
  if (direct) return direct;
  if (entry.summary !== undefined) {
    const fittedSummary = longestFittingPrefix(entry.summary, (prefix) => {
      const { summary: _ignored, ...withoutSummary } = entry;
      return check(prefix.length === 0 ? withoutSummary : { ...withoutSummary, summary: prefix });
    });
    if (fittedSummary) return fittedSummary;
  }
  const { summary: _ignored, ...base } = entry;
  const fittedPath = longestFittingPrefix(base.path, (prefix) =>
    check({ ...base, path: prefix }),
  );
  if (fittedPath) return fittedPath;
  const fittedName = longestFittingPrefix(base.name, (prefix) =>
    check({ ...base, name: prefix }),
  );
  if (fittedName) return fittedName;
  const fittedPathOnly = longestFittingPrefix(base.path, (prefix) =>
    check({ ...base, path: prefix, name: "" }),
  );
  if (fittedPathOnly) {
    const fittedRest = longestFittingPrefix(base.name, (prefix) =>
      check({ ...fittedPathOnly, name: prefix }),
    );
    if (fittedRest) return fittedRest;
  }
  return base;
}

function fitGrepMatch(
  match: HistoryGrepMatch,
  buildCandidate: (match: HistoryGrepMatch) => HistoryOutput,
): HistoryGrepMatch {
  const check = (candidate: HistoryGrepMatch): HistoryGrepMatch | undefined =>
    outputFitsHistoryBudget(buildCandidate(candidate)) ? candidate : undefined;
  const direct = check(match);
  if (direct) return direct;
  const fittedWithContext = longestFittingPrefix(match.text, (prefix) =>
    check({ ...match, text: prefix }),
  );
  if (fittedWithContext) return fittedWithContext;
  const withoutContext: HistoryGrepMatch = { path: match.path, line: match.line, text: match.text };
  const stripped = check(withoutContext);
  if (stripped) return stripped;
  const fittedText = longestFittingPrefix(match.text, (prefix) =>
    check({ ...withoutContext, text: prefix }),
  );
  if (fittedText) return fittedText;
  const emptyText: HistoryGrepMatch = { path: match.path, line: match.line, text: "" };
  const emptyChecked = check(emptyText);
  if (emptyChecked) return emptyChecked;
  const fittedPath = longestFittingPrefix(match.path, (prefix) =>
    check({ ...emptyText, path: prefix }),
  );
  return fittedPath ?? emptyText;
}

function listOutput(
  entries: HistoryListEntry[],
  totalCount: number,
  truncated: boolean,
  nextOffset: number | undefined,
): HistoryOutput {
  const output: HistoryOutput = {
    status: "success",
    action: "list",
    source: "local",
    truncated,
    totalCount,
    entries,
  };
  if (truncated && nextOffset !== undefined) output.nextOffset = nextOffset;
  return output;
}

function readOutput(
  path: string,
  lines: string[],
  offset: number,
  totalLines: number,
  truncated: boolean,
  nextOffset: number | undefined,
): HistoryOutput {
  const output: HistoryOutput = {
    status: "success",
    action: "read",
    source: "local",
    truncated,
    totalCount: totalLines,
    path,
    content: lines.join("\n"),
    startLine: offset,
    endLine: lines.length > 0 ? offset + lines.length - 1 : offset - 1,
    totalLines,
  };
  if (truncated && nextOffset !== undefined) output.nextOffset = nextOffset;
  return output;
}

function globOutput(
  paths: string[],
  totalCount: number,
  truncated: boolean,
  nextOffset: number | undefined,
): HistoryOutput {
  const output: HistoryOutput = {
    status: "success",
    action: "glob",
    source: "local",
    truncated,
    totalCount,
    paths,
  };
  if (truncated && nextOffset !== undefined) output.nextOffset = nextOffset;
  return output;
}

function grepMatchesOutput(
  matches: HistoryGrepMatch[],
  totalCount: number,
  truncated: boolean,
  nextOffset: number | undefined,
): HistoryOutput {
  const output: HistoryOutput = {
    status: "success",
    action: "grep",
    source: "local",
    truncated,
    totalCount,
    matches,
  };
  if (truncated && nextOffset !== undefined) output.nextOffset = nextOffset;
  return output;
}

function grepFilesOutput(
  files: string[],
  totalCount: number,
  truncated: boolean,
  nextOffset: number | undefined,
): HistoryOutput {
  const output: HistoryOutput = {
    status: "success",
    action: "grep",
    source: "local",
    truncated,
    totalCount,
    files,
  };
  if (truncated && nextOffset !== undefined) output.nextOffset = nextOffset;
  return output;
}
