import {
  type HistoryGlobParam,
  type HistoryGrepMatch,
  type HistoryGrepParam,
  type HistoryListEntry,
  type HistoryListParam,
  type HistoryOutput,
  type HistoryReadParam,
} from "@zcode/contracts";
import { rememberGrepLineNumbers } from "./history-format.js";
import { matchHistoryGlob } from "./history-glob.js";
import {
  historyFailureOutput,
  packHistoryGlobPaths,
  packHistoryGrepFiles,
  packHistoryGrepMatches,
  packHistoryListEntries,
  packHistoryReadLines,
} from "./history-output.js";
import {
  buildSessionTree,
  compareHistoryPaths,
  listVirtualDir,
  resolveVirtualPath,
  walkVirtualFiles,
  type HistoryDirEntry,
  type HistoryMessagesLoader,
  type HistoryResolveResult,
  type HistorySessionNode,
} from "./history-path.js";
import {
  createCachedMessagesLoader,
  renderHistoryFile,
  renderHistoryVirtualFile,
  splitHistoryLines,
  type HistoryDataLoader,
} from "./history-render.js";

export type { HistoryDataLoader } from "./history-render.js";

export interface HistorySearchOptions {
  selfSessionId?: string;
}

interface PreparedHistoryTree {
  tree: HistorySessionNode[];
  nodesById: Map<string, HistorySessionNode>;
}

export async function listHistory(
  param: HistoryListParam,
  loader: HistoryDataLoader,
  options: HistorySearchOptions = {},
): Promise<HistoryOutput> {
  const path = param.path ?? "/";
  const limit = param.limit ?? 100;
  const offset = param.offset ?? 0;
  const prepared = await prepareTree(loader);
  const loadMessages = createCachedMessagesLoader(loader);
  const resolved = await resolvePath(path, prepared, options, loadMessages);
  if (!resolved.ok) return historyFailureOutput("list", resolved.status, resolved.error);
  if (resolved.node.kind === "file") {
    return historyFailureOutput("list", "failed", `Path is not a directory: ${resolved.path}`);
  }
  const entries = await listVirtualDir(resolved.node, { loadMessages });
  return packHistoryListEntries(entries.map(toListEntry), offset, limit);
}

export async function readHistory(
  param: HistoryReadParam,
  loader: HistoryDataLoader,
  options: HistorySearchOptions = {},
): Promise<HistoryOutput> {
  const offset = param.offset ?? 1;
  const limit = param.limit ?? 2000;
  const prepared = await prepareTree(loader);
  const loadMessages = createCachedMessagesLoader(loader);
  const resolved = await resolvePath(param.path, prepared, options, loadMessages);
  if (!resolved.ok) {
    return historyFailureOutput("read", resolved.status, resolved.error, param.path);
  }
  if (resolved.node.kind !== "file") {
    return historyFailureOutput(
      "read",
      "failed",
      `Path is not a file: ${resolved.path}`,
      resolved.path,
    );
  }
  const rendered = await renderHistoryVirtualFile(resolved.node, loadMessages);
  if (!rendered.ok) {
    return historyFailureOutput("read", rendered.status, rendered.error, resolved.path);
  }
  return packHistoryReadLines({
    path: resolved.path,
    lines: splitHistoryLines(rendered.content),
    offset,
    limit,
  });
}

export async function globHistory(
  param: HistoryGlobParam,
  loader: HistoryDataLoader,
  options: HistorySearchOptions = {},
): Promise<HistoryOutput> {
  const path = param.path ?? "/";
  const limit = param.limit ?? 100;
  const offset = param.offset ?? 0;
  const prepared = await prepareTree(loader);
  const loadMessages = createCachedMessagesLoader(loader);
  const resolved = await resolvePath(path, prepared, options, loadMessages);
  if (!resolved.ok) return historyFailureOutput("glob", resolved.status, resolved.error);
  if (resolved.node.kind === "file") {
    return historyFailureOutput("glob", "failed", `Path is not a directory: ${resolved.path}`);
  }
  const files = await walkVirtualFiles(resolved.node, { loadMessages });
  const paths = files
    .map((entry) => entry.path)
    .filter((filePath) => matchesGlob(filePath, resolved.path, param.pattern))
    .sort(compareHistoryPaths);
  return packHistoryGlobPaths(paths, offset, limit);
}

export async function grepHistory(
  param: HistoryGrepParam,
  loader: HistoryDataLoader,
  options: HistorySearchOptions = {},
): Promise<HistoryOutput> {
  let matcher: RegExp;
  try {
    matcher = new RegExp(param.pattern, param["-i"] ? "i" : "");
  } catch (error) {
    return historyFailureOutput(
      "grep",
      "failed",
      `Invalid regular expression: ${errorToMessage(error)}`,
    );
  }
  const path = param.path ?? "/";
  const outputMode = param.output_mode ?? "content";
  const headLimit = param.head_limit ?? 250;
  const offset = param.offset ?? 0;
  const prepared = await prepareTree(loader);
  const loadMessages = createCachedMessagesLoader(loader);
  const resolved = await resolvePath(path, prepared, options, loadMessages);
  if (!resolved.ok) return historyFailureOutput("grep", resolved.status, resolved.error);
  if (resolved.node.kind === "file") {
    return historyFailureOutput("grep", "failed", `Path is not a directory: ${resolved.path}`);
  }
  const files = await walkVirtualFiles(resolved.node, { loadMessages });
  const globPattern = param.glob;
  const searched =
    globPattern === undefined
      ? files
      : files.filter((entry) => matchesGlob(entry.path, resolved.path, globPattern));
  const beforeCount = Math.max(param["-B"] ?? 0, param["-C"] ?? 0);
  const afterCount = Math.max(param["-A"] ?? 0, param["-C"] ?? 0);
  const matches: HistoryGrepMatch[] = [];
  const matchingFiles: string[] = [];
  const counts: string[] = [];
  for (const entry of searched) {
    const file = entry.file;
    if (!file) continue;
    const sessionNode = prepared.nodesById.get(file.sessionId);
    if (!sessionNode) continue;
    const rendered = await renderHistoryFile(file, sessionNode, loadMessages);
    if (!rendered.ok) continue;
    const lines = splitHistoryLines(rendered.content);
    const matchedLines: number[] = [];
    for (let index = 0; index < lines.length; index += 1) {
      if (matcher.test(lines[index]!)) matchedLines.push(index);
    }
    if (matchedLines.length === 0) continue;
    matchingFiles.push(entry.path);
    counts.push(`${entry.path}:${matchedLines.length}`);
    if (outputMode !== "content") continue;
    for (const lineIndex of matchedLines) {
      const match: HistoryGrepMatch = {
        path: entry.path,
        line: lineIndex + 1,
        text: lines[lineIndex]!,
      };
      const before =
        beforeCount > 0 ? lines.slice(Math.max(0, lineIndex - beforeCount), lineIndex) : [];
      const after = afterCount > 0 ? lines.slice(lineIndex + 1, lineIndex + 1 + afterCount) : [];
      if (before.length > 0) match.before = before;
      if (after.length > 0) match.after = after;
      matches.push(match);
    }
  }

  if (outputMode === "content") {
    matches.sort(
      (left, right) => compareHistoryPaths(left.path, right.path) || left.line - right.line,
    );
    const output = packHistoryGrepMatches(matches, offset, headLimit);
    rememberGrepLineNumbers(output, param["-n"] !== false);
    return output;
  }
  const fileItems = outputMode === "files_with_matches" ? matchingFiles : counts;
  return packHistoryGrepFiles(fileItems, offset, headLimit);
}

async function prepareTree(loader: HistoryDataLoader): Promise<PreparedHistoryTree> {
  const sessions = await loader.loadSessions();
  const tree = buildSessionTree(sessions);
  const nodesById = new Map<string, HistorySessionNode>();
  const visit = (node: HistorySessionNode): void => {
    nodesById.set(node.session.id, node);
    for (const child of node.children) visit(child);
    for (const fork of node.forks) visit(fork);
  };
  for (const root of tree) visit(root);
  return { tree, nodesById };
}

function resolvePath(
  input: string,
  prepared: PreparedHistoryTree,
  options: HistorySearchOptions,
  loadMessages: HistoryMessagesLoader,
): Promise<HistoryResolveResult> {
  return resolveVirtualPath(input, {
    tree: prepared.tree,
    ...(options.selfSessionId === undefined ? {} : { selfSessionId: options.selfSessionId }),
    loadMessages,
  });
}

function toListEntry(entry: HistoryDirEntry): HistoryListEntry {
  return entry.summary === undefined
    ? { path: entry.path, name: entry.name, kind: entry.kind }
    : { path: entry.path, name: entry.name, kind: entry.kind, summary: entry.summary };
}

function pathRelativeToBase(filePath: string, basePath: string): string {
  if (basePath === "/") return filePath.startsWith("/") ? filePath.slice(1) : filePath;
  const prefix = basePath.endsWith("/") ? basePath : `${basePath}/`;
  return filePath.startsWith(prefix) ? filePath.slice(prefix.length) : filePath;
}

function matchesGlob(filePath: string, basePath: string, pattern: string): boolean {
  if (matchHistoryGlob(filePath, pattern)) return true;
  return matchHistoryGlob(pathRelativeToBase(filePath, basePath), pattern);
}

function errorToMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
