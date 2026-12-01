---
date: 2026-12-01
agile_trace: true
---

# interrupted-turn-history-collapse 实现规格（SPEC）

## 方案摘要

过程历史是否默认展开由 `assistantHistoryDefaultOpen` 决定。旧规则里「回合终态为 `completedInterrupted` 或 `failed`」会强制展开，且这条公式在构建期与末位归位期共重复了四次。本次：

1. 强制展开只保留 `failed`（冷恢复回退 `sessionPhase === "error"`）；`completedInterrupted` 不再强制展开。
2. 删除「单段且无可见正文且有工作行则默认展开」这条条件：用户规则是「最终内容是正文才展示，否则整体折叠」，只有工具调用的回合（不论是否末轮、是否中断）都应收起。
3. 四处重复公式收敛为唯一判定函数，构建期与归位期同源；判定只剩三个输入（timelineOnly / forceOpenHistory / isLastTurn+isRunning）。
4. 中断回合的末段只有「正文是最后一行」才外置最终正文（`buildConversationTurnWorkSegments` 的 `visibleAssistantTextRow`）。

状态所有者不变：仍是投影层计算出的 `ConversationTurnWorkSegment.assistantHistoryDefaultOpen` 与 unit 级同名字段；组件内的 `historyOpen` 只是跟随者。渲染组件无需改动——`assistantHistoryDefaultOpen` 为 false 时，`ConversationWorkSegmentFlow` 已经会渲染折叠箭头并允许点击展开，状态头对 `interrupted` 显示「已停止」。

## 变更点清单

- `packages/ui/src/v4/conversationTurnWorkSegments.ts`
  - 新增 `isInterruptedTurn(header, sessionPhase)`：中断终态谓词，抢占与手动停止同形。
  - 新增 `shouldForceOpenFailedHistory(header, sessionPhase)`：仅 `failed` / `error` 为真。
  - 新增 `resolveAssistantHistoryDefaultOpen(...)`：默认展开的唯一判定函数。
  - 判定只剩三个输入，归位期直接调用 `resolveAssistantHistoryDefaultOpen`，无需再包一层。
  - `buildConversationTurnWorkSegments` 改为调用 `resolveAssistantHistoryDefaultOpen`。
  - `buildConversationTurnWorkSegments` 的 `visibleAssistantTextRow`：中断回合的末段只有「正文是最后一行」才算有最终内容。此前被打断的正文行带分叉/重试动作，会按 action 锚点被外置成半截回复，其后的已取消工具行也留在折叠块外；现在一并进折叠块。
- `packages/ui/src/v4/conversationTurnRenderUnitsDraft.ts`
  - `materializeDraftUnit`：`isInterrupted` 与 `forceOpenHistory` 改用上述谓词；注释按新规则更新。
  - `normalizeRenderUnitPosition`：unit 级、无 `workSegments` 兜底、末段覆写三处改为调用 `resolveAssistantHistoryDefaultOpen`（文件内一个只绑定 timelineOnly / forceOpenHistory / isLastTurn 的 `resolve` 闭包）。
  - 原 `shouldForceOpenAbnormalHistory` 移除（仅本文件内部使用）。
- `packages/ui/src/v4/conversationTurnRenderUnits.ts`：缓存键注释同步改名。
- `packages/ui/src/v4/ConversationTurnGroup.tsx`：后台任务结果轮（`header.origin === "backgroundResult"`，bash / subagent 来源、渲染裸标题行的分支）的过程默认收起，标题行即折叠开关；运行中的段与主路径一致强制展开、不可收起，挂载时默认收起。已划入过程历史的正文（中断且其后仍有工具行）不再单独再画一份（CR B-1）。总结正文与其后的 following 行不变。workflow 通知卡分支（`WorkflowNotificationToolRow`）未改：卡片内含可点击链接，不能整体作为折叠开关。
- `packages/ui/test/conversationProjectionCore.test.ts`：新增 7 个用例。

## 详细改动说明

### 默认展开判定

```
timelineOnly                       → false
forceOpenHistory（failed / error）  → true
isLastTurn 且该段 running           → true
其余                                → false
```

中断回合与「只有工具调用、没有正文」的回合都落在「其余」，一律收起；最终正文由分段层外置，不在折叠块内。`failed` 回合仍强制展开，行为不变。

### 归位期与幂等短路

`normalizeRenderUnitPosition` 末尾用三个字段的相等性决定是否复用缓存对象。归位判定与构建期共用同一函数后，「归位后无变化即复用」的语义不依赖两份公式手工同步。

### 影响面确认

- `isInterrupted` 的其它消费点（turn 级与末段 `workStatus.state === "interrupted"`）不读展开态，不受影响。
- `isRunning` 与 `isInterrupted` 互斥（终态 header 的 `resolveTurnRunning` 必为 false），「末轮 running」与中断分支无交叉。
- 缓存键不变：判定输入仍只有 header 与 sessionPhase。
- 被中断的引导多段回合：所有段都收起（旧规则是全部强制展开）。

## 测试策略

运行：`npx tsx --test packages/ui/test/conversationProjectionCore.test.ts`（仓库根）。最初 5 个用例中 4 个在实现前失败；后续两条规则补充各新增 1 个用例，均先红后绿（「只有工具调用的回合收起」一条因夹具状态写错先失败一次后转绿），实现后 57/57 通过。

### 测试用例

| 用例 | 断言 |
|---|---|
| 中断终态的工具轮过程历史默认收起 | 末段与 unit 的 `assistantHistoryDefaultOpen === false`，`workStatus.state === "interrupted"` |
| 中断终态保留了未完成正文时同样收起 | 末段与 unit 均为 false |
| failed 终态仍然强制展开过程历史 | 末段为 true |
| 冷恢复尾窗缺 turnHeader | `completedInterrupted` 收起；`error` 展开 |
| 正常完成但没有最终正文的回合同样收起 | 末轮与非末轮的 `assistantHistoryDefaultOpen === false`，增量 ≡ 全量 |
| 中断轮失去末位后保持收起（增量 ≡ 全量） | 追加新回合后中断轮 `isLastTurn === false` 且仍收起；增量结果与全量 `deepStrictEqual` |
| 中断轮末尾是工具调用时，其前的半截正文也进折叠块 | `assistantHistoryRows` 为 `[正文, 工具]`，`assistantFollowingRows` 为空，默认收起；历史行非空 ⇒ `workStatus` 存在 |

既有「增量 ≡ 全量」等价性用例继续覆盖构建期与归位期的一致性。

## 验证记录

- 针对性测试：`conversationProjectionCore.test.ts` + `conversationTurnRenderUnits.test.ts` 共 57 个用例全部通过。
- `pnpm typecheck`：0 错误。
- `pnpm lint`：0 error。
- `pnpm architecture:check --changed`：0 违规。
- `packages/ui` 内 `oxlint`：55 警告 / 0 error，与 HEAD 基线一致。
- 桌面真机验收（2026-12-01，Electron dev 实例，GLM-5.3，截图见 `.cu-shots/collapse/`）：
  - 手动停止：状态头「已停止」带折叠箭头、默认收起，点开可见思考行，再点可收起。
  - 排队消息点「立即」抢占：被打断的回合只剩「已停止 ›」，新回合正常。
  - 正常完成的回合仍为「已工作 N 秒 ›」，未受影响。
  - 引导打断未在真机复测（该路径代码未改，由既有行为与单测保证）。
  - 后台任务结果轮：开发实例重载后只读确认页面内 7 个后台结果块的过程全部处于隐藏状态、标题行为开关；运行中强制展开与「中断后台轮不重复画正文」两条仅有代码评审与 typecheck，未在真机复现。该分支所在文件依赖 `@/` 别名且 UI 包无 React 渲染测试设施，登记为手工验收项。
- 规则补充（2026-12-01 用户明确期望「最后返回的内容是正文才正常展示，否则整体折叠」）：真机首轮验收发现被打断回合里带「分叉 / 重试」动作的半截正文会与其后的已取消工具行留在折叠块外，已按上述补充修正，仅单测覆盖（新增用例「中断轮末尾是工具调用时，其前的半截正文也进折叠块」），未再做真机验收。正文确为最后一行的中断回合，正文仍正常展示。
- 真机测试注意：普通回车在当前配置下是入队（出现「立即 / 引导」按钮），不抢占；抢占要点「立即」。

## 风险与回滚方案

- 行为变更：手动停止的回合现在也会收起（用户已拍板）。中断线索不会丢失，状态头仍显示「已停止」且可展开。
- 被中断的引导多段回合从「全部展开」变为「全部收起」。
- 回滚：revert 本次提交即可，无数据迁移、无协议变更。

## 已知与取舍（用户拍板）

- 正文非最后一行的中断回合（先说了半句又调工具再被打断）没有分叉 / 重试入口：用户 2026-12-01 拍板保持现状。
- 分享页里只有工具调用、没有正文的回合随本次规则一并默认收起。
- 工作流结束的通知卡不折叠：卡片自带可点击链接，不能整体作为折叠开关。
