---
date: 2027-01-01
agile_trace: true
---

# shutdown-title-and-ui-fixes 实现规格（SPEC）

## 根因 / 方案摘要

| #   | 根因                                                                       | 方案                                                                                                  |
| --- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| 1   | `beginShutdown()` 只置布尔标志；标题 sidecar 只挂超时信号                  | 运行时持有 `AbortController`，`beginShutdown` 时 abort 得到 `shutdownSignal`；标题判定与 sidecar 接入 |
| 2   | `useComposerAttachments.ts` 的错误映射只有 Video/Pdf 分支                  | 补图片超限与缺内容两个分支，locale key 已存在                                                         |
| 3   | `modelTrajectoryStore.ts` 用 `typeof window` 直接挂全局                    | 改用既有门禁 `shouldExposeE2EStoreBridge()`                                                           |
| 4   | `runWorkspaceOperation` 对后台刷新与前台操作写同一份 `operationId`/`error` | 增加 `background` 选项：后台不抢忙碌态、不写错误；`updateMarketplace` 透传                            |

## 变更点清单

- `apps/zcode-cli/packages/core/src/runtime/agent-runtime.ts`：`shutdownController`、`shutdownSignal` getter；`beginShutdown` 中 `abort(new Error("Session runtime closed"))`。
- `apps/zcode-cli/packages/core/src/runtime/internal.ts`：`AgentRuntimeInternal.shutdownSignal`。
- `apps/zcode-cli/packages/core/src/runtime/methods/session-title.ts`：`shouldAttemptSessionTitleGeneration` 在 `shuttingDown` 时返回 false；catch 分支在关闭中不落兜底目标标题。
- `apps/zcode-cli/packages/core/src/runtime/methods/title-generation-sidecar.ts`：`AbortSignal.any([shutdownSignal, timeout])` + `throwIfAborted()`。
- `apps/zcode-cli/packages/bootstrap/src/app/workflow-driver-quiescence.ts`：释放 actor 会话时立即 `beginShutdown()`。
- `packages/ui/src/v4/composer/useComposerAttachments.ts`：图片错误映射。
- `packages/ui/src/store/modelTrajectoryStore.ts`：门禁。
- `packages/ui/src/store/pluginManagementStoreLoading.ts`、`pluginManagementStore.ts`、`packages/ui/src/settings/PluginStorePage.tsx`：`background` 选项与 `reportErrors` 透传。
- 根 `package.json`：新用例登记进 `test:v4-perf`。

## 状态所有者与事件顺序（#1）

```text
beginShutdown()                          标题 sidecar
  │ shuttingDown = true                    │
  └─ shutdownController.abort ────────────▶│ throwIfAborted → reject（不发请求）
                                           │ 在途 generateText 收到 aborted signal
shouldAttemptSessionTitleGeneration        │
  └─ shuttingDown → false（不再新发起）     │
```

`shutdownSignal` 的唯一所有者是 runtime 实例；只读，无第二条写入路径。

## 测试策略

### 测试用例

- `apps/zcode-cli/packages/core/scripts/test-runtime-title-shutdown-abort.mjs`：关闭判定、abort 幂等、先 abort 后调用 0 次模型请求、在途中止。
- `packages/ui/test/composerAttachmentErrorMapping.test.ts`：映射分支与 locale 占位符的源码形状。
- `packages/ui/test/e2eStoreBridge.test.ts`：门禁函数在有/无 `window`、env 开/关下的取值；store 使用门禁。
- `packages/ui/test/pluginManagementBackgroundRefresh.test.ts`：后台操作不改 `operationId`/`error`；前台行为不变。

## 风险与回滚方案

- 关闭导致的标题 reject 若有调用方按 `AbortError` 判断，会当成普通失败；已核查普通标题路径只记日志。
- 插件商店自动刷新变为静默，失败后 10 分钟内不再自动重试（节流占位）。
- 回滚：逐提交 revert（`4c8dc02f`、`c2e53c2f`、`bad3780a`、`f6d67517`）。
