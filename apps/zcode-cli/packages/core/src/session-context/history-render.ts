import type {
  MessageWithParts,
  SessionId,
  SessionInfo,
  SessionTextSearchInput,
  SessionTextSearchResult,
} from "@zcode/contracts";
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
  /**
   * 可选：把关键词匹配下推给存储层，只返回命中的正文。缺省时 grep 退回逐会话加载正文，
   * 整个会话库很大时会受加载预算限制。
   */
  searchSessionText?(input: SessionTextSearchInput): Promise<SessionTextSearchResult>;
}

export type HistoryRenderResult =
  | { ok: true; content: string }
  | { ok: false; status: "not_found" | "failed"; error: string };

/** 跨会话检索时一次动作内最多加载的消息条数；单个会话内的检索不受此限制。 */
export const HISTORY_MAX_MESSAGES_ACROSS_SESSIONS = 20_000;

export class HistoryScopeTooLargeError extends Error {
  readonly limit: number;
  constructor(limit: number, hint?: string) {
    super(
      `Search scope is too large: more than ${limit.toLocaleString("en-US")} messages had to be loaded across sessions. Narrow the path to a single session (for example /self, /sessions/<id>/messages) or add a glob.${hint ? ` ${hint}` : ""}`,
    );
    this.name = "HistoryScopeTooLargeError";
    this.limit = limit;
  }
}

/**
 * 一次动作的加载预算：跨会话检索（从 / 或 /sessions 发起）必须逐会话加载全部正文才能列出
 * 文件，整个会话库可以把代理进程撑到内存溢出。路径落到单个会话之后解除上限，避免超长
 * 会话自身被误伤；每次加载与每批文件之间检查中止信号，让停止按钮能生效。
 */
export class HistoryLoadBudget {
  singleSession = false;
  private loaded = 0;
  constructor(
    private readonly maxMessages: number,
    private readonly abortSignal?: AbortSignal,
  ) {}

  checkAbort(): void {
    this.abortSignal?.throwIfAborted();
  }

  /** 每处理一批文件让出一次事件循环：检索主体是同步循环，不让出就收不到中止与 I/O。 */
  async tick(): Promise<void> {
    this.checkAbort();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  record(messageCount: number): void {
    this.checkAbort();
    this.loaded += messageCount;
    if (!this.singleSession && this.loaded > this.maxMessages) {
      throw new HistoryScopeTooLargeError(this.maxMessages);
    }
  }
}

/** 单次动作内按 sessionId 复用消息读取结果。 */
export function createCachedMessagesLoader(
  loader: HistoryDataLoader,
  budget?: HistoryLoadBudget,
): HistoryMessagesLoader {
  const cache = new Map<SessionId, Promise<readonly MessageWithParts[]>>();
  return (sessionId) => {
    let pending = cache.get(sessionId);
    if (pending === undefined) {
      pending = Promise.resolve()
        .then(() => {
          budget?.checkAbort();
          return loader.loadMessages(sessionId);
        })
        .then((messages) => {
          budget?.record(messages.length);
          return messages;
        });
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
