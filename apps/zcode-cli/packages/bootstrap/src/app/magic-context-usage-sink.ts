import { SessionEventType, type ModelUsage, type SessionEventSink } from "@zcode/contracts";

/**
 * FORK（S24）：把 magic-context 的 usage recorder 挂进事件扇出。
 *
 * `model_complete` 是每个 runtime 主回合请求的 usage 落点，事件顶层的 `sessionId`
 * 标明它属于哪条会话：主会话是 `main_turn`，Agent 子代理是 `subagent`，workflow
 * actor 是 `workflow_child`。三者都是各自会话的真实上下文占用，必须按事件自带的
 * `sessionId` 分开记账——recorder 的 `record` 会用这个 id 写各自的 `session_meta`
 * 与内存占用表，不能再把子代理读数记到父会话上。其余 sidecar 调用（标题生成、
 * 压缩摘要、web 工具处理等）的 `querySource` 是另一套值，混进来会把占用占比算成
 * 「一个几百 token 的侧车请求」，所以这里只放行主回合来源。
 *
 * workflow_child 仍然结构性禁用四个 `ctx_*` 工具（见 `magic-context-tool-surface.ts`），
 * 但它的上下文压缩与 historian 通过这里的 `workflow_child` 主回合 usage 驱动。
 *
 * recorder 缺席（flag off，用户显式关掉）时**原样返回下游 sink**，不产生任何包装；
 * recorder 在场而下游没有 sink 时**仍然造一个**——headless CLI 根本没有下游 sink，
 * 而 usage 是 transform 的压力输入，不是可选的诊断。
 *
 * 抽成独立文件的理由与 `magic-context-absent-event.ts` 相同：它是纯事件整形，
 * 与装配流程的其余部分无关，留在 `create-app.ts`（上游文件）里纯属冲突面。
 */
const MAGIC_CONTEXT_MAIN_TURN_QUERY_SOURCES = new Set([
  "main_turn",
  "subagent",
  "workflow_child",
  "nested_workflow_child",
]);

export function composeMagicContextUsageSink(
  sink: SessionEventSink | undefined,
  recorder:
    | {
        record: (input: { at?: number; usage: ModelUsage; sessionId?: string }) => void;
      }
    | undefined,
): SessionEventSink | undefined {
  if (!recorder) return sink;
  return {
    async onSessionEvent(event) {
      try {
        const payload = event.payload as { querySource?: string; usage?: ModelUsage } | undefined;
        if (
          event.type === SessionEventType.ModelComplete &&
          payload?.querySource !== undefined &&
          MAGIC_CONTEXT_MAIN_TURN_QUERY_SOURCES.has(payload.querySource)
        ) {
          recorder.record({
            at: new Date(event.timestamp).getTime(),
            usage: payload.usage as ModelUsage,
            sessionId: event.sessionId,
          });
        }
      } catch {
        // 诊断面绝不能把一次已处理的事件变成一次失败投递。
      }
      return sink?.onSessionEvent(event);
    },
  };
}
