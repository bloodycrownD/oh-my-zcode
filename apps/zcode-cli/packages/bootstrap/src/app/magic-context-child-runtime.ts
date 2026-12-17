import type { AgentRuntimeDeps } from "@zcode/core";

/**
 * FORK（magic-context 子会话压缩）：workflow child 运行时的额外依赖装配位。
 *
 * 子代理 / workflow actor 都是独立会话，需要和主会话共用同一份 magic-context
 * transform 端口（打标、drop、historian 摘要、前缀裁剪按各自 sessionId 记账）。
 * 上游的 `script-workflow-child-runtime.ts` / `workflow-facade.ts` 只保留中性
 * `extraRuntimeDeps` 扩展位，具体端口名与该管的字段留在这个 fork 文件里——否则
 * 每改一个上游文件都要计入 MC 上游接触面（见 `test-mc-upstream-surface.mjs`）。
 *
 * 只透传 transform：四个 `ctx_*` 工具被 `magic-context-tool-surface.ts` 对
 * `workflow_child` 结构性禁用（它们在子会话里盖章对父界面不可见，`ctx_memory`
 * 还是跨会话持久写），提示词段若走主会话档会教模型调用它没有的工具；工具描述同理。
 */
export function magicContextWorkflowChildRuntimeDeps(
  turnTransform: AgentRuntimeDeps["magicContextTurnTransform"] | undefined,
): Partial<AgentRuntimeDeps> {
  return turnTransform === undefined ? {} : { magicContextTurnTransform: turnTransform };
}
