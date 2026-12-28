import type { MessageWithParts, SessionId, SessionInfo } from "@zcode/contracts";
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
export interface HistoryDirDeps {
  loadMessages: HistoryMessagesLoader;
  /** 每进入一个子目录前调用：检索层用来让出事件循环并检查中止。 */
  onVisit?: () => Promise<void>;
  /**
   * 枚举出子目录后决定是否进入；返回 false 的子树连同它的消息加载一起跳过。
   * 下推检索用它只走进有命中的会话，命中会话的父/兄弟/子会话不再跟着进内存。
   */
  shouldVisit?: (node: HistoryVirtualDirNode) => boolean;
}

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

export function compareSessionNodes(left: HistorySessionNode, right: HistorySessionNode): number {
  const updatedDiff = (right.session.time?.updated ?? 0) - (left.session.time?.updated ?? 0);
  return updatedDiff !== 0 ? updatedDiff : compareHistoryPaths(left.session.id, right.session.id);
}

export function sessionEntrySummary(node: HistorySessionNode): string {
  const title = (node.session.title ?? "").replace(/\r\n?|\n/g, " ").trim() || "(untitled)";
  const timestamp = node.session.time?.updated;
  const date = timestamp === undefined ? undefined : new Date(timestamp);
  const updated = date && !Number.isNaN(date.getTime()) ? date.toISOString() : "none";
  return `${title} · updated ${updated}${node.missingParent ? " · missing parent" : ""}`;
}

export function messageFileName(ordinal: number, role: HistoryMessageRole): string {
  return `${String(ordinal).padStart(4, "0")}.${role}.md`;
}

export function parseMessageFileName(
  name: string,
): { ordinal: number; role: HistoryMessageRole } | null {
  const match = /^(\d{4,})\.(user|assistant)\.md$/.exec(name);
  if (!match) return null;
  const ordinal = Number(match[1]);
  const role = match[2] as HistoryMessageRole;
  return Number.isSafeInteger(ordinal) && ordinal >= 1 && name === messageFileName(ordinal, role)
    ? { ordinal, role }
    : null;
}

export function activeBranchDirName(session: SessionInfo): string {
  return `gen-${String(session.revert?.branchGeneration ?? 0).padStart(4, "0")}`;
}

export function isCanonicalGenerationDir(segment: string): boolean {
  const digits = /^gen-(\d{4,})$/.exec(segment)?.[1];
  return digits !== undefined && digits === String(Number(digits)).padStart(4, "0");
}
