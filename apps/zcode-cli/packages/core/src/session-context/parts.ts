import { type MessagePart } from "@zcode/contracts";
import { safeJson, truncateText } from "./utils.js";

const SYSTEM_REMINDER_PATTERN = /<\/?system-reminder\b/i;
const TOOL_INPUT_PREVIEW_CHARS = 2000;
const TOOL_OUTPUT_PREVIEW_CHARS = 4000;
const TEXT_PART_PREVIEW_CHARS = 4000;
const FILE_PREVIEW_CHARS = 4000;

const SKIPPED_SYNTHETIC_TEXT_SOURCES = new Set([
  "background_task",
  "subagent_message",
  "diagnostics",
  "goal_state_change",
  "hook_context",
  "model_anomaly",
  "queued_system_notification",
  "runtime_mode",
  "todo_reminder",
]);

export interface PartFormatOptions {
  /** true 时不截断 part 正文，用于检索匹配；输出片段仍走预览上限。 */
  full?: boolean;
}

export function formatPartForContext(
  part: MessagePart,
  options: PartFormatOptions = {},
): string | null {
  const full = options.full === true;
  switch (part.type) {
    case "text":
      if (part.ignored) return null;
      if (SYSTEM_REMINDER_PATTERN.test(part.text)) return null;
      if (part.synthetic && shouldSkipSyntheticTextPart(part.metadata?.source)) return null;
      return clip(part.text, TEXT_PART_PREVIEW_CHARS, full);
    case "file":
      return formatFilePart(part, full);
    case "agent":
      return `[Selected agent: ${part.name}]`;
    case "subtask":
      return [
        `[Subtask: ${part.description}]`,
        part.command ? `command: ${part.command}` : undefined,
        `prompt: ${clip(part.prompt, TEXT_PART_PREVIEW_CHARS, full)}`,
      ]
        .filter(Boolean)
        .join("\n");
    case "tool":
      return formatToolPart(part, full);
    case "patch":
      return `Patch files: ${part.files.join(", ")}`;
    case "compaction":
      return part.timelineText ?? part.reason ?? null;
    case "retry":
      return `Retry ${part.attempt}: ${part.error.name}`;
    case "step-finish":
      return `Step finished: ${part.reason}`;
    case "reasoning":
    case "snapshot":
    case "step-start":
    case "timeline":
      return null;
  }
}

export function dedupeParts(parts: MessagePart[]): MessagePart[] {
  return [...new Map(parts.map((part) => [part.id, part])).values()];
}

function clip(text: string, maxChars: number, full: boolean): string {
  return full ? text : truncateText(text, maxChars);
}

function shouldSkipSyntheticTextPart(source: unknown): boolean {
  return typeof source === "string" && SKIPPED_SYNTHETIC_TEXT_SOURCES.has(source);
}

function formatFilePart(part: Extract<MessagePart, { type: "file" }>, full: boolean): string {
  const path = fileSourcePath(part);
  const preview = part.metadata?.preview?.text ?? part.source?.text.value;
  const header = [
    "File attachment",
    part.filename ? `filename=${part.filename}` : undefined,
    `mime=${part.mime}`,
    path ? `path=${path}` : undefined,
  ]
    .filter(Boolean)
    .join(" ");

  if (!preview) return header;
  return [header, clip(preview, FILE_PREVIEW_CHARS, full)].join("\n");
}

function fileSourcePath(part: Extract<MessagePart, { type: "file" }>): string | undefined {
  if (!part.source) return undefined;
  if (part.source.type === "resource") return part.source.uri;
  return part.source.path;
}

function formatToolPart(part: Extract<MessagePart, { type: "tool" }>, full: boolean): string {
  const lines = [`Tool ${part.tool} ${part.state.status}`];
  if ("input" in part.state) {
    lines.push(`input: ${clip(safeJson(part.state.input), TOOL_INPUT_PREVIEW_CHARS, full)}`);
  }
  if (part.state.status === "completed") {
    lines.push(`output: ${clip(part.state.output, TOOL_OUTPUT_PREVIEW_CHARS, full)}`);
  } else if (part.state.status === "error") {
    lines.push(`error: ${clip(part.state.error, TOOL_OUTPUT_PREVIEW_CHARS, full)}`);
  } else if (part.state.status === "pending") {
    lines.push(`raw: ${clip(part.state.raw, TOOL_INPUT_PREVIEW_CHARS, full)}`);
  }
  return lines.join("\n");
}
