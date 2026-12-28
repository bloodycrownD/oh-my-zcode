import type { SessionId } from "@zcode/contracts";
import { HistoryScopeTooLargeError, type HistoryLoadBudget } from "./history-render.js";
import { matchHistoryGlob } from "./history-glob.js";
import {
  compareHistoryPaths,
  walkVirtualFiles,
  type HistoryDirEntry,
  type HistoryMessagesLoader,
  type HistoryResolveResult,
  type HistorySessionNode,
  type HistoryVirtualDirNode,
} from "./history-path.js";
import type { HistoryDataLoader } from "./history-render.js";

/** grep 只用到会话树的根节点列表。 */
export interface GrepPreparedTree {
  tree: readonly HistorySessionNode[];
}

const STORE_SEARCH_HIT_LIMIT = 5_000;

/**
 * 关键词匹配器。literal 是原样子串；like 把 % 当任意多字符、_ 当单字符（反斜杠转义）。
 * 内部用正则实现 like，但模型传入的 pattern 永远不会被当成正则。
 */
export function createTextMatcher(
  pattern: string,
  mode: "literal" | "like",
  ignoreCase: boolean,
): (line: string) => boolean {
  if (mode === "literal") {
    const needle = ignoreCase ? pattern.toLowerCase() : pattern;
    return (line) => (ignoreCase ? line.toLowerCase() : line).includes(needle);
  }
  // 与 SQL LIKE 的 `%pattern%` 一致：匹配行内任意位置，通配符可以出现在 pattern 的任何地方。
  let source = "^[\\s\\S]*?";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    const next = pattern[index + 1];
    if (char === "\\" && (next === "%" || next === "_" || next === "\\")) {
      source += next!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      index += 1;
    } else if (char === "%") source += "[\\s\\S]*";
    else if (char === "_") source += "[\\s\\S]";
    else source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  const regexp = new RegExp(`${source}[\\s\\S]*$`, ignoreCase ? "i" : "");
  return (line) => regexp.test(line);
}

interface StoreSearchedFiles {
  files: HistoryDirEntry[];
  note?: string;
}

/**
 * 走存储层检索：先让它按正文索引筛出命中的 (会话, 消息)，再只为这些会话枚举虚拟文件，
 * 只保留命中消息对应的文件。没有下推能力的宿主不走这里。
 */
export async function collectStoreSearchedFiles(input: {
  budget: HistoryLoadBudget;
  /** 调用方在省略 path 时给出的默认范围；有值时只在这些会话里搜。 */
  defaultScope?: { workspace: readonly SessionId[] };
  glob: string | undefined;
  loader: HistoryDataLoader;
  loadMessages: HistoryMessagesLoader;
  mode: "literal" | "like";
  ignoreCase: boolean;
  pattern: string;
  prepared: GrepPreparedTree;
  resolved: Extract<HistoryResolveResult, { ok: true }>;
}): Promise<StoreSearchedFiles> {
  const search = input.loader.searchSessionText;
  if (!search) return { files: [] };
  const entries = scopeEntries(input.resolved.node, input.prepared);
  const coversAll = input.resolved.node.kind === "root" || input.resolved.node.kind === "sessions";
  const scopedIds = input.defaultScope
    ? [...new Set(input.defaultScope.workspace)]
    : coversAll
      ? undefined
      : [...new Set(entries.flatMap(sessionSubtreeIds))];
  const result = await search({
    pattern: input.pattern,
    mode: input.mode,
    ignoreCase: input.ignoreCase,
    ...(scopedIds === undefined ? {} : { sessionIDs: scopedIds as SessionId[] }),
    limit: STORE_SEARCH_HIT_LIMIT,
  });
  const note = result.truncated
    ? `More than ${STORE_SEARCH_HIT_LIMIT.toLocaleString("en-US")} message texts matched; results are incomplete. Narrow the path or pattern.`
    : undefined;
  const hitKeys = new Set(result.hits.map((hit) => `${hit.sessionID}\u0000${hit.messageID}`));
  if (hitKeys.size === 0) return { files: [], note };
  const hitSessionIds = new Set<string>(result.hits.map((hit) => hit.sessionID));
  const files: HistoryDirEntry[] = [];
  try {
    for (const entry of entries) {
      await input.budget.tick();
      const subtree = new Set(sessionSubtreeIds(entry));
      if (!result.hits.some((hit) => subtree.has(hit.sessionID))) continue;
      const walked = await walkVirtualFiles(entry, {
        loadMessages: input.loadMessages,
        onVisit: () => input.budget.tick(),
        shouldVisit: (node) =>
          node.kind === "children" || node.kind === "forks"
            ? sessionSubtreeIds(node).some((id) => hitSessionIds.has(id))
            : "sessionNode" in node && hitSessionIds.has(node.sessionNode.session.id),
      });
      for (const file of walked) {
        const ref = file.file;
        if (!ref || ref.file !== "message" || ref.messageID === undefined) continue;
        if (!hitKeys.has(`${ref.sessionId}\u0000${ref.messageID}`)) continue;
        if (input.glob !== undefined && !matchesGlob(file.path, input.resolved.path, input.glob)) {
          continue;
        }
        files.push(file);
      }
    }
  } catch (error) {
    // 命中会话自身的正文就能超过预算（长会话带着大量工具输出的子会话）。从根路径发起时调用方
    // 看不到是哪些会话命中，失败信息里点名，下一次才能直接收窄到具体会话。
    if (error instanceof HistoryScopeTooLargeError) {
      throw new HistoryScopeTooLargeError(error.limit, describeHitSessions(hitSessionIds));
    }
    throw error;
  }
  // 与 walkVirtualFiles 的返回保持同一顺序，files_with_matches / count 模式按路径列出。
  files.sort((left, right) => compareHistoryPaths(left.path, right.path));
  return { files, note };
}

const HIT_SESSIONS_LISTED = 6;

function describeHitSessions(hitSessionIds: ReadonlySet<string>): string {
  const ids = [...hitSessionIds].sort();
  const shown = ids.slice(0, HIT_SESSIONS_LISTED).join(", ");
  const rest = ids.length - Math.min(ids.length, HIT_SESSIONS_LISTED);
  return `${ids.length.toLocaleString("en-US")} session(s) matched; narrow the path to one of them (path=/sessions/<sessionId>/messages): ${shown}${rest > 0 ? ` (+${rest} more)` : ""}`;
}

/**
 * 把检索路径换算成要枚举的入口目录。根路径与 /sessions 是每个根会话一个入口；children/
 * forks 就是它自己；落在某个会话内部（含其 branches）时，入口是该会话目录或那个分支子树。
 */
function scopeEntries(
  node: Extract<HistoryResolveResult, { ok: true }>["node"],
  prepared: GrepPreparedTree,
): HistoryVirtualDirNode[] {
  if (node.kind === "root" || node.kind === "sessions") {
    return prepared.tree.map(
      (sessionNode): HistoryVirtualDirNode => ({
        kind: "session",
        path: `/sessions/${sessionNode.session.id}`,
        sessionNode,
      }),
    );
  }
  if (node.kind === "children" || node.kind === "forks") return [node];
  if (node.kind === "branches" || node.kind === "branch" || node.kind === "branchMessages") {
    return [node];
  }
  const marker = `/${node.sessionNode.session.id}`;
  const at = node.path.lastIndexOf(marker);
  const dirPath = at < 0 ? node.path : node.path.slice(0, at + marker.length);
  return [{ kind: "session", path: dirPath, sessionNode: node.sessionNode }];
}

/** 该入口目录下会出现的全部会话：会话自身（children/forks 入口除外）加嵌套的子会话与分叉。 */
function sessionSubtreeIds(node: HistoryVirtualDirNode): string[] {
  const sessionNode = "sessionNode" in node ? node.sessionNode : undefined;
  if (!sessionNode) return [];
  const ids: string[] = [];
  const visit = (current: HistorySessionNode): void => {
    ids.push(current.session.id);
    for (const child of current.children) visit(child);
    for (const fork of current.forks) visit(fork);
  };
  if (node.kind === "children") {
    for (const child of sessionNode.children) visit(child);
    return ids;
  }
  if (node.kind === "forks") {
    for (const fork of sessionNode.forks) visit(fork);
    return ids;
  }
  visit(sessionNode);
  return ids;
}

function pathRelativeToBase(filePath: string, basePath: string): string {
  if (basePath === "/") return filePath.startsWith("/") ? filePath.slice(1) : filePath;
  const prefix = basePath.endsWith("/") ? basePath : `${basePath}/`;
  return filePath.startsWith(prefix) ? filePath.slice(prefix.length) : filePath;
}

export function matchesGlob(filePath: string, basePath: string, pattern: string): boolean {
  if (matchHistoryGlob(filePath, pattern)) return true;
  return matchHistoryGlob(pathRelativeToBase(filePath, basePath), pattern);
}
