// 阶段二对齐：恢复上游原生压缩后，桌面界面侧的压缩表现回归。
//
// 上游参照用例在 vitest 下（v4ConversationRowViewTimelineMarker / v4ConversationQueuePanel /
// chatLoading / zcodeTaskUsageFallback / v4PendingCommandRegistry / v4ConversationUserInputContent）。
// 本仓库测试基线是 node:test，这里复刻压缩相关断言，运行：
// node node_modules/tsx/dist/cli.mjs --tsconfig packages/ui/tsconfig.json --test packages/ui/test/contextCompressionUi.test.ts
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { QueueState, TimelineMarkerRow } from "@zcode/shared/zcode-protocol-v4";

// 组件模块会引入 plugin-icons/*.png 静态资源；tsx 在 node:test 下不处理图片扩展名，
// 这里像 Webpack/Vitest 一样把图片资源置为空 URL 模块，仅用于 SSR 断言。
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/\.(?:png|jpe?g|gif|webp|svg)(?:[?#].*)?$/u.test(specifier)) {
      return { shortCircuit: true, url: 'data:text/javascript,export default ""' };
    }
    return nextResolve(specifier, context);
  },
});

const { getContextCompressionCommand } = await import("@/chat-input-toolbar/contextUsage.js");
const { ZCodeIntlProvider } = await import("@/i18n/IntlProvider.js");
const { DEFAULT_CODE_PREVIEW_SETTINGS } = await import("@/lib/codePreviewSettings.js");
const { buildTaskContextUsageFromUsageUpdate } = await import("@/lib/zcodeTaskUsageFallback.js");
const { ConversationQueuePanel } = await import("@/v4/ConversationQueuePanel.js");
const { TooltipProvider } = await import("@/components/ui/tooltip.js");
const { ConversationRowView } = await import("@/v4/ConversationRowView.js");
const { ConversationUserInputContent } = await import("@/v4/ConversationUserInputContent.js");
const { hasChatLoadingBlockingActiveWork, shouldShowTurnChatLoading } =
  await import("@/v4/chatLoadingVisibility.js");
type ConversationRowRenderContext =
  import("@/v4/conversationRowContext.js").ConversationRowRenderContext;
const { pendingCommandReplayFor } = await import("@/v4/pendingCommandReplay.js");
const { parseV4VisibleSlashCommand } = await import("@/v4/slashCommands.js");

const context: ConversationRowRenderContext = {
  codePreviewSettings: DEFAULT_CODE_PREVIEW_SETTINGS,
  sessionId: "session-1",
  theme: "system",
  workspacePath: "/workspace",
};

function renderMarker(row: TimelineMarkerRow, locale: "en-US" | "zh-CN" = "zh-CN"): string {
  return renderToStaticMarkup(
    createElement(ZCodeIntlProvider, {
      initialLocale: locale,
      children: createElement(ConversationRowView, { context, row }),
    }),
  );
}

test("/compact（及别名 /compress）解析为 compact 维护命令，附件/上下文下不消费", () => {
  assert.deepEqual(parseV4VisibleSlashCommand("/compact"), {
    kind: "compact",
    displayText: "/compact",
  });
  assert.deepEqual(parseV4VisibleSlashCommand("/compact 保留架构决策"), {
    kind: "compact",
    displayText: "/compact 保留架构决策",
  });
  assert.deepEqual(parseV4VisibleSlashCommand("/compress"), {
    kind: "compact",
    displayText: "/compress",
  });
  assert.equal(parseV4VisibleSlashCommand("/compact", [{ ref: "artifact" }]), null);
  assert.equal(parseV4VisibleSlashCommand("/compact", [], { contextAttachmentCount: 1 }), null);
  assert.equal(getContextCompressionCommand("glm"), "/compact");
});

test("compact 命令经过 pending command 账本可重放（kind=input, type=compact）", () => {
  const replay = pendingCommandReplayFor({
    commandId: "command-1",
    type: "compact",
    payload: {},
    sessionId: "session-1",
  } as unknown as Parameters<typeof pendingCommandReplayFor>[0]);
  assert.deepEqual(replay, {
    kind: "input",
    type: "compact",
    payload: {},
  });
});

test("压缩轮次允许 used=0 清空 context usage；普通轮次仍保留上一正数", () => {
  assert.deepEqual(
    buildTaskContextUsageFromUsageUpdate({
      currentUsage: { used: 25_483, size: 200_000, cost: null },
      incomingUsage: { used: 0, size: 200_000, cost: null },
      latestUserPrompt: "/compact",
    }),
    { used: 0, size: 200_000, cost: null },
  );
  assert.deepEqual(
    buildTaskContextUsageFromUsageUpdate({
      currentUsage: { used: 25_483, size: 200_000, cost: null },
      incomingUsage: { used: 0, size: 200_000, cost: null },
      latestUserPrompt: "继续分析代码",
    }),
    { used: 25_483, size: 200_000, cost: null },
  );
});

test("compact 运行态阻塞 ChatLoading（activeWork 与 running marker 双通道）", () => {
  assert.equal(hasChatLoadingBlockingActiveWork([{ kind: "compact", startedAt: 1 }]), true);
  assert.equal(hasChatLoadingBlockingActiveWork([{ kind: "goalVerifier", startedAt: 1 }]), true);
  assert.equal(hasChatLoadingBlockingActiveWork([{ kind: "primaryTurn", startedAt: 1 }]), false);

  const compactMarker = {
    rowId: 1,
    turnId: "turn-1",
    createdAt: 1,
    createdAtSeq: 1,
    kind: "timelineMarker",
    marker: { type: "compact", origin: "manual", status: "running" },
  } as unknown as TimelineMarkerRow;
  assert.equal(
    shouldShowTurnChatLoading({
      blockedByActiveWork: false,
      blockedByInteraction: false,
      isLastTurn: true,
      isRunning: true,
      rows: [compactMarker],
    }),
    false,
  );
  assert.equal(
    shouldShowTurnChatLoading({
      blockedByActiveWork: false,
      blockedByInteraction: false,
      isLastTurn: true,
      isRunning: true,
      rows: [
        {
          ...compactMarker,
          marker: { type: "compact", origin: "manual", status: "success" },
        } as unknown as TimelineMarkerRow,
      ],
    }),
    true,
  );
});

test("ConversationRowView 对 compact marker 暴露类型/状态/来源属性并渲染本地化文案", () => {
  const html = renderMarker({
    rowId: 12,
    turnId: "turn-1",
    createdAt: 1_700_000_000_000,
    createdAtSeq: 1,
    kind: "timelineMarker",
    sourceCommandId: "command-compact-1",
    marker: {
      type: "compact",
      status: "success",
      origin: "manual",
    },
  } as TimelineMarkerRow);
  assert.ok(html.includes('data-row-kind="timelineMarker"'));
  assert.ok(html.includes('data-marker-type="compact"'));
  assert.ok(html.includes('data-status="success"'));
  assert.ok(html.includes('data-origin="manual"'));
  assert.ok(html.includes('data-source-command-id="command-compact-1"'));
  assert.ok(html.includes("上下文已压缩"));

  const autoHtml = renderMarker({
    rowId: 13,
    turnId: "turn-1",
    createdAt: 1_700_000_000_000,
    createdAtSeq: 2,
    kind: "timelineMarker",
    marker: { type: "compact", status: "success", origin: "auto" },
  } as TimelineMarkerRow);
  assert.ok(autoHtml.includes("上下文已自动压缩"));
  assert.ok(autoHtml.includes('data-origin="auto"'));
});

test("ConversationQueueRow 对 compact 排队项显示 /compact 与「立即」，且不提供编辑", () => {
  const queue = {
    autoDrain: true,
    items: [
      {
        queueItemId: "q-compact",
        kind: "compact",
        text: "/compact",
        sourceCommandId: "cmd-compact",
        clientId: "cli",
        attachments: [],
        delivery: { requested: "queue", admitted: "queue" },
        order: { admissionSeq: 1, queuePosition: 0 },
        steer: { state: "notRequested" },
        dispatch: { state: "queued" },
        admittedAt: 1,
      },
    ],
  } as unknown as QueueState;
  const html = renderToStaticMarkup(
    createElement(TooltipProvider, {
      children: createElement(ZCodeIntlProvider, {
        initialLocale: "zh-CN",
        children: createElement(ConversationQueuePanel, {
          queue,
          onDeleteItem: () => {},
          onEditItem: () => {},
          onSendNow: () => {},
        }),
      }),
    }),
  );
  assert.ok(html.includes("/compact"));
  assert.ok(html.includes("立即"));
  assert.equal(html.includes('aria-label="编辑"'), false);
});

test("ConversationUserInputContent 对 /compact 使用压缩图标且不当作 goal 命令回显", () => {
  const html = renderToStaticMarkup(
    createElement(ConversationUserInputContent, {
      text: "/compact 再 /review",
    }),
  );
  assert.ok(html.includes("lucide-scroll-text"));
  assert.equal(html.includes('data-v4-user-input-command="goal"'), false);
});
