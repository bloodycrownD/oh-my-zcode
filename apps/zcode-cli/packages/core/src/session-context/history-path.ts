import type { MessageWithParts, SessionId, SessionInfo } from "@zcode/contracts";
import {
  activeSessionMessagesForSession,
  discardedSessionMessagesForSession,
  isHiddenHistoryMessage,
} from "./active-branch.js";
import type { HistoryBranchKind, HistoryFileRef } from "./history-types.js";

export interface HistorySessionNode {
  session: SessionInfo;
  children: HistorySessionNode[];
  forks: HistorySessionNode[];
  missingParent: boolean;
}
export type HistoryMessageRole = "user" | "assistant";
export interface HistoryVirtualFileNode {
  kind: "file";
  path: string;
  file: HistoryFileRef;
  sessionNode: HistorySessionNode;
  /** 仅消息文件有：文件名中的 role；read 时需与对应序号消息的实际 role 比对。 */
  messageRole?: HistoryMessageRole;
}
export type HistoryVirtualDirNode =
  | { kind: "root"; path: string; roots: readonly HistorySessionNode[] }
  | { kind: "sessions"; path: string; roots: readonly HistorySessionNode[] }
  | { kind: "session"; path: string; sessionNode: HistorySessionNode }
  | { kind: "messages"; path: string; sessionNode: HistorySessionNode }
  | { kind: "branches"; path: string; sessionNode: HistorySessionNode }
  | { kind: "branch"; path: string; sessionNode: HistorySessionNode; branch: HistoryBranchKind }
  | {
      kind: "branchMessages";
      path: string;
      sessionNode: HistorySessionNode;
      branch: HistoryBranchKind;
    }
  | { kind: "children"; path: string; sessionNode: HistorySessionNode }
  | { kind: "forks"; path: string; sessionNode: HistorySessionNode };
export type HistoryVirtualNode = HistoryVirtualDirNode | HistoryVirtualFileNode;
export interface HistoryDirEntry {
  name: string;
  kind: "directory" | "file";
  path: string;
  file?: HistoryFileRef;
  summary?: string;
}
export type HistoryMessagesLoader = (
  sessionId: SessionId,
) => readonly MessageWithParts[] | Promise<readonly MessageWithParts[]>;
export interface HistoryPathDeps {
  tree: readonly HistorySessionNode[];
  selfSessionId?: string;
}
export interface HistoryDirDeps {
  loadMessages: HistoryMessagesLoader;
}
export type HistoryResolveResult =
  | { ok: true; node: HistoryVirtualNode; path: string }
  | { ok: false; status: "not_found" | "failed"; error: string };

export function isHistoryFileNode(node: HistoryVirtualNode): node is HistoryVirtualFileNode {
  return node.kind === "file";
}

/** 规范虚拟路径字典序：按 Unicode code point 比较，保证跨平台确定性。 */
export function compareHistoryPaths(left: string, right: string): number {
  const leftChars = Array.from(left);
  const rightChars = Array.from(right);
  const length = Math.min(leftChars.length, rightChars.length);
  for (let index = 0; index < length; index += 1) {
    const diff = leftChars[index]!.codePointAt(0)! - rightChars[index]!.codePointAt(0)!;
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return leftChars.length === rightChars.length ? 0 : leftChars.length < rightChars.length ? -1 : 1;
}

export function buildSessionTree(sessions: readonly SessionInfo[]): HistorySessionNode[] {
  const byId = new Map<string, HistorySessionNode>();
  for (const session of sessions) {
    if (!byId.has(session.id))
      byId.set(session.id, { session, children: [], forks: [], missingParent: false });
  }
  const parentById = new Map<string, string>();
  for (const [id, node] of byId) {
    const parentId = node.session.parentID;
    if (!parentId) continue;
    if (byId.has(parentId)) parentById.set(id, parentId);
    else node.missingParent = true;
  }
  // 环路检测：每条父链首次遇到已入链节点时，摘掉环内字典序最小者与父节点的连接作为根。
  const settled = new Set<string>();
  for (const startId of byId.keys()) {
    if (settled.has(startId)) continue;
    const chain: string[] = [];
    const positions = new Map<string, number>();
    let current: string | undefined = startId;
    while (current !== undefined && !settled.has(current) && !positions.has(current)) {
      positions.set(current, chain.length);
      chain.push(current);
      current = parentById.get(current);
    }
    if (current !== undefined && positions.has(current)) {
      const cycle = chain.slice(positions.get(current)!);
      const breakId = cycle.reduce((min, id) => (compareHistoryPaths(id, min) < 0 ? id : min));
      parentById.delete(breakId);
    }
    for (const member of chain) settled.add(member);
  }
  const roots: HistorySessionNode[] = [];
  for (const [id, node] of byId) {
    const parentId = parentById.get(id);
    if (!parentId) roots.push(node);
    else
      (node.session.taskType === "fork"
        ? byId.get(parentId)!.forks
        : byId.get(parentId)!.children
      ).push(node);
  }
  roots.sort(compareSessionNodes);
  for (const node of byId.values()) {
    node.children.sort(compareSessionNodes);
    node.forks.sort(compareSessionNodes);
  }
  return roots;
}

export function resolveVirtualPath(input: string, deps: HistoryPathDeps): HistoryResolveResult {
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
  return resolveCanonicalSegments(segments, deps.tree);
}

export async function listVirtualDir(
  node: HistoryVirtualDirNode,
  deps: HistoryDirDeps,
): Promise<HistoryDirEntry[]> {
  return (await enumerateDir(node, deps.loadMessages)).entries;
}

export async function walkVirtualFiles(
  node: HistoryVirtualDirNode,
  deps: HistoryDirDeps,
): Promise<HistoryDirEntry[]> {
  const cache = new Map<SessionId, Promise<readonly MessageWithParts[]>>();
  const loadMessages: HistoryMessagesLoader = (sessionId) => {
    const pending = cache.get(sessionId) ?? Promise.resolve(deps.loadMessages(sessionId));
    cache.set(sessionId, pending);
    return pending;
  };
  const files: HistoryDirEntry[] = [];
  const visit = async (current: HistoryVirtualDirNode): Promise<void> => {
    const contents = await enumerateDir(current, loadMessages);
    files.push(...contents.entries.filter((entry) => entry.kind === "file"));
    for (const child of contents.children) await visit(child);
  };
  await visit(node);
  return files.sort((left, right) => compareHistoryPaths(left.path, right.path));
}

function resolveCanonicalSegments(
  segments: readonly string[],
  tree: readonly HistorySessionNode[],
): HistoryResolveResult {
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
      return resolveMessageFile(segments, index + 1, messagesPath, sessionNode, "active");
    }
    if (segment === "branches")
      return resolveBranchPath(segments, index + 1, `${basePath}/branches`, sessionNode);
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

function resolveBranchPath(
  segments: readonly string[],
  index: number,
  branchesPath: string,
  sessionNode: HistorySessionNode,
): HistoryResolveResult {
  const segment = segments[index];
  if (segment === undefined) return okNode({ kind: "branches", path: branchesPath, sessionNode });
  const branchPath = `${branchesPath}/${segment}`;
  let branch: HistoryBranchKind;
  if (segment === "discarded") {
    if (!sessionNode.session.revert)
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
    return resolveMessageFile(segments, branchIndex + 1, messagesPath, sessionNode, branch);
  }
  return failed(`Unknown path segment under branch: ${branchSegment}`);
}

function resolveMessageFile(
  segments: readonly string[],
  index: number,
  dirPath: string,
  sessionNode: HistorySessionNode,
  branch: HistoryBranchKind,
): HistoryResolveResult {
  const name = segments[index]!;
  const parsed = parseMessageFileName(name);
  if (!parsed) return failed(`Invalid message file name: ${name}`);
  if (index + 1 < segments.length) return failed(`Path continues past file: ${dirPath}/${name}`);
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

interface DirContents {
  entries: HistoryDirEntry[];
  children: HistoryVirtualDirNode[];
}

async function enumerateDir(
  node: HistoryVirtualDirNode,
  loadMessages: HistoryMessagesLoader,
): Promise<DirContents> {
  switch (node.kind) {
    case "root":
      return contents(
        [dirEntry("/sessions", "sessions")],
        [{ kind: "sessions", path: "/sessions", roots: node.roots }],
      );
    case "sessions":
      return sessionChildren(node.roots, node.path);
    case "session":
      return contents(sessionDirEntries(node.sessionNode, node.path), [
        { kind: "messages", path: `${node.path}/messages`, sessionNode: node.sessionNode },
        { kind: "branches", path: `${node.path}/branches`, sessionNode: node.sessionNode },
        { kind: "children", path: `${node.path}/children`, sessionNode: node.sessionNode },
        { kind: "forks", path: `${node.path}/forks`, sessionNode: node.sessionNode },
      ]);
    case "messages": {
      const messages = await loadMessages(node.sessionNode.session.id);
      return contents(
        messageEntries(
          node.path,
          node.sessionNode,
          "active",
          activeVisible(node.sessionNode, messages),
        ),
      );
    }
    case "branches": {
      const sessionNode = node.sessionNode;
      const activeName = activeBranchDirName(sessionNode.session);
      const entries = [dirEntry(`${node.path}/${activeName}`, activeName, "active")];
      const children: HistoryVirtualDirNode[] = [
        { kind: "branch", path: `${node.path}/${activeName}`, sessionNode, branch: "active" },
      ];
      if ((await discardedCount(sessionNode, loadMessages)) > 0) {
        entries.push(dirEntry(`${node.path}/discarded`, "discarded", "discarded"));
        children.push({
          kind: "branch",
          path: `${node.path}/discarded`,
          sessionNode,
          branch: "discarded",
        });
      }
      return contents(entries, children);
    }
    case "branch": {
      if (
        node.branch === "discarded" &&
        (await discardedCount(node.sessionNode, loadMessages)) === 0
      )
        return contents([]);
      return contents(branchDirEntries(node.sessionNode, node.path, node.branch), [
        {
          kind: "branchMessages",
          path: `${node.path}/messages`,
          sessionNode: node.sessionNode,
          branch: node.branch,
        },
      ]);
    }
    case "branchMessages": {
      const messages = await loadMessages(node.sessionNode.session.id);
      const visible =
        node.branch === "discarded"
          ? discardedVisible(node.sessionNode, messages)
          : activeVisible(node.sessionNode, messages);
      return contents(messageEntries(node.path, node.sessionNode, node.branch, visible));
    }
    case "children":
      return sessionChildren(node.sessionNode.children, node.path);
    case "forks":
      return sessionChildren(node.sessionNode.forks, node.path);
  }
}

function contents(entries: HistoryDirEntry[], children: HistoryVirtualDirNode[] = []): DirContents {
  return { entries, children };
}

function sessionChildren(nodes: readonly HistorySessionNode[], basePath: string): DirContents {
  const sorted = [...nodes].sort(compareSessionNodes);
  const children = sorted.map(
    (child): HistoryVirtualDirNode => ({
      kind: "session",
      path: `${basePath}/${child.session.id}`,
      sessionNode: child,
    }),
  );
  const entries = sorted.map((child) =>
    dirEntry(`${basePath}/${child.session.id}`, child.session.id, sessionEntrySummary(child)),
  );
  return contents(entries, children);
}

function sessionDirEntries(node: HistorySessionNode, basePath: string): HistoryDirEntry[] {
  const sessionId = node.session.id;
  return [
    fileEntry(`${basePath}/meta.md`, "meta.md", {
      sessionId,
      branch: "active",
      file: "sessionMeta",
    }),
    dirEntry(`${basePath}/messages`, "messages"),
    dirEntry(`${basePath}/branches`, "branches"),
    dirEntry(`${basePath}/children`, "children"),
    dirEntry(`${basePath}/forks`, "forks"),
  ];
}

function branchDirEntries(
  node: HistorySessionNode,
  basePath: string,
  branch: HistoryBranchKind,
): HistoryDirEntry[] {
  return [
    fileEntry(`${basePath}/meta.md`, "meta.md", {
      sessionId: node.session.id,
      branch,
      file: "branchMeta",
    }),
    dirEntry(`${basePath}/messages`, "messages"),
  ];
}

function messageEntries(
  dirPath: string,
  sessionNode: HistorySessionNode,
  branch: HistoryBranchKind,
  messages: readonly VisibleMessage[],
): HistoryDirEntry[] {
  return messages.map(({ message, ordinal }) => {
    const name = messageFileName(ordinal, message.info.role);
    const file: HistoryFileRef = {
      sessionId: sessionNode.session.id,
      branch,
      file: "message",
      ordinal,
    };
    return fileEntry(`${dirPath}/${name}`, name, file, `${message.info.role} ${message.info.id}`);
  });
}

interface VisibleMessage {
  message: MessageWithParts;
  ordinal: number;
}

function visibleMessages(messages: readonly MessageWithParts[]): VisibleMessage[] {
  return messages
    .filter((message) => !isHiddenHistoryMessage(message))
    .map((message, index) => ({ message, ordinal: index + 1 }));
}

function activeVisible(
  sessionNode: HistorySessionNode,
  messages: readonly MessageWithParts[],
): VisibleMessage[] {
  return visibleMessages(activeSessionMessagesForSession(messages, sessionNode.session));
}

function discardedVisible(
  sessionNode: HistorySessionNode,
  messages: readonly MessageWithParts[],
): VisibleMessage[] {
  return visibleMessages(discardedSessionMessagesForSession(messages, sessionNode.session));
}

async function discardedCount(
  sessionNode: HistorySessionNode,
  loadMessages: HistoryMessagesLoader,
): Promise<number> {
  if (!sessionNode.session.revert) return 0;
  const messages = await loadMessages(sessionNode.session.id);
  return discardedSessionMessagesForSession(messages, sessionNode.session).length;
}

function messageFileName(ordinal: number, role: HistoryMessageRole): string {
  return `${String(ordinal).padStart(4, "0")}.${role}.md`;
}

function parseMessageFileName(name: string): { ordinal: number; role: HistoryMessageRole } | null {
  const match = /^(\d{4,})\.(user|assistant)\.md$/.exec(name);
  if (!match) return null;
  const ordinal = Number(match[1]);
  const role = match[2] as HistoryMessageRole;
  return Number.isSafeInteger(ordinal) && ordinal >= 1 && name === messageFileName(ordinal, role)
    ? { ordinal, role }
    : null;
}

function activeBranchDirName(session: SessionInfo): string {
  return `gen-${String(session.revert?.branchGeneration ?? 0).padStart(4, "0")}`;
}

function isCanonicalGenerationDir(segment: string): boolean {
  const digits = /^gen-(\d{4,})$/.exec(segment)?.[1];
  return digits !== undefined && digits === String(Number(digits)).padStart(4, "0");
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

function compareSessionNodes(left: HistorySessionNode, right: HistorySessionNode): number {
  const updatedDiff = (right.session.time?.updated ?? 0) - (left.session.time?.updated ?? 0);
  return updatedDiff !== 0 ? updatedDiff : compareHistoryPaths(left.session.id, right.session.id);
}

function sessionEntrySummary(node: HistorySessionNode): string {
  const title = (node.session.title ?? "").replace(/\r\n?|\n/g, " ").trim() || "(untitled)";
  const timestamp = node.session.time?.updated;
  const date = timestamp === undefined ? undefined : new Date(timestamp);
  const updated = date && !Number.isNaN(date.getTime()) ? date.toISOString() : "none";
  return `${title} · updated ${updated}${node.missingParent ? " · missing parent" : ""}`;
}

function fileEntry(
  path: string,
  name: string,
  file: HistoryFileRef,
  summary?: string,
): HistoryDirEntry {
  return summary === undefined
    ? { name, kind: "file", path, file }
    : { name, kind: "file", path, file, summary };
}

function dirEntry(path: string, name: string, summary?: string): HistoryDirEntry {
  return summary === undefined
    ? { name, kind: "directory", path }
    : { name, kind: "directory", path, summary };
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
