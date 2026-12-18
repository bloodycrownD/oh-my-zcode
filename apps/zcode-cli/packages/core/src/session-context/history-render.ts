import type { MessageWithParts, SessionId, SessionInfo } from "@zcode/contracts";
import {
  activeSessionMessagesForSession,
  discardedSessionMessagesForSession,
  isHiddenHistoryMessage,
} from "./active-branch.js";
import { renderBranchMeta, renderMessageFile, renderSessionMeta } from "./history-content.js";
import type { HistoryFileRef } from "./history-types.js";
import type {
  HistoryMessageRole,
  HistoryMessagesLoader,
  HistorySessionNode,
  HistoryVirtualFileNode,
} from "./history-path.js";

export interface HistoryDataLoader {
  loadSessions(): Promise<readonly SessionInfo[]>;
  loadMessages(sessionId: SessionId): Promise<readonly MessageWithParts[]>;
}

export type HistoryRenderResult =
  | { ok: true; content: string }
  | { ok: false; status: "not_found" | "failed"; error: string };

/** 单次动作内按 sessionId 复用消息读取结果。 */
export function createCachedMessagesLoader(loader: HistoryDataLoader): HistoryMessagesLoader {
  const cache = new Map<SessionId, Promise<readonly MessageWithParts[]>>();
  return (sessionId) => {
    let pending = cache.get(sessionId);
    if (pending === undefined) {
      pending = Promise.resolve(loader.loadMessages(sessionId));
      cache.set(sessionId, pending);
    }
    return pending;
  };
}

export async function renderHistoryVirtualFile(
  node: HistoryVirtualFileNode,
  loadMessages: HistoryMessagesLoader,
): Promise<HistoryRenderResult> {
  return renderHistoryFile(node.file, node.sessionNode, loadMessages, node.messageRole);
}

export async function renderHistoryFile(
  file: HistoryFileRef,
  sessionNode: HistorySessionNode,
  loadMessages: HistoryMessagesLoader,
  expectedRole?: HistoryMessageRole,
): Promise<HistoryRenderResult> {
  const session = sessionNode.session;
  if (file.file === "sessionMeta") {
    const branches = await loadBranchMessages(sessionNode, loadMessages);
    return {
      ok: true,
      content: renderSessionMeta({
        session,
        activeMessageCount: branches.activeVisible.length,
        hiddenMessageCount: branches.activeRaw.length - branches.activeVisible.length,
        missingParent: sessionNode.missingParent,
      }),
    };
  }
  if (file.file === "branchMeta") {
    const branches = await loadBranchMessages(sessionNode, loadMessages);
    const messageCount =
      file.branch === "discarded"
        ? branches.discardedVisible.length
        : branches.activeVisible.length;
    return {
      ok: true,
      content: renderBranchMeta({ session, branch: file.branch, messageCount }),
    };
  }
  const ordinal = file.ordinal;
  if (ordinal === undefined || !Number.isSafeInteger(ordinal) || ordinal < 1) {
    return {
      ok: false,
      status: "not_found",
      error: `Message file was not found in session ${session.id}.`,
    };
  }
  const branches = await loadBranchMessages(sessionNode, loadMessages);
  const visible = file.branch === "discarded" ? branches.discardedVisible : branches.activeVisible;
  const message = visible[ordinal - 1];
  if (!message) {
    return {
      ok: false,
      status: "not_found",
      error: `Message ${ordinal} was not found in the ${file.branch} branch of session ${session.id}.`,
    };
  }
  if (expectedRole !== undefined && message.info.role !== expectedRole) {
    return {
      ok: false,
      status: "not_found",
      error: `Message ${ordinal} in session ${session.id} is not a ${expectedRole} message.`,
    };
  }
  return { ok: true, content: renderMessageFile(message, ordinal) };
}

export function splitHistoryLines(content: string): string[] {
  const normalized = content.replace(/\r\n?/g, "\n");
  if (normalized.length === 0) return [];
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

interface BranchMessages {
  activeRaw: readonly MessageWithParts[];
  activeVisible: MessageWithParts[];
  discardedVisible: MessageWithParts[];
}

async function loadBranchMessages(
  sessionNode: HistorySessionNode,
  loadMessages: HistoryMessagesLoader,
): Promise<BranchMessages> {
  const messages = await loadMessages(sessionNode.session.id);
  const activeRaw = activeSessionMessagesForSession(messages, sessionNode.session);
  const discardedRaw = discardedSessionMessagesForSession(messages, sessionNode.session);
  return {
    activeRaw,
    activeVisible: activeRaw.filter((message) => !isHiddenHistoryMessage(message)),
    discardedVisible: discardedRaw.filter((message) => !isHiddenHistoryMessage(message)),
  };
}
