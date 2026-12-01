# CR 评审记录（轻量，round 1 只读评审 + 修复）

对象：`feature/interrupted-turn-history-collapse` 工作树未提交改动（5 文件 +277−74，其中 144 行为新增单测）。
基线：`main` @ `42587752`（v1.0.40）。
diff 快照：`cache/cr-round1.diff`。
模式：单轮只读评审（子代理），must-fix 当轮修复，复审见文末。

## 结论

**Go-with-fixes → 修复后 Go。** P0 = 0，P1 = 1（已修），P2 = 4（3 条已修，1 条非本改动范围）。

## must_fix

| id | 级别 | 一句话 | 处理 |
| --- | --- | --- | --- |
| B-1 | P1 | 后台任务结果轮被中断且正文后仍有工具行时，半截正文既在折叠块里、又作为 `unit.latestAssistantTextRow` 单独画一份 | 已修：`ConversationBackgroundResultWork` 只在正文不在 `assistantHistoryRows` 时才单独渲染 |
| E-1 | P2 | 后台结果轮新分支零自动化覆盖 | 已登记为 spec 手工验收项；该文件依赖 `@/` 别名、UI 包无渲染测试设施，不强行补渲染测试 |
| F-1 | P2 | `spec.md` 与实现漂移（引用已不存在的 `createRenderUnitHistoryOpenResolver`、用例数 5 ≠ 7、缺一条用例行） | 已修 spec |
| F-2 | P2 | 「正在运行的后台任务保持展开」与实现不符：`useState(unit.isRunning)` 只是挂载初值，运行中可被手动收起，与主路径 running 段强制展开不对称 | 已修：运行中 `open` 恒 true、`onOpenChange` 置空、触发按钮 `disabled`，与主路径同语义；注释同步 |
| H-1 | P2 | 仓库根有未跟踪文件 `nul` | 非本改动产生（会话开始时已存在），未处理，待用户决定 |

## open_questions

1. **中断回合的分叉 / 重试入口。**（2026-12-01 用户拍板：保持现状，接受） 正文不是最后一行的中断回合（说了半句又调工具再被打断），半截正文进折叠块后行内动作被隐藏，轮尾操作栏又只认 `complete` 状态，该回合不再有任何分叉 / 重试入口。若要保留，需要在状态头上挂动作，属产品决策。
2. 运行中是否允许手动收起：已按「与主路径一致」处理：运行中的后台结果段强制展开、不可收起。
3. **分享页里只有工具调用、没有正文的回合**（未单独拍板，随本次规则一并生效，已写入 CHANGELOG「已知」）原先默认展开，现在收起为「已工作 N 秒 ›」。在本次规则范围内，但分享读者要多点一下，建议知会。

## 正面结论（评审逐一核实）

- 判定同源：构建期与归位期三处调用 `resolveAssistantHistoryDefaultOpen` 的输入逐项等价；unit 级旗标与末段覆写数学等价；幂等短路仍比较 `isLastTurn`，末位变化必然触发更新。
- 无缓存陈旧风险：新公式输入只有 header、`sessionPhase`（已在缓存键内）、`isLastTurn`、由行派生的 `isRunning`。
- 「有历史行却没有状态头、内容收起后无法展开」当前不可达：`assistantHistoryRows ⊆ segmentFlowRows`，而 `resolveConversationTurnWorkStatus` 的 `hasWork` 含 `workRows.length > 0`；`controlOnly` 轮经 workflow 启动过滤后不产生历史行。已补一条不变量断言钉住「历史行非空 ⇒ workStatus 存在」。
- `interruptedTail` 只作用于末段，引导多段非末段不受影响；正文确为最后一行时仍外置并保留分叉 / 重试。
- 后台结果轮的 React 结构：两个 `historyBlock` 位于互斥分支，无重复挂载；`CollapsibleTrigger asChild` 包 button 与既有 `AssistantHistoryStatus` 同构；行序与改动前一致。
- `TID_CHAT_BACKGROUND_RESULT_TITLE` 全仓无 e2e / 桌面脚本引用，落点由 div 变 span 无破坏面。
- 7 个新用例真实执行；把实现回退到 HEAD 公式会使用例 1、2、4（中断部分）、5、6、7 失败，非空断言。

## 最可疑的三处（评审原话要点）

1. `ConversationBackgroundResultWork` × `interruptedTail`（即 B-1）。
2. 后台轮 running 展开语义三件事共用一个初值（即 F-2）。
3. `shouldShowHistoryStatus = workStatus !== undefined` 这道门在「收起成为默认」后承载内容可达性，靠 `hasWork` 隐式保证（已补不变量断言）。

## 复审（同一评审员，只读）

| 点 | 结论 | 说明 |
| --- | --- | --- |
| B-1 修复 | 通过 | `includes` 依赖引用相等，已核实同一 unit 内 `orderedRows` 与 `assistantWorkRows` 持有同一 row 对象、派生全是 filter/slice，无同 rowId 不同对象 |
| F-2 修复 | 首次不通过 → 已修 | 首版把 `Collapsible` 绑成了 `open={historyOpen}`，运行中面板会始终收起而箭头却显示展开；已改为 `open={open}`。`disabled` 的副作用（退出 tab 序）可接受，主路径为可聚焦 no-op，差异轻微 |
| 不变量断言 | 通过 | 「历史行非空 ⇒ workStatus 存在」对应折叠头可达性 |
| spec 订正 | 通过 | 另订正验证记录里「55 个用例」→ 57 |

最终门禁：单测 57/57；`pnpm typecheck` 0 错误；`packages/ui` oxlint 55 警告 / 0 error（与 HEAD 基线一致）；`pnpm architecture:check --changed` 0 违规；oxfmt 改动文件 0 不合规。
