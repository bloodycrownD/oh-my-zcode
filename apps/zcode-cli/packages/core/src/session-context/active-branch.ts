import {
  selectActiveConversationBranch,
  type ActiveConversationBranchRewind,
  type MessageId,
  type MessageWithParts,
  type SessionInfo,
} from "@zcode/contracts";

type SessionRevertSource = Pick<SessionInfo, "revert">;

/**
 * 把 `session.revert` 的持久化字段映射成唯一裁断函数
 * (`selectActiveConversationBranch`) 的选项；无 revert 时为空选项。
 */
export function revertOptionsFromSession(
  session: SessionRevertSource | null | undefined,
): ActiveConversationBranchRewind {
  const revert = session?.revert;
  if (!revert) return {};
  return {
    branchCutAfterMessageId: revert.branchCutAfterMessageID,
    rewindCreatedMessageId: revert.createdMessageID,
    rewindKeptMessageIds: revert.keptMessageIDs,
    rewindTargetMessageId: revert.targetMessageID,
  };
}

/** 按会话当前活跃分支过滤消息，保持裁断后的顺序。 */
export function activeSessionMessagesForSession<T>(
  messages: readonly T[],
  session: SessionRevertSource | null | undefined,
  getMessageId?: (message: T) => MessageId,
): T[] {
  return selectActiveConversationBranch(messages, {
    ...revertOptionsFromSession(session),
    ...(getMessageId ? { getMessageId } : {}),
  });
}

/** 全量消息减去活跃分支消息，保持原始存储顺序。 */
export function discardedSessionMessagesForSession<T>(
  messages: readonly T[],
  session: SessionRevertSource | null | undefined,
  getMessageId?: (message: T) => MessageId,
): T[] {
  const active = new Set(activeSessionMessagesForSession(messages, session, getMessageId));
  return messages.filter((message) => !active.has(message));
}

/** 历史文件不作为独立消息展示的隐藏消息：model-only 的 user 消息。 */
export function isHiddenHistoryMessage(message: MessageWithParts): boolean {
  return message.info.role === "user" && message.info.visibility === "model-only";
}
