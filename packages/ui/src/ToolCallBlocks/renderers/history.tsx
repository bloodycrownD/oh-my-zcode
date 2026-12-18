import { FileTextIcon, FolderIcon, History as HistoryIcon } from "lucide-react";
import { Fragment, useCallback, useMemo, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl, type IntlInstance } from "@/i18n/IntlProvider.js";
import { ToolSnapshotFieldNotice } from "@/ToolCallBlocks/ToolSnapshotFieldNotice.js";
import { ToolLayout } from "@/ToolCallBlocks/ToolLayout.js";
import type { ToolCallBlockRenderContext } from "@/ToolCallBlocks/shared.js";
import {
  buildHistoryDisplay,
  historyDisplayRowText,
  type HistoryDisplayRow,
} from "./history-display.js";
import {
  HISTORY_ACTION_LABEL_IDS,
  buildHistorySummaryDisplay,
  buildTruncatedLabel,
  previewText,
  resolveHistoryContentState,
  selectVisibleItems,
} from "./history-presentation.js";
import type { HistoryCardView } from "./history-types.js";
import { resolveHistoryCardView } from "./history-view.js";

const HISTORY_TOOL_ICON = <HistoryIcon className="size-4 shrink-0 text-foreground-subtle" />;
const RESULT_BOX_CLASS = "space-y-3 rounded-xl border border-border bg-panel px-4 py-3";
const EXPAND_BUTTON_CLASS = "h-6 self-start px-2 text-ui-xs text-foreground-subtle";

function ExpandToggle({
  expanded,
  totalCount,
  onToggle,
}: {
  expanded: boolean;
  totalCount: number;
  onToggle: () => void;
}) {
  const { intl } = useZCodeIntl();
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className={EXPAND_BUTTON_CLASS}
      onClick={onToggle}
    >
      {intl.formatMessage(
        { id: expanded ? "chat.toolCall.history.collapse" : "chat.toolCall.history.expandAll" },
        { count: String(totalCount) },
      )}
    </Button>
  );
}

function CollapsibleText({ text }: { text: string }) {
  const { intl } = useZCodeIntl();
  const [expanded, setExpanded] = useState(false);
  const preview = previewText(text);
  return (
    <div className="space-y-2">
      <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-surface px-3 py-2 font-mono text-ui-sm text-foreground-subtle">
        {expanded || !preview.truncated ? text : preview.text}
      </pre>
      {preview.truncated ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={EXPAND_BUTTON_CLASS}
          onClick={() => setExpanded((value) => !value)}
        >
          {intl.formatMessage({
            id: expanded ? "chat.toolCall.history.collapse" : "chat.toolCall.history.expandText",
          })}
        </Button>
      ) : null}
    </div>
  );
}

function LineRow({
  lineNumber,
  text,
  context = false,
}: {
  lineNumber?: number;
  text: string;
  context?: boolean;
}) {
  return (
    <div className="flex gap-2 font-mono text-ui-sm">
      <span className="w-12 shrink-0 select-none text-right tabular-nums text-foreground-subtlest">
        {lineNumber ?? ""}
      </span>
      <span
        className={
          context
            ? "min-w-0 whitespace-pre-wrap break-words text-foreground-subtlest"
            : "min-w-0 whitespace-pre-wrap break-words text-foreground"
        }
      >
        {text}
      </span>
    </div>
  );
}

function renderDisplayRow(row: HistoryDisplayRow, text: string): ReactNode {
  switch (row.kind) {
    case "section":
      return (
        <div className="flex min-w-0 items-baseline gap-2 pt-1 first:pt-0">
          <span className="min-w-0 break-all font-mono text-ui-base text-foreground-subtle">
            {row.text}
          </span>
          {row.countLabel !== undefined ? (
            <span className="shrink-0 text-ui-xs text-foreground-subtlest">{row.countLabel}</span>
          ) : null}
        </div>
      );
    case "entry":
      return (
        <div className="flex min-w-0 items-start gap-2">
          {row.directory ? (
            <FolderIcon className="mt-0.5 size-3.5 shrink-0 text-foreground-subtle" />
          ) : (
            <FileTextIcon className="mt-0.5 size-3.5 shrink-0 text-foreground-subtlest" />
          )}
          <span
            className={
              row.directory
                ? "min-w-0 break-all font-mono text-ui-base text-foreground"
                : "min-w-0 break-all font-mono text-ui-base text-foreground-subtle"
            }
          >
            {row.displayPath}
          </span>
          {row.summary !== undefined ? (
            <span className="min-w-0 break-words text-ui-xs text-foreground-subtlest">
              {row.summary}
            </span>
          ) : null}
        </div>
      );
    case "path":
      return <div className="break-all font-mono text-ui-base text-foreground-subtle">{text}</div>;
    case "line":
      return <LineRow lineNumber={row.lineNumber} text={text} context={row.context} />;
    case "count":
      return (
        <div className="flex min-w-0 items-baseline justify-between gap-2">
          <span className="min-w-0 break-all font-mono text-ui-base text-foreground-subtle">
            {row.path}
          </span>
          <span className="shrink-0 text-ui-xs tabular-nums text-foreground-subtlest">
            {row.countLabel}
          </span>
        </div>
      );
  }
}

function HistoryRows({ rows }: { rows: HistoryDisplayRow[] }) {
  const [expanded, setExpanded] = useState(false);
  const selected = selectVisibleItems(rows, expanded, historyDisplayRowText);
  return (
    <div className="space-y-0.5">
      {selected.items.map((visible, index) => (
        <Fragment key={index}>{renderDisplayRow(visible.item, visible.text)}</Fragment>
      ))}
      {expanded || selected.truncated ? (
        <ExpandToggle
          expanded={expanded}
          totalCount={rows.length}
          onToggle={() => setExpanded((value) => !value)}
        />
      ) : null}
    </div>
  );
}

function HistoryResultBody({ view }: { view: HistoryCardView }) {
  const { intl } = useZCodeIntl();
  const display = useMemo(() => buildHistoryDisplay(view, intl.formatMessage), [intl, view]);
  if (display.kind === "empty") {
    return (
      <p className="text-ui-base text-foreground-subtle">
        {intl.formatMessage({ id: "chat.toolCall.history.empty" })}
      </p>
    );
  }
  return display.kind === "text" ? (
    <CollapsibleText text={display.text} />
  ) : (
    <HistoryRows rows={display.rows} />
  );
}

function buildSummaryNodes(
  view: HistoryCardView,
  intl: IntlInstance,
  fallback: string,
): { primary: ReactNode; secondary?: ReactNode } {
  const display = buildHistorySummaryDisplay(view, intl.formatMessage, fallback);
  const primary = display.primaryMono ? (
    <code className="min-w-0 truncate font-mono text-ui-base text-foreground-subtle">
      {display.primaryText}
    </code>
  ) : (
    <span className="min-w-0 truncate">{display.primaryText}</span>
  );
  const secondary =
    display.secondaryPath !== undefined || display.secondaryGlobLabel !== undefined ? (
      <span className="inline-flex min-w-0 items-center gap-1.5">
        {display.secondaryPath !== undefined ? (
          <code className="min-w-0 truncate rounded-md bg-surface px-1.5 py-0.5 font-mono text-ui-base text-foreground-subtle">
            {display.secondaryPath}
          </code>
        ) : null}
        {display.secondaryGlobLabel !== undefined ? (
          <span className="min-w-0 truncate text-ui-xs text-foreground-subtlest">
            {display.secondaryGlobLabel}
          </span>
        ) : null}
      </span>
    ) : undefined;
  return { primary, ...(secondary !== undefined ? { secondary } : {}) };
}

export function HistoryToolCallBlock(context: ToolCallBlockRenderContext) {
  const { intl } = useZCodeIntl();
  const { toolCallNode, isRunning, statusLabel, errorText } = context;
  const { toolCall } = toolCallNode;
  const view = useMemo(() => resolveHistoryCardView(toolCall), [toolCall]);
  const kindLabel = useMemo(() => {
    if (isRunning) {
      return intl.formatMessage({ id: "chat.toolCall.history.running" });
    }
    return view.action
      ? intl.formatMessage({ id: HISTORY_ACTION_LABEL_IDS[view.action] })
      : intl.formatMessage({ id: "chat.toolCall.kind.history" });
  }, [intl, isRunning, view.action]);
  const summaryNodes = useMemo(
    () => buildSummaryNodes(view, intl, toolCall.title ?? kindLabel),
    [intl, kindLabel, toolCall.title, view],
  );
  const renderContent = useCallback(() => {
    const state = resolveHistoryContentState(view, toolCall.status, errorText);
    if (state.mode === "tool-error") {
      return (
        <div className={RESULT_BOX_CLASS}>
          <pre className="whitespace-pre-wrap break-words font-mono text-ui-sm text-foreground-subtle">
            {state.text}
          </pre>
        </div>
      );
    }
    if (state.mode === "output-error") {
      return (
        <div className={RESULT_BOX_CLASS}>
          <div className="space-y-1">
            <p className="text-ui-base font-medium text-foreground-subtle">
              {intl.formatMessage({ id: state.labelId })}
            </p>
            {state.detail !== undefined ? (
              <p className="whitespace-pre-wrap break-words text-ui-base text-foreground-subtle">
                {state.detail}
              </p>
            ) : null}
          </div>
        </div>
      );
    }
    const truncatedLabel = buildTruncatedLabel(view, intl.formatMessage);
    return (
      <div className={RESULT_BOX_CLASS}>
        <HistoryResultBody view={view} />
        {truncatedLabel !== undefined ? (
          <p className="text-ui-xs text-foreground-subtlest">{truncatedLabel}</p>
        ) : null}
      </div>
    );
  }, [errorText, intl, toolCall.status, view]);

  return (
    <>
      <ToolLayout
        toolId={toolCall.toolId}
        icon={HISTORY_TOOL_ICON}
        showIcon={context.showIcon !== false}
        canToggle={context.canToggle ?? true}
        forceOpen={context.forceOpen ?? false}
        hideSecondaryTextWhenOpen
        kindLabel={kindLabel}
        sourceLabel={context.sourceLabel}
        primaryText={summaryNodes.primary}
        secondaryText={summaryNodes.secondary}
        statusLabel={statusLabel}
        statusTooltip={toolCall.status === "failed" ? errorText : undefined}
        showFailureStatus={toolCall.status === "failed"}
        isRunning={isRunning}
        title={toolCall.title}
        renderContent={renderContent}
      />
      <ToolSnapshotFieldNotice
        refs={toolCall.snapshotRefs ?? []}
        onLoadFullToolCallFields={
          context.onLoadFullToolCallFields
            ? () => context.onLoadFullToolCallFields?.(toolCall.toolId)
            : undefined
        }
      />
    </>
  );
}
