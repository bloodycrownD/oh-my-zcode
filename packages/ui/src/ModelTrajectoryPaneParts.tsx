import type {
  ZCodeModelTrajectoryMessage,
  ZCodeModelTrajectoryRecord,
  ZCodeModelTrajectoryUsage,
} from "@zcode/services";
import { Fragment } from "react";
import { Badge } from "@/components/ui/badge.js";
import type { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { CallInputSection, TrajectoryRowDivider } from "@/ModelTrajectoryCallInput.js";
import { EmptyState, summarizeRecords } from "@/ModelTrajectoryPaneDetails.js";
import { ExpandableTrajectoryMessage } from "@/ModelTrajectoryExpandableMessage.js";
import { ModelTrajectoryErrorBlock } from "@/ModelTrajectoryErrorBlock.js";
import {
  formatTrajectoryClockTime,
  formatTrajectoryDateTime,
  formatTrajectoryDuration,
} from "@/ModelTrajectoryFormat.js";
import { TrajectorySectionTitle } from "@/ModelTrajectorySectionTitle.js";
import { TrajectoryToolPairCard } from "@/ModelTrajectoryToolPairCard.js";
import type { TrajectoryToolCallInfo } from "@/ModelTrajectoryToolJoin.js";

export { EmptyState, summarizeRecords } from "@/ModelTrajectoryPaneDetails.js";

export type IntlShape = ReturnType<typeof useZCodeIntl>["intl"];

export function CallCard({
  record,
  index,
  inputMessages,
  expansionKeyPrefix,
  toolCalls,
  pairedResultToolCallIdsInInput,
  intl,
}: {
  record: ZCodeModelTrajectoryRecord;
  index: number;
  inputMessages: ZCodeModelTrajectoryMessage[];
  expansionKeyPrefix?: string;
  /** 工具调用的跨记录配对信息（与 record.response.toolCalls 下标对齐）。 */
  toolCalls?: TrajectoryToolCallInfo[];
  /** 该 record 输入消息里已被配对消费的 tool-result id 集合（渲染侧剔除用）。 */
  pairedResultToolCallIdsInInput?: ReadonlySet<string>;
  intl: IntlShape;
}) {
  const response = record.response;
  const usage = response?.usage;
  const hasInput = inputMessages.length > 0;

  return (
    <article data-trajectory-call="" className="col-span-full grid grid-cols-subgrid">
      <div
        data-trajectory-call-summary=""
        className="sticky top-0 z-10 col-span-full flex w-full min-w-0 items-center gap-1.5 border-b border-border/50 bg-surface/90 px-3 py-2 text-left supports-[backdrop-filter]:backdrop-blur-sm"
      >
        <span className="flex size-5 shrink-0 items-center justify-center font-mono text-ui-xs text-foreground-subtlest">
          {String(index + 1).padStart(2, "0")}
        </span>
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <SourceTitle record={record} intl={intl} />
          {response?.finishReason ? (
            <Badge
              data-trajectory-finish-pill=""
              data-trajectory-finish-reason={response.finishReason}
              variant="outline"
              className="h-5 shrink-0 rounded-full border-border bg-tag px-2 text-ui-xs text-foreground-subtle"
            >
              {finishReasonLabel(response.finishReason, intl)}
            </Badge>
          ) : null}
        </span>
        <CallMetadata record={record} usage={usage} />
      </div>

      <div
        data-trajectory-call-content=""
        className="col-span-full grid grid-cols-subgrid gap-y-2 p-2"
      >
        {hasInput ? (
          <CallInputSection
            index={index}
            record={record}
            inputMessages={inputMessages}
            expansionKeyPrefix={expansionKeyPrefix}
            pairedResultToolCallIdsInInput={pairedResultToolCallIdsInInput}
            intl={intl}
          />
        ) : null}

        {response ? (
          <ResponseBlock
            response={response}
            toolCalls={toolCalls ?? []}
            callStartedAt={record.startedAt}
            callDurationMs={record.durationMs}
            startRowIndex={inputMessages.length}
            expansionKeyPrefix={expansionKeyPrefix}
            intl={intl}
          />
        ) : null}

        {record.error ? <ModelTrajectoryErrorBlock error={record.error} /> : null}
      </div>
      <div data-trajectory-call-divider="" className="col-span-full h-px bg-border" />
    </article>
  );
}

function SourceTitle({ record, intl }: { record: ZCodeModelTrajectoryRecord; intl: IntlShape }) {
  const callSource: NonNullable<ZCodeModelTrajectoryRecord["callSource"]> = record.callSource ?? {
    kind: "main",
  };
  const labelId = sourceLabelId(callSource);

  return (
    <span
      data-trajectory-source-title=""
      // E2E 曾把英文展示文案当成功能合同，切换到中文后误报轨迹投影失败；稳定属性保留原始语义，文案继续独立国际化。
      data-trajectory-source-kind={callSource.kind}
      data-trajectory-query-source={callSource.querySource}
      className="min-w-0 shrink truncate text-ui-sm font-medium text-foreground"
      title={callSource.querySource ? `querySource: ${callSource.querySource}` : undefined}
    >
      {intl.formatMessage({ id: labelId })}
    </span>
  );
}

function sourceLabelId(callSource: NonNullable<ZCodeModelTrajectoryRecord["callSource"]>): string {
  switch (callSource.querySource) {
    case "main_turn":
      return "modelTrajectory.source.main";
    case "session_title":
      return "modelTrajectory.source.sessionTitle";
    case "compact":
      return "modelTrajectory.source.compact";
    case "prompt_enhance":
      return "modelTrajectory.source.promptEnhance";
    case "target_completion_verification":
      return "modelTrajectory.source.targetCompletion";
    case "subagent":
      return "modelTrajectory.source.subagent";
    default:
      break;
  }

  switch (callSource.kind) {
    case "main":
      return "modelTrajectory.source.main";
    case "subagent":
      return "modelTrajectory.source.subagent";
    case "compact":
      return "modelTrajectory.source.compact";
    case "sidecar":
      return "modelTrajectory.source.sidecar";
    case "unknown":
      return "modelTrajectory.source.unknown";
  }
}

function ResponseBlock({
  response,
  toolCalls,
  callStartedAt,
  callDurationMs,
  startRowIndex,
  expansionKeyPrefix,
  intl,
}: {
  response: NonNullable<ZCodeModelTrajectoryRecord["response"]>;
  /** 工具调用的跨记录配对信息（与 response.toolCalls 下标对齐）。 */
  toolCalls: TrajectoryToolCallInfo[];
  callStartedAt: string;
  callDurationMs?: number;
  startRowIndex: number;
  expansionKeyPrefix?: string;
  intl: IntlShape;
}) {
  const hasContent =
    Boolean(response.text) || Boolean(response.reasoningText) || response.toolCalls.length > 0;

  if (!hasContent) {
    return null;
  }

  const rows: Array<{
    message: ZCodeModelTrajectoryMessage;
    roleLabel: string;
    key: string;
    visualRole?: "reasoning";
    /** 工具调用行：配对信息（缺配对信息时回退成普通行，见渲染分支）。 */
    toolCallInfo?: TrajectoryToolCallInfo;
    toolCallIndex?: number;
  }> = [];
  if (response.reasoningText) {
    rows.push({
      key: "reasoning",
      message: { role: "assistant", parts: [{ kind: "text", text: response.reasoningText }] },
      roleLabel: intl.formatMessage({ id: "modelTrajectory.reasoning" }),
      visualRole: "reasoning",
    });
  }
  if (response.text) {
    rows.push({
      key: "message",
      message: { role: "assistant", parts: [{ kind: "text", text: response.text }] },
      roleLabel: intl.formatMessage({ id: "modelTrajectory.role.assistant" }),
    });
  }
  response.toolCalls.forEach((toolCall, toolCallIndex) => {
    rows.push({
      key: `${toolCall.kind}:${toolCallIndex}`,
      message: { role: "assistant", parts: [toolCall] },
      roleLabel: intl.formatMessage({ id: "modelTrajectory.toolCall" }),
      toolCallInfo: toolCalls[toolCallIndex],
      toolCallIndex,
    });
  });

  return (
    <section
      data-trajectory-section=""
      data-trajectory-response-section=""
      className="col-span-full grid grid-cols-subgrid overflow-hidden rounded-lg border border-card-border"
    >
      <TrajectorySectionTitle
        kind="output"
        label={intl.formatMessage({ id: "modelTrajectory.outputSection" })}
      />
      {rows.map((row, rowIndex) => (
        <Fragment key={row.key}>
          <TrajectoryRowDivider />
          {row.toolCallInfo && expansionKeyPrefix && row.toolCallIndex !== undefined ? (
            // 工具调用行升级为配对卡（use 格 + result 格 + 状态点）。
            <TrajectoryToolPairCard
              info={row.toolCallInfo}
              toolCallIndex={row.toolCallIndex}
              callKey={expansionKeyPrefix}
              isAlt={(startRowIndex + rowIndex) % 2 === 1}
              intl={intl}
            />
          ) : (
            <ResponseMessageRow
              message={row.message}
              roleLabel={row.roleLabel}
              visualRole={row.visualRole}
              callStartedAt={callStartedAt}
              callDurationMs={callDurationMs}
              isAlt={(startRowIndex + rowIndex) % 2 === 1}
              expansionKey={
                expansionKeyPrefix ? `${expansionKeyPrefix}:output:${row.key}` : undefined
              }
              intl={intl}
            />
          )}
        </Fragment>
      ))}
    </section>
  );
}

function ResponseMessageRow({
  message,
  roleLabel,
  visualRole,
  callStartedAt,
  callDurationMs,
  isAlt,
  expansionKey,
  intl,
}: {
  message: ZCodeModelTrajectoryMessage;
  roleLabel: string;
  visualRole?: "reasoning";
  callStartedAt: string;
  callDurationMs?: number;
  isAlt: boolean;
  expansionKey?: string;
  intl: IntlShape;
}) {
  return (
    <ExpandableTrajectoryMessage
      message={message}
      role="assistant"
      visualRole={visualRole}
      roleLabel={roleLabel}
      callDurationLabel={
        typeof callDurationMs === "number" ? formatTrajectoryDuration(callDurationMs) : "—"
      }
      callDatetimeLabel={formatTrajectoryDateTime(callStartedAt)}
      callDatetimeTitle={callStartedAt}
      isAlt={isAlt}
      expansionKey={expansionKey}
      intl={intl}
    />
  );
}

function CallMetadata({
  record,
  usage,
}: {
  record: ZCodeModelTrajectoryRecord;
  usage?: ZCodeModelTrajectoryUsage;
}) {
  const items: Array<{ text: string; title?: string }> = [];
  if (typeof usage?.inputTokens === "number") {
    items.push({ text: `IN ${usage.inputTokens.toLocaleString()}` });
  }
  if (typeof usage?.outputTokens === "number") {
    items.push({ text: `OUT ${usage.outputTokens.toLocaleString()}` });
  }
  if (typeof record.durationMs === "number") {
    items.push({ text: formatTrajectoryDuration(record.durationMs) });
  }
  items.push({ text: formatTrajectoryClockTime(record.startedAt), title: record.startedAt });

  return (
    <span
      data-trajectory-call-metadata=""
      className="ml-auto flex shrink-0 items-center gap-1 font-mono text-ui-xs text-foreground-subtlest"
    >
      {items.map((item, index) => (
        <span key={`${item.text}:${index}`} title={item.title}>
          {index > 0 ? "· " : ""}
          {item.text}
        </span>
      ))}
    </span>
  );
}

function finishReasonLabel(reason: string, intl: IntlShape): string {
  switch (reason.toLowerCase().replaceAll("_", "-")) {
    case "stop":
      return intl.formatMessage({ id: "modelTrajectory.finish.stop" });
    case "tool-call":
    case "tool-calls":
      return intl.formatMessage({ id: "modelTrajectory.finish.toolCalls" });
    case "length":
      return intl.formatMessage({ id: "modelTrajectory.finish.length" });
    case "content-filter":
      return intl.formatMessage({ id: "modelTrajectory.finish.contentFilter" });
    default:
      return reason;
  }
}
