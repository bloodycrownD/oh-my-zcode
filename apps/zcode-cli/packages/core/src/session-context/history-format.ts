import type { HistoryOutput } from "@zcode/contracts";

export interface HistoryFormatOptions {
  /** 仅 grep content 模式：是否在模型文本里显示行号；缺省 true。 */
  showLineNumbers?: boolean;
}

// -n 是输入侧选项，而 formatModelContent 只收到输出对象；按输出对象身份携带这一展示选择，
// 不改动 strict 输出契约。预算计算针对未登记的候选对象（默认带行号，估计只会偏高）。
const grepShowLineNumbers = new WeakMap<object, boolean>();

export function rememberGrepLineNumbers(output: HistoryOutput, showLineNumbers: boolean): void {
  grepShowLineNumbers.set(output, showLineNumbers);
}

export function recalledGrepLineNumbers(value: unknown): boolean | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  return grepShowLineNumbers.get(value);
}

export function formatHistoryModelContent(
  output: HistoryOutput,
  options: HistoryFormatOptions = {},
): string {
  if (output.status !== "success") return formatFailure(output);
  const body = (() => {
    switch (output.action) {
      case "read":
        return formatRead(output);
      case "list":
        return formatList(output);
      case "glob":
        return formatPaths(output, output.paths ?? [], "No paths matched.");
      case "grep":
        return formatGrep(output, options);
    }
  })();
  // note 是给模型的补充说明（默认只搜了当前工作区、候选达上限等），必须出现在模型文本里。
  return output.note ? `${body}\n${output.note}` : body;
}

function formatFailure(output: HistoryOutput): string {
  const label = output.status === "not_found" ? "not found" : "failed";
  const detail = output.error ?? "Unknown error.";
  return `History ${output.action} ${label}: ${detail}`;
}

function formatRead(output: HistoryOutput): string {
  const path = output.path ?? "";
  const startLine = output.startLine ?? 0;
  const endLine = output.endLine ?? 0;
  const totalLines = output.totalLines ?? 0;
  const lines = output.content ? output.content.split("\n") : [];
  const header =
    lines.length > 0
      ? `History read ${path} (lines ${startLine}-${endLine} of ${totalLines})`
      : `History read ${path} (no lines at offset ${startLine} of ${totalLines})`;
  const body = lines.map((line, index) => `${startLine + index}\t${line}`).join("\n");
  const text = body.length > 0 ? `${header}\n${body}` : header;
  return appendFooter(text, output, `${totalLines} 行`);
}

function formatList(output: HistoryOutput): string {
  const entries = output.entries ?? [];
  const lines = entries.map((entry) => {
    const display = entry.kind === "directory" ? `${entry.path}/` : entry.path;
    return entry.summary ? `${display} — ${entry.summary}` : display;
  });
  const text =
    lines.length > 0 ? lines.join("\n") : `No entries (total: ${output.totalCount ?? 0}).`;
  return appendFooter(text, output, `${output.totalCount ?? 0} 条`);
}

function formatPaths(output: HistoryOutput, paths: readonly string[], emptyText: string): string {
  const text = paths.length > 0 ? paths.join("\n") : emptyText;
  return appendFooter(text, output, `${output.totalCount ?? 0} 条`);
}

function formatGrep(output: HistoryOutput, options: HistoryFormatOptions): string {
  const matches = output.matches;
  if (matches !== undefined) {
    const showLineNumbers = options.showLineNumbers ?? recalledGrepLineNumbers(output) ?? true;
    const lines: string[] = [];
    for (const match of matches) {
      const before = match.before ?? [];
      const after = match.after ?? [];
      const beforeStart = match.line - before.length;
      before.forEach((line, index) => {
        const lineNumber = beforeStart + index;
        lines.push(
          showLineNumbers ? `${match.path}-${lineNumber}- ${line}` : `${match.path}- ${line}`,
        );
      });
      lines.push(
        showLineNumbers
          ? `${match.path}:${match.line}: ${match.text}`
          : `${match.path}: ${match.text}`,
      );
      after.forEach((line, index) => {
        const lineNumber = match.line + 1 + index;
        lines.push(
          showLineNumbers ? `${match.path}-${lineNumber}- ${line}` : `${match.path}- ${line}`,
        );
      });
    }
    const text = lines.length > 0 ? lines.join("\n") : "No matches found.";
    return appendFooter(text, output, `${output.totalCount ?? matches.length} 条`);
  }
  const files = output.files ?? [];
  const text = files.length > 0 ? files.join("\n") : "No matches found.";
  return appendFooter(text, output, `${output.totalCount ?? files.length} 条`);
}

function appendFooter(text: string, output: HistoryOutput, countLabel: string): string {
  if (!output.truncated || output.nextOffset === undefined) return text;
  return `${text}\n\n共 ${countLabel}，继续用 offset=${output.nextOffset}`;
}
