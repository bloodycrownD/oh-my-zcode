import type { MessageWithParts } from "@zcode/contracts";
import {
  activeSessionMessagesForSession,
  discardedSessionMessagesForSession,
  isHiddenHistoryMessage,
} from "./active-branch.js";
import type { HistoryBranchKind, HistoryFileRef } from "./history-types.js";
import {
  activeBranchDirName,
  compareHistoryPaths,
  compareSessionNodes,
  messageFileName,
  sessionEntrySummary,
  type HistoryDirDeps,
  type HistoryDirEntry,
  type HistoryMessagesLoader,
  type HistorySessionNode,
  type HistoryVirtualDirNode,
} from "./history-tree.js";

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
  const cache = new Map<string, Promise<readonly MessageWithParts[]>>();
  const loadMessages: HistoryMessagesLoader = (sessionId) => {
    const pending = cache.get(sessionId) ?? Promise.resolve(deps.loadMessages(sessionId));
    cache.set(sessionId, pending);
    return pending;
  };
  const files: HistoryDirEntry[] = [];
  // 活跃分支目录与顶层 messages/ 是同一批消息的两个路径；从 branches/ 之外发起的搜索只走
  // messages/，否则每条命中都会出现两遍。搜索范围本身落在 branches/ 里时照常遍历。
  const insideBranches = /(^|\/)branches(\/|$)/.test(node.path);
  const visit = async (current: HistoryVirtualDirNode): Promise<void> => {
    const contents = await enumerateDir(current, loadMessages);
    files.push(...contents.entries.filter((entry) => entry.kind === "file"));
    for (const child of contents.children) {
      if (!insideBranches && child.kind === "branch" && child.branch === "active") continue;
      if (deps.shouldVisit && !deps.shouldVisit(child)) continue;
      await deps.onVisit?.();
      await visit(child);
    }
  };
  await visit(node);
  return files.sort((left, right) => compareHistoryPaths(left.path, right.path));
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
      if ((await discardedMessageCount(sessionNode, loadMessages)) > 0) {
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
    case "branch":
      return contents(branchDirEntries(node.sessionNode, node.path, node.branch), [
        {
          kind: "branchMessages",
          path: `${node.path}/messages`,
          sessionNode: node.sessionNode,
          branch: node.branch,
        },
      ]);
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
      messageID: message.info.id,
    };
    return fileEntry(`${dirPath}/${name}`, name, file, `${message.info.role} ${message.info.id}`);
  });
}

interface VisibleMessage {
  message: MessageWithParts;
  ordinal: number;
}

/** 活跃分支的可见 History 消息（0-based ordinal 已转成 1-based）；供路径解析与目录列举共用口径。 */
export function visibleActiveHistoryMessages(
  sessionNode: HistorySessionNode,
  messages: readonly MessageWithParts[],
): readonly VisibleMessage[] {
  return activeVisible(sessionNode, messages);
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

/** 按可见消息序列查找指定序号的消息；用于路径解析校验消息文件的序号与角色。 */
export async function findVisibleBranchMessage(
  sessionNode: HistorySessionNode,
  branch: HistoryBranchKind,
  ordinal: number,
  loadMessages: HistoryMessagesLoader,
): Promise<MessageWithParts | undefined> {
  const messages = await loadMessages(sessionNode.session.id);
  const visible =
    branch === "discarded"
      ? discardedVisible(sessionNode, messages)
      : activeVisible(sessionNode, messages);
  return visible[ordinal - 1]?.message;
}

/** discarded 分支的残留消息条数（含 model-only 消息）；无 revert 时恒为 0。 */
export async function discardedMessageCount(
  sessionNode: HistorySessionNode,
  loadMessages: HistoryMessagesLoader,
): Promise<number> {
  if (!sessionNode.session.revert) return 0;
  const messages = await loadMessages(sessionNode.session.id);
  return discardedSessionMessagesForSession(messages, sessionNode.session).length;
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
