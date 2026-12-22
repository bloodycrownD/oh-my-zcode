import type { RuntimeMessageEntry, RuntimeMessageMessageEntry } from "../agent/message-history.js";

export const MESSAGE_TEXT_TRUNCATION_MARK = "[消息文本已截断";

export function isOriginalTextConversationEntry(
  entry: RuntimeMessageEntry,
): entry is RuntimeMessageMessageEntry {
  if (entry.kind === "attachment") return false;
  const role = entry.message.role;
  if (role !== "user" && role !== "assistant") return false;
  if (entry.queryScope !== undefined) return false;
  const source = entry.metadata?.source;
  if (source !== undefined && source !== "real_user") return false;
  return true;
}

/** 只统计 type=text 的可见正文；字符串内容按整体。 */
export function visibleTextLength(entry: RuntimeMessageEntry): number {
  if (!isOriginalTextConversationEntry(entry)) return 0;
  const content = entry.message.content;
  if (typeof content === "string") return content.length;
  let length = 0;
  for (const block of content) {
    if (block && typeof block === "object" && "type" in block && block.type === "text") {
      length += block.text.length;
    }
  }
  return length;
}

export function visibleTextContentRaw(entry: RuntimeMessageEntry): string {
  if (entry.kind === "attachment") return "";
  const content = entry.message.content;
  if (typeof content === "string") return content;
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && "type" in block && block.type === "text") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

export function visibleTextContent(entry: RuntimeMessageEntry): string {
  if (!isOriginalTextConversationEntry(entry)) return "";
  return visibleTextContentRaw(entry);
}

/**
 * 步骤 3 截断后追加在可见文本末尾的后缀。只有以此结尾才算「已截断」：之前按「正文任意位置包含
 * 标记」判定，原文里只要提到这句话（例如讨论压缩功能的对话、贴进来的规格文档）就会被当成
 * 已截断而整条跳过，超长消息一直留在上下文里。
 */
const MESSAGE_TEXT_TRUNCATION_SUFFIX_PATTERN =
  /\n\[消息文本已截断：原长 \d+ 字符，更多内容(?:请使用 History 工具读取 \S+|不在上下文中)\]$/;

export function hasMessageTextTruncationMark(entry: RuntimeMessageEntry): boolean {
  if (entry.kind === "attachment") return false;
  return MESSAGE_TEXT_TRUNCATION_SUFFIX_PATTERN.test(visibleTextContentRaw(entry));
}

export function isMessageTextTruncatable(entry: RuntimeMessageEntry, capChars: number): boolean {
  if (!isOriginalTextConversationEntry(entry)) return false;
  if (hasMessageTextTruncationMark(entry)) return false;
  return visibleTextLength(entry) > capChars;
}

export interface TruncateMessageTextResult {
  entry: RuntimeMessageEntry;
  changed: boolean;
  originalLength: number;
}

/**
 * 步骤 3 单条消息截断：保留前 capChars 字符及非文本块顺序，追加带原长/History 路径的标记。
 * 幂等：已有标记或未超限时返回原条目。
 */
export function truncateMessageText(input: {
  entry: RuntimeMessageEntry;
  capChars: number;
  hasHistoryTool: boolean;
  historyPath?: string;
}): TruncateMessageTextResult {
  const { entry } = input;
  if (!isOriginalTextConversationEntry(entry)) {
    return { entry, changed: false, originalLength: 0 };
  }
  if (hasMessageTextTruncationMark(entry)) {
    return { entry, changed: false, originalLength: 0 };
  }
  const capChars = Math.max(0, Math.floor(input.capChars));
  const originalLength = visibleTextLength(entry);
  if (originalLength <= capChars) {
    return { entry, changed: false, originalLength };
  }
  const path = input.historyPath;
  const suffix =
    input.hasHistoryTool && path
      ? `\n[消息文本已截断：原长 ${originalLength} 字符，更多内容请使用 History 工具读取 ${path}]`
      : `\n[消息文本已截断：原长 ${originalLength} 字符，更多内容不在上下文中]`;

  const content = entry.message.content;
  if (typeof content === "string") {
    return {
      entry: {
        ...entry,
        message: { ...entry.message, content: content.slice(0, capChars) + suffix },
      },
      changed: true,
      originalLength,
    };
  }

  // 结构化内容：非文本块原样保留，全部文本合并为一个 text 块（前缀 + 后缀），
  // 放在原第一个 text 块的位置，避免改变图片/文件与文本的相对顺序。
  const textBlocks = content.filter(
    (block): block is Extract<(typeof content)[number], { type: "text" }> =>
      Boolean(block) && typeof block === "object" && "type" in block && block.type === "text",
  );
  const combinedText = textBlocks.map((block) => block.text).join("");
  const firstTextBlock = textBlocks[0]!;
  const blocks: typeof content = [];
  let inserted = false;
  for (const block of content) {
    if (block && typeof block === "object" && "type" in block && block.type === "text") {
      if (inserted) continue;
      inserted = true;
      blocks.push({ ...firstTextBlock, text: combinedText.slice(0, capChars) + suffix });
      continue;
    }
    blocks.push(block);
  }
  return {
    entry: { ...entry, message: { ...entry.message, content: blocks } },
    changed: true,
    originalLength,
  };
}
