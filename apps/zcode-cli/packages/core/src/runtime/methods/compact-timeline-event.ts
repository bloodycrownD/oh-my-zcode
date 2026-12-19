import type {
  CompactTimelinePayload,
  SessionEvent,
  SessionEventType,
  TraceContext,
} from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";

/** 压缩时间线事件先落到会话 part（供冷恢复与界面分隔行），再追加为会话事件。 */
export async function persistCompactTimelineEvent(
  runtime: AgentRuntimeInternal,
  type: SessionEventType,
  payload: CompactTimelinePayload,
  traceContext: TraceContext,
  events: SessionEvent[],
): Promise<void> {
  await runtime.persistCompactTimeline(payload, traceContext);
  const event = runtime.createEvent(type, payload, traceContext);
  await runtime.appendEvent(event, traceContext);
  events.push(event);
}
