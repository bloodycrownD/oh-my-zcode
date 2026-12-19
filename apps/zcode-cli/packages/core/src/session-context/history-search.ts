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
  HISTORY_MAX_MESSAGES_ACROSS_SESSIONS,
  HistoryLoadBudget,
  HistoryScopeTooLargeError,
  renderHistoryFile,
  renderHistoryVirtualFile,
  splitHistoryLines,
  type HistoryDataLoader,
} from "./history-render.js";

export type { HistoryDataLoader } from "./history-render.js";

export interface HistorySearchOptions {
  selfSessionId?: string;
  abortSignal?: AbortSignal;
}

type HistoryPreparedSearch =
  | {
      ok: true;
      prepared: PreparedHistoryTree;
      loadMessages: HistoryMessagesLoader;
      budget: HistoryLoadBudget;
      resolved: Extract<HistoryResolveResult, { ok: true }>;
    }
  | { ok: false; output: HistoryOutput };

/**
 * 跨会话检索（从 / 或 /sessions 发起）必须逐会话加载全部正文才能列出文件，整个会话库
 * 可以把代理进程撑到内存溢出，所以路径解析之后按加载预算封顶；路径落在单个会话内不封顶。
 */
async function prepareSearch(
  action: "list" | "read" | "glob" | "grep",
  path: string,
  loader: HistoryDataLoader,
  options: HistorySearchOptions,
  sourcePath?: string,
): Promise<HistoryPreparedSearch> {
  const budget = new HistoryLoadBudget(HISTORY_MAX_MESSAGES_ACROSS_SESSIONS, options.abortSignal);
  budget.singleSession = true;
  const loadMessages = createCachedMessagesLoader(loader, budget);
  try {
    const prepared = await prepareTree(loader);
    const resolved = await resolvePath(path, prepared, options, loadMessages);
    if (!resolved.ok) {
      return {
        ok: false,
        output: historyFailureOutput(action, resolved.status, resolved.error, sourcePath),
      };
    }
    budget.singleSession = "sessionNode" in resolved.node;
    return { ok: true, prepared, loadMessages, budget, resolved };
  } catch (error) {
    return { ok: false, output: historySearchErrorOutput(action, error) };
  }
}

/** 范围过大转成可读的失败输出；中止与其它错误原样抛出。 */
function historySearchErrorOutput(
  action: "list" | "read" | "glob" | "grep",
  error: unknown,
): HistoryOutput {
  if (error instanceof HistoryScopeTooLargeError) {
    return historyFailureOutput(action, "failed", error.message);
  }
  throw error;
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
  const search = await prepareSearch("list", path, loader, options);
  if (!search.ok) return search.output;
  const { loadMessages, resolved } = search;
  if (resolved.node.kind === "file") {
    return historyFailureOutput("list", "failed", `Path is not a directory: ${resolved.path}`);
  }
  let entries: HistoryDirEntry[];
  try {
    entries = await listVirtualDir(resolved.node, { loadMessages });
  } catch (error) {
    return historySearchErrorOutput("list", error);
  }
  return packHistoryListEntries(entries.map(toListEntry), offset, limit);
}

export async function readHistory(
  param: HistoryReadParam,
  loader: HistoryDataLoader,
  options: HistorySearchOptions = {},
): Promise<HistoryOutput> {
  const offset = param.offset ?? 1;
  const limit = param.limit ?? 2000;
  const search = await prepareSearch("read", param.path, loader, options, param.path);
  if (!search.ok) return search.output;
  const { loadMessages, resolved } = search;
  if (resolved.node.kind !== "file") {
    return historyFailureOutput(
      "read",
      "failed",
      `Path is not a file: ${resolved.path}`,
      resolved.path,
    );
  }
  let rendered: Awaited<ReturnType<typeof renderHistoryVirtualFile>>;
  try {
    rendered = await renderHistoryVirtualFile(resolved.node, loadMessages);
  } catch (error) {
    return historySearchErrorOutput("read", error);
  }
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
  const search = await prepareSearch("glob", path, loader, options);
  if (!search.ok) return search.output;
  const { loadMessages, budget, resolved } = search;
  if (resolved.node.kind === "file") {
    return historyFailureOutput("glob", "failed", `Path is not a directory: ${resolved.path}`);
  }
  let files: HistoryDirEntry[];
  try {
    files = await walkVirtualFiles(resolved.node, {
      loadMessages,
      onVisit: () => budget.tick(),
    });
  } catch (error) {
    return historySearchErrorOutput("glob", error);
  }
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
  const search = await prepareSearch("grep", path, loader, options);
  if (!search.ok) return search.output;
  const { loadMessages, budget, prepared, resolved } = search;
  if (resolved.node.kind === "file") {
    return historyFailureOutput("grep", "failed", `Path is not a directory: ${resolved.path}`);
  }
  let files: HistoryDirEntry[];
  try {
    files = await walkVirtualFiles(resolved.node, {
      loadMessages,
      onVisit: () => budget.tick(),
    });
  } catch (error) {
    return historySearchErrorOutput("grep", error);
  }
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
  for (const [searchIndex, entry] of searched.entries()) {
    if (searchIndex % 64 === 0) await budget.tick();
    const file = entry.file;
    if (!file) continue;
    const sessionNode = prepared.nodesById.get(file.sessionId);
    if (!sessionNode) continue;
    let rendered: Awaited<ReturnType<typeof renderHistoryFile>>;
    try {
      rendered = await renderHistoryFile(file, sessionNode, loadMessages);
    } catch (error) {
      return historySearchErrorOutput("grep", error);
    }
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
