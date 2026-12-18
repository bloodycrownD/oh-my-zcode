import type { MessageWithParts, SessionInfo } from "@zcode/contracts";
import type { HistoryBranchKind } from "./history-types.js";
import { dedupeParts, formatPartForContext } from "./parts.js";

export interface SessionMetaInput {
  session: SessionInfo;
  activeMessageCount: number;
  hiddenMessageCount: number;
  missingParent: boolean;
}

export interface BranchMetaInput {
  session: SessionInfo;
  branch: HistoryBranchKind;
  messageCount: number;
}

export function renderSessionMeta(input: SessionMetaInput): string {
  const { session } = input;
  const lines = [
    "# Session meta",
    "",
    `- id: ${session.id}`,
    `- title: ${singleLine(session.title)}`,
    `- parentId: ${singleLine(session.parentID)}`,
    `- taskType: ${session.taskType}`,
    `- workspaceId: ${singleLine(session.workspaceID)}`,
    `- directory: ${singleLine(session.directory)}`,
    `- path: ${singleLine(session.path)}`,
    `- createdAt: ${formatTimestamp(session.time.created)}`,
    `- updatedAt: ${formatTimestamp(session.time.updated)}`,
    `- archivedAt: ${formatTimestamp(session.time.archived)}`,
    `- branchGeneration: ${branchGenerationOf(session)}`,
    `- messageCount: ${input.activeMessageCount}`,
    `- hiddenMessageCount: ${input.hiddenMessageCount}`,
  ];
  if (input.missingParent) {
    lines.push(`- missingParentId: ${singleLine(session.parentID)}`);
  }
  return toLf(lines.join("\n"));
}

export function renderBranchMeta(input: BranchMetaInput): string {
  const { session } = input;
  const active = input.branch === "active";
  const revert = session.revert;
  const lines = [
    "# Branch meta",
    "",
    `- generation: ${active ? branchGenerationOf(session) : "none"}`,
    `- active: ${active}`,
    `- kind: ${input.branch}`,
    `- messageCount: ${input.messageCount}`,
    `- rewindTargetMessageId: ${singleLine(revert?.targetMessageID)}`,
    `- branchCutAfterMessageId: ${singleLine(revert?.branchCutAfterMessageID)}`,
  ];
  if (!active) {
    lines.push("- note: 残留消息，无法还原为具体历史 rewind 代次。");
  }
  return toLf(lines.join("\n"));
}

export function renderMessageFile(message: MessageWithParts, ordinal: number): string {
  const { info } = message;
  const header = [
    `# Message ${String(ordinal).padStart(4, "0")} · ${info.role}`,
    "",
    `- messageId: ${info.id}`,
    `- role: ${info.role}`,
    `- createdAt: ${formatTimestamp(info.time.created)}`,
  ].join("\n");
  const body = dedupeParts(message.parts)
    .map((part) => formatPartForContext(part, { full: true }))
    .filter((text): text is string => Boolean(text?.trim()))
    .join("\n\n");
  return toLf(body ? `${header}\n\n${body}` : header);
}

function branchGenerationOf(session: SessionInfo): number {
  return session.revert?.branchGeneration ?? 0;
}

function formatTimestamp(value: number | undefined): string {
  if (value === undefined) return "none";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "unknown" : date.toISOString();
}

function singleLine(value: string | undefined): string {
  if (value === undefined || value.length === 0) return "none";
  return value.replace(/\r\n?|\n/g, " ");
}

function toLf(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}
