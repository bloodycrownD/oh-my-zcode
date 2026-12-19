import { z } from "zod";
import { TOOL_JSON_SCHEMA_VERSION, toToolJsonSchema } from "./json-schema.js";

export const HISTORY_TOOL_NAME = "History";
export const HISTORY_OUTPUT_MAX_BYTES = 102400;

export const HistoryActionSchema = z.enum(["read", "list", "glob", "grep"]);

export type HistoryAction = z.infer<typeof HistoryActionSchema>;

export const HistoryListParamSchema = z
  .object({
    path: z
      .string()
      .optional()
      .default("/")
      .describe("Absolute virtual directory path to list. Defaults to /."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .optional()
      .default(100)
      .describe("Maximum directory entries to return (default 100)."),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .default(0)
      .describe("Number of directory entries to skip before returning results (default 0)."),
  })
  .strict();

export type HistoryListParam = z.infer<typeof HistoryListParamSchema>;

export const HistoryReadParamSchema = z
  .object({
    path: z.string().describe("Absolute virtual file path to read (meta.md or message .md)."),
    offset: z
      .number()
      .int()
      .min(1)
      .optional()
      .default(1)
      .describe("1-based starting line number (default 1)."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(5000)
      .optional()
      .default(2000)
      .describe("Maximum lines to return (default 2000)."),
  })
  .strict();

export type HistoryReadParam = z.infer<typeof HistoryReadParamSchema>;

export const HistoryGlobParamSchema = z
  .object({
    pattern: z
      .string()
      .min(1)
      .max(1000)
      .describe(
        "Virtual path glob pattern: * matches one path segment, ** zero or more segments, ? matches one character.",
      ),
    path: z
      .string()
      .optional()
      .default("/")
      .describe("Absolute virtual directory to match from. Defaults to /."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .optional()
      .default(100)
      .describe("Maximum matched paths to return (default 100)."),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .default(0)
      .describe("Number of matched paths to skip before returning results (default 0)."),
  })
  .strict();

export type HistoryGlobParam = z.infer<typeof HistoryGlobParamSchema>;

export const HistoryGrepOutputModeSchema = z.enum(["files_with_matches", "content", "count"]);

export type HistoryGrepOutputMode = z.infer<typeof HistoryGrepOutputModeSchema>;

export const HistoryGrepParamSchema = z
  .object({
    pattern: z
      .string()
      .min(1)
      .max(4000)
      .describe(
        "Text to find in the conversation body (user and assistant message text; tool calls and tool results are not searched), matched line by line. Not a regular expression.",
      ),
    mode: z
      .enum(["literal", "like"])
      .optional()
      .default("literal")
      .describe(
        'How pattern is read: "literal" matches it verbatim (% and _ are ordinary characters); "like" treats % as any run of characters and _ as any single character (SQL LIKE, backslash escapes). Defaults to "literal".',
      ),
    // 不给默认值：缺省表示「没指定」，检索层据此只搜当前工作区。运行时会用这里的结果调用
    // 处理器，给了默认值就再也分不出"没指定"和"显式写 /"。
    path: z
      .string()
      .optional()
      .describe(
        "Absolute virtual directory to search from. Omit it to search only the current workspace; pass / or /sessions to search every session.",
      ),
    glob: z.string().optional().describe("Glob pattern restricting which file paths are searched."),
    output_mode: HistoryGrepOutputModeSchema.optional()
      .default("content")
      .describe(
        'Output mode: "files_with_matches" lists matching paths, "content" returns matching lines (with -A/-B/-C context and -n line numbers), "count" returns per-file match counts. Defaults to "content".',
      ),
    "-i": z
      .boolean()
      .optional()
      .default(false)
      .describe("Case-insensitive search (rg -i). Defaults to false."),
    "-n": z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "Show line numbers in content mode (rg -n). Ignored in other modes. Defaults to true.",
      ),
    "-A": z
      .number()
      .int()
      .min(0)
      .max(10)
      .optional()
      .default(0)
      .describe("Number of lines to show after each match in content mode (rg -A). Defaults to 0."),
    "-B": z
      .number()
      .int()
      .min(0)
      .max(10)
      .optional()
      .default(0)
      .describe(
        "Number of lines to show before each match in content mode (rg -B). Defaults to 0.",
      ),
    "-C": z
      .number()
      .int()
      .min(0)
      .max(10)
      .optional()
      .default(0)
      .describe(
        "Number of lines to show before and after each match in content mode (rg -C). Defaults to 0.",
      ),
    head_limit: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .optional()
      .default(250)
      .describe("Maximum matches to return for this page (default 250)."),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .default(0)
      .describe("Number of matches to skip before returning results (default 0)."),
  })
  .strict();

export type HistoryGrepParam = z.infer<typeof HistoryGrepParamSchema>;

export const HistoryInputSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("read"),
      param: HistoryReadParamSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("list"),
      param: HistoryListParamSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("glob"),
      param: HistoryGlobParamSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("grep"),
      param: HistoryGrepParamSchema,
    })
    .strict(),
]);

export type HistoryInput = z.infer<typeof HistoryInputSchema>;

type JsonSchemaObject = Record<string, unknown> & { properties?: Record<string, JsonSchemaObject> };

/**
 * 模型侧看到的入参 schema。校验仍走 HistoryInputSchema，但顶层 oneOf 多数提供方不可靠
 * （实测模型会把 param 当字符串传），所以给模型的是单一 object：action 枚举 + 一个把四种
 * action 的 param 字段合并起来的 object，字段说明里标注各自适用哪些 action。
 */
function mergeParamSchemas(
  variants: ReadonlyArray<readonly [HistoryAction, JsonSchemaObject]>,
): JsonSchemaObject {
  const descriptions = new Map<string, string[]>();
  const properties: Record<string, JsonSchemaObject> = {};
  for (const [action, param] of variants) {
    for (const [name, field] of Object.entries(param.properties ?? {})) {
      const { description, ...shape } = field;
      delete shape.default;
      const lines = descriptions.get(name) ?? [];
      lines.push(`${action}: ${String(description ?? "")}`);
      descriptions.set(name, lines);
      const merged = properties[name];
      if (merged === undefined) {
        properties[name] = shape;
        continue;
      }
      // 同名字段在不同 action 下的取值范围取并集，具体上限交给运行时校验。
      for (const bound of ["minimum", "minLength"] as const) {
        const value = shape[bound];
        if (
          typeof value === "number" &&
          (typeof merged[bound] !== "number" || value < (merged[bound] as number))
        ) {
          merged[bound] = value;
        }
      }
      for (const bound of ["maximum", "maxLength"] as const) {
        const value = shape[bound];
        if (
          typeof value === "number" &&
          (typeof merged[bound] !== "number" || value > (merged[bound] as number))
        ) {
          merged[bound] = value;
        }
      }
    }
  }
  for (const [name, lines] of descriptions) {
    const field = properties[name];
    if (field) field.description = lines.join(" | ");
  }
  return { type: "object", properties, additionalProperties: false };
}

const HISTORY_PARAM_VARIANTS = [
  ["read", toToolJsonSchema(HistoryReadParamSchema)],
  ["list", toToolJsonSchema(HistoryListParamSchema)],
  ["glob", toToolJsonSchema(HistoryGlobParamSchema)],
  ["grep", toToolJsonSchema(HistoryGrepParamSchema)],
] as const;

export const HistoryInputJsonSchema: JsonSchemaObject = {
  $schema: TOOL_JSON_SCHEMA_VERSION,
  type: "object",
  additionalProperties: false,
  properties: {
    action: {
      type: "string",
      enum: [...HistoryActionSchema.options],
      description: "Operation to perform; the fields allowed in param depend on it.",
    },
    param: mergeParamSchemas(HISTORY_PARAM_VARIANTS),
  },
  required: ["action", "param"],
};

export const HistoryListEntrySchema = z
  .object({
    path: z.string(),
    name: z.string(),
    kind: z.enum(["directory", "file"]),
    summary: z.string().optional(),
  })
  .strict();

export type HistoryListEntry = z.infer<typeof HistoryListEntrySchema>;

export const HistoryGrepMatchSchema = z
  .object({
    path: z.string(),
    line: z.number().int().nonnegative(),
    text: z.string(),
    before: z.array(z.string()).optional(),
    after: z.array(z.string()).optional(),
  })
  .strict();

export type HistoryGrepMatch = z.infer<typeof HistoryGrepMatchSchema>;

export const HistoryOutputSchema = z
  .object({
    status: z.enum(["success", "not_found", "failed"]),
    action: HistoryActionSchema,
    source: z.enum(["local", "none"]),
    truncated: z.boolean(),
    totalCount: z.number().int().nonnegative().optional(),
    nextOffset: z.number().int().nonnegative().optional(),
    error: z.string().optional(),
    /** 非失败的补充说明，例如候选条数达到上限、结果可能不完整。 */
    note: z.string().optional(),
    path: z.string().optional(),
    content: z.string().optional(),
    startLine: z.number().int().nonnegative().optional(),
    endLine: z.number().int().nonnegative().optional(),
    totalLines: z.number().int().nonnegative().optional(),
    entries: z.array(HistoryListEntrySchema).optional(),
    paths: z.array(z.string()).optional(),
    files: z.array(z.string()).optional(),
    matches: z.array(HistoryGrepMatchSchema).optional(),
  })
  .strict();

export type HistoryOutput = z.infer<typeof HistoryOutputSchema>;

export const HistoryOutputJsonSchema = toToolJsonSchema(HistoryOutputSchema);
