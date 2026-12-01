---
date: 2026-12-01
dependency: []
---

# interrupted-turn-history-collapse Feature PRD

## 背景与变更动机

聊天消息列表会把一个回合内「最终回复之前的过程内容」（工具调用、中间正文、reasoning）收进一个可展开块，收起后只留状态头（「工作中 / 已工作 / 已停止」）。

现状不一致：

- 「引导」打断正在进行的回合后，被打断的那段会收起；
- 「直接发送」（startNow、队列里的「立即发送」）打断后，被打断的旧回合保持全部展开，并且没有折叠箭头，用户也无法手动收起。

用户期望（2026-12-01 拍板）：**只要回复没完成就应该折叠**，手动停止的回合一并折叠，不需要区分中断原因。改动限定在 UI 层。

## 范围说明（相对原需求）

- 仅改变聊天消息列表（`ConversationTimeline` → `ConversationTurnGroup`）的过程历史默认展开规则。
- 不涉及：轨迹面板折叠、magic-context 上下文折叠、reasoning 行折叠、CLI 运行时与协议。
- 引导打断的既有折叠行为不变。

## 影响模块与接口

- `packages/ui/src/v4/conversationTurnWorkSegments.ts`、`conversationTurnRenderUnitsDraft.ts`：过程历史默认展开的判定。
- 无协议、持久化、服务层改动；冷恢复与实时链路共用同一判定。

## 验收标准

1. 回合终态为 `completedInterrupted`（直接发送抢占、手动停止）时，过程历史默认收起，状态头显示「已停止」，可点击展开。
2. 被中断回合只有工具调用、没有正文时，同样收起。
3. 被中断回合保留未完成正文时，同样收起。
4. 冷恢复尾窗缺少 `turnHeader`、`sessionPhase` 为 `completedInterrupted` 时收起。
5. 终态为 `failed`（或冷恢复 `sessionPhase` 为 `error`）的回合仍强制展开。
6. 引导多段回合的非末段仍默认收起；正在输出的末段仍默认展开。
7. 中断回合从末位变成非末位（之后追加新回合）后保持收起，增量缓存结果与全量重建一致。
8. 手动停止与直接发送抢占表现一致，均收起。

## 测试用例

见 `spec.md`「测试策略」。均为 `packages/ui/test/conversationProjectionCore.test.ts` 中的 node:test 用例，随根脚本 `test:v4-perf` 执行。
