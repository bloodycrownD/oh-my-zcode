import type { MessageId, SessionId, SessionStorePort } from "@zcode/contracts";
import { visibleActiveHistoryMessages } from "./history-directory.js";
import { buildSessionTree, messageFileName } from "./history-tree.js";
import { resolveVirtualPath } from "./history-path.js";

export interface ResolveHistoryMessagePathsInput {
  sessionStore: Pick<SessionStorePort, "listSessions" | "messages">;
  sessionId: SessionId;
  messageIds?: readonly MessageId[];
}

/**
 * 按 History 工具的活跃分支可见消息口径，把当前会话的持久化 messageId 映射成 canonical 虚拟路径。
 * 映射失败（会话不在树中、消息未落库/不可见、非 user/assistant）时静默省略，不让压缩因为恢复提示失败。
 */
export async function resolveHistoryMessagePaths(
  input: ResolveHistoryMessagePathsInput,
): Promise<Map<MessageId, string>> {
  const paths = new Map<MessageId, string>();
  try {
    const [sessions, messages] = await Promise.all([
      input.sessionStore.listSessions({ includeArchived: true }),
      input.sessionStore.messages({ sessionID: input.sessionId }),
    ]);
    const tree = buildSessionTree(sessions);
    // 复用 History 自己的路径解析，避免手写 canonical 路径或子会话树路径漂移。
    const resolved = await resolveVirtualPath("/self", { tree, selfSessionId: input.sessionId });
    if (!resolved.ok || resolved.node.kind !== "session") return paths;
    if (resolved.node.sessionNode.session.revert) return paths;
    const visible = visibleActiveHistoryMessages(resolved.node.sessionNode, messages);
    const wanted = input.messageIds ? new Set(input.messageIds) : undefined;
    for (const { message, ordinal } of visible) {
      if (wanted && !wanted.has(message.info.id)) continue;
      if (message.info.role !== "user" && message.info.role !== "assistant") continue;
      paths.set(
        message.info.id,
        `${resolved.path}/messages/${messageFileName(ordinal, message.info.role)}`,
      );
    }
  } catch {
    return paths;
  }
  return paths;
}
