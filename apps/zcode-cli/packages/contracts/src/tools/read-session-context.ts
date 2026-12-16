import { z } from "zod";
import { toToolJsonSchema } from "./json-schema.js";

export const READ_SESSION_CONTEXT_TOOL_NAME = "ReadSessionContext";
export const READ_SESSION_CONTEXT_DEFAULT_MAX_TOKENS = 6000;
export const READ_SESSION_CONTEXT_MAX_TOKENS = 12000;

const SESSION_ID_PATTERN = /^sess_[A-Za-z0-9._-]+$/;

export const ReadSessionContextStrategySchema = z.enum(["relevant", "handoff"]);

export const ReadSessionContextInputSchema = z
  .object({
    sessionId: z
      .string()
      .regex(SESSION_ID_PATTERN, "Session id must use the sess_* format.")
      .describe("Target ZCode session id to read from persisted session history."),
    strategy: ReadSessionContextStrategySchema.optional()
      .default("relevant")
      .describe(
        "Use relevant (default) to search the target session's messages, or handoff to read raw messages from the tail (or before/after an anchor).",
      ),
    query: z
      .string()
      .min(1)
      .max(4000)
      .optional()
      .describe(
        "Search keywords for strategy=relevant. Space-separated keywords; a message matches only when every keyword appears in its text (case-insensitive by default). Required for relevant; ignored for handoff.",
      ),
    regex: z
      .boolean()
      .optional()
      .describe(
        "For strategy=relevant: treat query as a JavaScript regular expression instead of keywords.",
      ),
    caseSensitive: z
      .boolean()
      .optional()
      .describe("For strategy=relevant: match query keywords or regex case-sensitively."),
    context: z
      .number()
      .int()
      .min(0)
      .max(10)
      .optional()
      .describe(
        "For strategy=relevant: include up to this many neighboring messages before and after each match (like grep -C). Default 0.",
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe(
        "Maximum matched messages to return for relevant (default 10), or maximum messages to return for handoff (default 20).",
      ),
    beforeMessageId: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe(
        "Only consider messages before this message id. For handoff, return the messages immediately before it.",
      ),
    afterMessageId: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe(
        "Only consider messages after this message id. For handoff, return the messages immediately after it.",
      ),
    cursor: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe(
        "Opaque continuation token from a previous nextCursor result; pass it back to continue reading matches.",
      ),
    maxTokens: z
      .number()
      .int()
      .positive()
      .max(READ_SESSION_CONTEXT_MAX_TOKENS)
      .optional()
      .describe(
        "Approximate maximum tokens to return to the model; maps to a character budget clamped to 4000-48000 (default 24000).",
      ),
  })
  .strict();

export type ReadSessionContextInput = z.infer<typeof ReadSessionContextInputSchema>;

export const ReadSessionContextInputJsonSchema = toToolJsonSchema(ReadSessionContextInputSchema);

export const ReadSessionContextReferenceSchema = z
  .object({
    messageId: z.string(),
    partId: z.string().optional(),
    index: z.number().int().nonnegative().optional(),
    role: z.enum(["user", "assistant"]).optional(),
    reason: z.string().optional(),
  })
  .strict();

export type ReadSessionContextReference = z.infer<typeof ReadSessionContextReferenceSchema>;

export const ReadSessionContextOutputSchema = z
  .object({
    status: z.enum(["success", "not_found", "failed"]),
    sessionId: z.string(),
    title: z.string().optional(),
    directory: z.string().optional(),
    path: z.string().optional(),
    strategy: ReadSessionContextStrategySchema,
    query: z.string().optional(),
    source: z.enum(["local", "none"]),
    content: z.string(),
    messageCount: z.number().int().nonnegative(),
    selectedMessageCount: z.number().int().nonnegative().optional(),
    matchCount: z.number().int().nonnegative().optional(),
    truncated: z.boolean(),
    error: z.string().optional(),
    references: z.array(ReadSessionContextReferenceSchema).optional(),
    nextCursor: z.string().optional(),
  })
  .strict();

export type ReadSessionContextOutput = z.infer<typeof ReadSessionContextOutputSchema>;

export const ReadSessionContextOutputJsonSchema = toToolJsonSchema(ReadSessionContextOutputSchema);
