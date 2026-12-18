import type { HistoryBranchKind, HistoryFileRef } from "./history-types.js";
import {
  activeBranchDirName,
  isCanonicalGenerationDir,
  parseMessageFileName,
  type HistoryMessagesLoader,
  type HistorySessionNode,
  type HistoryVirtualNode,
} from "./history-tree.js";
import { discardedMessageCount, findVisibleBranchMessage } from "./history-directory.js";

export { buildSessionTree, compareHistoryPaths, isHistoryFileNode } from "./history-tree.js";
export type {
  HistoryDirDeps,
  HistoryDirEntry,
  HistoryMessageRole,
  HistoryMessagesLoader,
  HistorySessionNode,
  HistoryVirtualDirNode,
  HistoryVirtualFileNode,
  HistoryVirtualNode,
} from "./history-tree.js";
export { listVirtualDir, walkVirtualFiles } from "./history-directory.js";

export interface HistoryPathDeps {
  tree: readonly HistorySessionNode[];
  selfSessionId?: string;
  /** 校验 discarded 与消息文件所需的消息加载依赖；直接调用省略时按空消息序列处理。 */
  loadMessages?: HistoryMessagesLoader;
}
export type HistoryResolveResult =
  | { ok: true; node: HistoryVirtualNode; path: string }
  | { ok: false; status: "not_found" | "failed"; error: string };
const NO_MESSAGES: HistoryMessagesLoader = () => [];

export async function resolveVirtualPath(
  input: string,
  deps: HistoryPathDeps,
): Promise<HistoryResolveResult> {
  if (typeof input !== "string" || input.length === 0)
    return failed("History path must be a non-empty absolute path.");
  const split = splitVirtualSegments(input);
  if (!split.ok) return failed(split.error);
  let segments = split.segments;
  if (segments[0] === "self") {
    const selfSegments = findSelfSessionSegments(deps.tree, deps.selfSessionId);
    if (!selfSegments)
      return notFound(`Session ${deps.selfSessionId ?? "(none)"} was not found for /self.`);
    segments = [...selfSegments, ...segments.slice(1)];
  }
  return resolveCanonicalSegments(segments, deps.tree, deps.loadMessages ?? NO_MESSAGES);
}

async function resolveCanonicalSegments(
  segments: readonly string[],
  tree: readonly HistorySessionNode[],
  loadMessages: HistoryMessagesLoader,
): Promise<HistoryResolveResult> {
  if (segments.length === 0) return okNode({ kind: "root", path: "/", roots: tree });
  if (segments[0] !== "sessions") return failed(`Unknown root path segment: ${segments[0]}`);
  if (segments.length === 1) return okNode({ kind: "sessions", path: "/sessions", roots: tree });
  const rootId = segments[1]!;
  if (!isValidSessionId(rootId)) return failed(`Invalid session id segment: ${rootId}`);
  const rootNode = tree.find((node) => node.session.id === rootId);
  if (!rootNode) return notFound(`Session ${rootId} was not found.`);
  let sessionNode: HistorySessionNode = rootNode;
  let basePath = `/sessions/${rootId}`;
  for (let index = 2; index <= segments.length; ) {
    if (index === segments.length) return okNode({ kind: "session", path: basePath, sessionNode });
    const segment = segments[index]!;
    const next = segments[index + 1];
    if (segment === "meta.md") {
      if (next !== undefined) return failed(`Path continues past file: ${basePath}/meta.md`);
      const file: HistoryFileRef = {
        sessionId: sessionNode.session.id,
        branch: "active",
        file: "sessionMeta",
      };
      return okNode({ kind: "file", path: `${basePath}/meta.md`, file, sessionNode });
    }
    if (segment === "messages") {
      const messagesPath = `${basePath}/messages`;
      if (next === undefined) return okNode({ kind: "messages", path: messagesPath, sessionNode });
      return resolveMessageFile(
        segments,
        index + 1,
        messagesPath,
        sessionNode,
        "active",
        loadMessages,
      );
    }
    if (segment === "branches")
      return resolveBranchPath(
        segments,
        index + 1,
        `${basePath}/branches`,
        sessionNode,
        loadMessages,
      );
    if (segment === "children" || segment === "forks") {
      const dirPath = `${basePath}/${segment}`;
      if (next === undefined) {
        return okNode(
          segment === "children"
            ? { kind: "children", path: dirPath, sessionNode }
            : { kind: "forks", path: dirPath, sessionNode },
        );
      }
      if (!isValidSessionId(next)) return failed(`Invalid session id segment: ${next}`);
      const list = segment === "children" ? sessionNode.children : sessionNode.forks;
      const child = list.find((node) => node.session.id === next);
      if (!child) return notFound(`Session ${next} was not found under ${dirPath}.`);
      sessionNode = child;
      basePath = `${dirPath}/${next}`;
      index += 2;
      continue;
    }
    return failed(`Unknown path segment under session: ${segment}`);
  }
  return okNode({ kind: "root", path: "/", roots: tree });
}

async function resolveBranchPath(
  segments: readonly string[],
  index: number,
  branchesPath: string,
  sessionNode: HistorySessionNode,
  loadMessages: HistoryMessagesLoader,
): Promise<HistoryResolveResult> {
  const segment = segments[index];
  if (segment === undefined) return okNode({ kind: "branches", path: branchesPath, sessionNode });
  const branchPath = `${branchesPath}/${segment}`;
  let branch: HistoryBranchKind;
  if (segment === "discarded") {
    // 只有 revert 存在且确有残留消息时才提供 discarded，与 /branches 列表保持同一判定。
    if ((await discardedMessageCount(sessionNode, loadMessages)) === 0)
      return notFound(`Branch directory was not found: ${branchPath}`);
    branch = "discarded";
  } else if (isCanonicalGenerationDir(segment)) {
    if (segment !== activeBranchDirName(sessionNode.session))
      return notFound(`Branch directory was not found: ${branchPath}`);
    branch = "active";
  } else return failed(`Invalid branch directory segment: ${segment}`);
  const branchIndex = index + 1;
  if (branchIndex >= segments.length)
    return okNode({ kind: "branch", path: branchPath, sessionNode, branch });
  const branchSegment = segments[branchIndex]!;
  const next = segments[branchIndex + 1];
  if (branchSegment === "meta.md") {
    if (next !== undefined) return failed(`Path continues past file: ${branchPath}/meta.md`);
    const file: HistoryFileRef = { sessionId: sessionNode.session.id, branch, file: "branchMeta" };
    return okNode({ kind: "file", path: `${branchPath}/meta.md`, file, sessionNode });
  }
  if (branchSegment === "messages") {
    const messagesPath = `${branchPath}/messages`;
    if (next === undefined)
      return okNode({ kind: "branchMessages", path: messagesPath, sessionNode, branch });
    return resolveMessageFile(
      segments,
      branchIndex + 1,
      messagesPath,
      sessionNode,
      branch,
      loadMessages,
    );
  }
  return failed(`Unknown path segment under branch: ${branchSegment}`);
}

async function resolveMessageFile(
  segments: readonly string[],
  index: number,
  dirPath: string,
  sessionNode: HistorySessionNode,
  branch: HistoryBranchKind,
  loadMessages: HistoryMessagesLoader,
): Promise<HistoryResolveResult> {
  const name = segments[index]!;
  const parsed = parseMessageFileName(name);
  if (!parsed) return failed(`Invalid message file name: ${name}`);
  if (index + 1 < segments.length) return failed(`Path continues past file: ${dirPath}/${name}`);
  // 序号与 role 必须对应分支可见消息，路径层直接给出 not_found，避免 read 与 list/glob/grep 分类不一致。
  const message = await findVisibleBranchMessage(sessionNode, branch, parsed.ordinal, loadMessages);
  if (!message)
    return notFound(
      `Message ${parsed.ordinal} was not found in the ${branch} branch of session ${sessionNode.session.id}.`,
    );
  if (message.info.role !== parsed.role)
    return notFound(
      `Message ${parsed.ordinal} in session ${sessionNode.session.id} is not a ${parsed.role} message.`,
    );
  const file: HistoryFileRef = {
    sessionId: sessionNode.session.id,
    branch,
    file: "message",
    ordinal: parsed.ordinal,
  };
  return okNode({
    kind: "file",
    path: `${dirPath}/${name}`,
    file,
    sessionNode,
    messageRole: parsed.role,
  });
}

function findSelfSessionSegments(
  tree: readonly HistorySessionNode[],
  selfSessionId: string | undefined,
): string[] | undefined {
  if (!selfSessionId) return undefined;
  const visited = new Set<string>();
  const visit = (node: HistorySessionNode, segments: string[]): string[] | undefined => {
    if (visited.has(node.session.id)) return undefined;
    visited.add(node.session.id);
    if (node.session.id === selfSessionId) return segments;
    for (const [list, relation] of [
      [node.children, "children"],
      [node.forks, "forks"],
    ] as const) {
      for (const child of list) {
        const found = visit(child, [...segments, relation, child.session.id]);
        if (found) return found;
      }
    }
    return undefined;
  };
  for (const root of tree) {
    const found = visit(root, ["sessions", root.session.id]);
    if (found) return found;
  }
  return undefined;
}

function isValidSessionId(segment: string): boolean {
  return /^sess_[A-Za-z0-9._-]+$/.test(segment);
}

function splitVirtualSegments(
  input: string,
): { ok: true; segments: string[] } | { ok: false; error: string } {
  if (input === "/") return { ok: true, segments: [] };
  if (!input.startsWith("/"))
    return { ok: false, error: `History path must be absolute: ${input}` };
  const segments = input.slice(1).split("/");
  for (const segment of segments) {
    if (segment.length === 0)
      return { ok: false, error: `Invalid empty path segment in: ${input}` };
    if (segment === "." || segment === "..")
      return { ok: false, error: `Invalid path segment "${segment}" in: ${input}` };
  }
  return { ok: true, segments };
}

function okNode(node: HistoryVirtualNode): HistoryResolveResult {
  return { ok: true, node, path: node.path };
}
function failed(error: string): HistoryResolveResult {
  return { ok: false, status: "failed", error };
}
function notFound(error: string): HistoryResolveResult {
  return { ok: false, status: "not_found", error };
}
