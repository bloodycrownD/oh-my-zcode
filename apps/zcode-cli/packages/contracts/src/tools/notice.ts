// ============================================================
// Notice Tool - session-scoped agent notepad
// ============================================================

import { z } from "zod";
import type { ToolCallId, TraceId } from "../interfaces/shared.js";
import { toToolJsonSchema } from "./json-schema.js";

export const NOTICE_TOOL_NAME = "Notice";

/** 便签每轮都跟在用户输入之后发送，必须有上限，防止被写成第二份长文档。 */
export const NOTICE_MAX_CHARS = 4_000;

export const NoticeAction = {
  Read: "read",
  Write: "write",
} as const;

export type NoticeAction = (typeof NoticeAction)[keyof typeof NoticeAction];

export const NoticeInputSchema = z
  .object({
    action: z.enum(["read", "write"]).describe('"read" returns the notice; "write" replaces it'),
    content: z
      .string()
      .max(NOTICE_MAX_CHARS)
      .describe(
        `The full notice text. Required for "write" (replaces the previous notice; an empty string clears it); ignored for "read".`,
      )
      .optional(),
  })
  .strict();
export type NoticeInput = z.infer<typeof NoticeInputSchema>;
export const NoticeInputJsonSchema = toToolJsonSchema(NoticeInputSchema);

export interface NoticeOutput {
  action: NoticeAction;
  /** read：当前便签（没有则为空串）；write：刚写入的内容。 */
  content: string;
  charCount: number;
  /** 给模型看的一句话。 */
  summary: string;
}

export const NoticeOutputSchema = z
  .object({
    action: z.enum(["read", "write"]),
    content: z.string(),
    charCount: z.number().int().nonnegative(),
    summary: z.string(),
  })
  .strict();
export type ParsedNoticeOutput = z.infer<typeof NoticeOutputSchema>;
export const NoticeOutputJsonSchema = toToolJsonSchema(NoticeOutputSchema);

export interface NoticeToolCall {
  id: ToolCallId;
  name: "Notice";
  input: NoticeInput;
  traceId: TraceId;
  startedAt: Date;
}

export function isNoticeToolName(value: string | undefined): value is "Notice" {
  return value === NOTICE_TOOL_NAME;
}

/** 从工具结果正文里取便签内容；不是 Notice 的结果或解析失败时返回 undefined。 */
export function noticeContentFromToolResultContent(content: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return undefined;
  }
  const result = NoticeOutputSchema.safeParse(parsed);
  return result.success ? result.data.content : undefined;
}
