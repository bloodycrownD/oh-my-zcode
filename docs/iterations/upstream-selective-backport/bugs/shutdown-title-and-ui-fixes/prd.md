---
date: 2027-01-01
dependency: iterations/upstream-selective-backport/prd.md
---

# shutdown-title-and-ui-fixes Bug PRD

## 现象描述

1. 会话运行时关闭后，标题生成等辅助模型请求仍在继续跑，关闭后仍占用模型并发起请求（上游 v3.17.1 修复，omz 未回合）。
2. 上传超过 20 MB 的内联图片，用户看到的提示是内部错误码 `oversized-inline-image-attachment`，而不是可读文案。
3. 生产构建把模型轨迹测试 Store 无条件挂到 `window.__zcodeModelTrajectoryStoreE2E`。
4. 进入插件商店页触发的后台自动刷新，与用户「添加来源」共用同一份忙碌态/错误态，添加来源的失败被吞掉或被刷新错误覆盖。

## 预期行为

1. 运行时关闭后不再发起标题请求；在途标题请求被中止。
2. 图片超限/缺内容显示本地化文案。
3. 测试 Store 仅在 E2E 显式开启（`VITE_ZCODE_E2E_STORE_BRIDGE=1`）时暴露。
4. 后台刷新失败不打断、不覆盖前台操作的错误；手动「检查更新」行为不变。

## 影响范围

CLI core 运行时（`agent-runtime.ts`、`session-title.ts`、`title-generation-sidecar.ts`）、工作流 actor 释放（`workflow-driver-quiescence.ts`）；UI 附件错误映射、`modelTrajectoryStore`、插件管理 store 与商店页。

## 验收标准

- `test:runtime-title-shutdown`（core）4 例通过。
- `composerAttachmentErrorMapping`、`e2eStoreBridge`、`pluginManagementBackgroundRefresh`（ui）共 9 例通过。
- 既有行为不变：前台插件操作的忙碌态与错误提示、图片超限的自动重试判定。

## 回归测试要点

- `beginShutdown` 重复调用幂等。
- 关闭导致的目标标题 reject 不写入兜底标题。
- 后台刷新不再占用 `operationId`，插件商店页不再因自动刷新显示骨架屏（可观察的行为变化，属预期）。
