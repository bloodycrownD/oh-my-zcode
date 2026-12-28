// ============================================================
// Notice Tool Handler
// ============================================================

import {
  CoreErrorType,
  NOTICE_MAX_CHARS,
  NoticeInputJsonSchema,
  NoticeInputSchema,
  NoticeOutputJsonSchema,
  NoticeOutputSchema,
  SESSION_ENTRY_NOTICE,
  createCoreError,
  type NoticeInput,
  type NoticeOutput,
  type SessionId,
  type SessionStorePort,
} from "@zcode/contracts";
import { randomUUID } from "node:crypto";
import type { ToolEntry, ToolHandler } from "../types.js";

const MAX_NOTICE_MODEL_BYTES = 16_000;

const noticeHandler: ToolHandler = async (input, context) => {
  const parsed = NoticeInputSchema.parse(input) as NoticeInput;
  const store = context.sessionStore;

  if (!store?.sessionEntries || !store.saveSessionEntry) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "SessionStorePort does not support session entries for Notice",
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: "Notice",
        },
        recoverable: false,
      },
    );
  }

  if (parsed.action === "read") {
    const content = await readLatestNotice(store, context.sessionId);
    return {
      action: "read",
      content,
      charCount: content.length,
      summary:
        content.length > 0
          ? "This is the current notice for the session."
          : "The notice is empty.",
    } satisfies NoticeOutput;
  }

  if (parsed.content === undefined) {
    throw createCoreError(CoreErrorType.InvalidInput, 'Notice "write" requires content', {
      context: {
        toolCallId: context.toolCallId,
        toolName: "Notice",
      },
      recoverable: true,
    });
  }

  const now = Date.now();
  await store.saveSessionEntry({
    id: `${context.sessionId}:runtime-notice:${randomUUID()}`,
    sessionID: context.sessionId,
    type: SESSION_ENTRY_NOTICE,
    // 便签是会话内的配置类数据，改它不算一次任务活动，不刷新会话的「最近」时间。
    touchSession: false,
    time: { created: now, updated: now },
    data: { content: parsed.content },
  });

  return {
    action: "write",
    content: parsed.content,
    charCount: parsed.content.length,
    summary:
      parsed.content.length > 0
        ? `Notice saved (${parsed.content.length}/${NOTICE_MAX_CHARS} chars). It is sent to you after the user's message on every following turn.`
        : "Notice cleared.",
  } satisfies NoticeOutput;
};

export const noticeToolEntry: ToolEntry = {
  capability: "Read or replace the session-scoped notice that is sent with the user's message every turn",
  metadata: {
    name: "Notice",
    description: `Read or write a short notice for the current session.

- The notice is plain text shown to the user and sent to you after the user's message on every following turn.
- Use it for things you must keep honoring across turns in this session, such as a convention the user asked for.
- \`action: "write"\` replaces the whole notice (up to ${NOTICE_MAX_CHARS} characters); an empty string clears it. \`action: "read"\` returns it.
- Do not use it for task progress; use TodoWrite for that.`,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: 30000,
    maxOutputBytes: MAX_NOTICE_MODEL_BYTES,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: noticeHandler,
  inputSchema: NoticeInputJsonSchema,
  outputSchema: NoticeOutputJsonSchema,
  runtimeInputSchema: NoticeInputSchema,
  runtimeOutputSchema: NoticeOutputSchema,
  permission: {
    permission: "notice.write",
    reason: "Notice only updates the session-local notepad",
    riskLevel: "low",
    sideEffectScope: "session",
    needsApproval: false,
    patternSources: ["toolName", "input"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: MAX_NOTICE_MODEL_BYTES,
    maxModelBytes: MAX_NOTICE_MODEL_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: MAX_NOTICE_MODEL_BYTES,
      direction: "head",
    },
  },
  timeout: {
    defaultMs: 30000,
    maxMs: 30000,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "Notice was cancelled before the notice was updated",
  },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
};

/** 最后一条便签 entry 的正文；没有记录或数据形状不对都当作空便签。 */
export async function readLatestNotice(
  store: Pick<SessionStorePort, "sessionEntries">,
  sessionId: SessionId,
): Promise<string> {
  const entries = await store.sessionEntries?.({
    sessionID: sessionId,
    type: SESSION_ENTRY_NOTICE,
  });
  const latest = entries?.at(-1)?.data;
  if (!isNoticeData(latest)) {
    return "";
  }
  return latest.content;
}

function isNoticeData(value: unknown): value is { content: string } {
  return !!value && typeof value === "object" && typeof (value as { content?: unknown }).content === "string";
}
