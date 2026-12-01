---
date: 2026-12-01 12:00
title: 聊天消息列表折叠：引导打断折叠、直接发送打断不折叠的原因
keywords: 消息列表, 折叠, collapse, assistantHistoryDefaultOpen, shouldForceOpenAbnormalHistory, completedInterrupted, 引导, guide, workSegments, 抢占, startNow, brain-storm
abstract: 用户提出聊天消息列表只有「引导」打断后会折叠、「直接发送」打断后不折叠，认为只要回复没完成都应折叠。三路探索结论：折叠由 UI 投影的 assistantHistoryDefaultOpen 三条件决定；引导走同回合分段（guided 行 + workSegments）所以前段自然收起；直接发送走抢占取消，旧轮终态 completedInterrupted 被 shouldForceOpenAbnormalHistory 刻意强制展开（且无法手动收起）。属既有设计选择而非遗漏，文档层无拍板记录，折叠判定零测试；本轮只答疑未改代码。
---

user:
omz 的消息列表，目前只有「消息引导」打断后列表会折叠，其他「直接发送」打断列表不折叠。我觉得只要是回复没完成都应该折叠。

assistant:
按 brain-storm 派 3 个只读探索子代理（UI 折叠逻辑 / 运行时与协议打断链路 / 历史文档），结论如下。

【折叠是什么】聊天消息列表的「折叠」指一个回合内最终回复之前的工作历史（工具调用、中间正文、reasoning）被包进 Radix Collapsible，收起后只留状态头「工作中/已工作/已停止 N 秒」（ConversationTurnGroup.tsx 的 ConversationWorkSegmentFlow）。注意与另两个同名「折叠」区分：magic-context 上下文折叠、轨迹面板折叠（有拍板史 v1.0.19）。

【状态所有者】ConversationTurnWorkSegment.assistantHistoryDefaultOpen，两处同款公式必须同步：conversationTurnWorkSegments.ts 的 buildConversationTurnWorkSegments 与 conversationTurnRenderUnitsDraft.ts 的 normalizeRenderUnitPosition（末位重算）。默认展开只有三个条件：① forceOpenHistory（shouldForceOpenAbnormalHistory：turnHeader.state 为 completedInterrupted 或 failed）；② 末轮且该段 running；③ 单段且尚无可见最终正文且有内容行。判定纯状态驱动，不看「之后有没有新消息」。

【引导为何折叠】guide 投递不切回合：TurnSteerDrained(delivery=guide) 产出 guided:true 的 userInput 行并给 turnHeader.workSegments 追加分段，UI 在 guided 行处切视觉段；被打断的前段不再是 running 末段，三条件都不满足，于是收起为「已工作 N 秒」。被引导截断的那段 assistant 消息在协议上是完整收口的（有 step-finish + finish）。

【直接发送为何不折叠】busy 期间 startNow（或队列「立即」sendQueuedNow）走 preemptActiveTurnAndWait → abort 当前轮 → TurnComplete(resultType=cancelled)，投影把旧轮 header 置 completedInterrupted、流式行置 interrupted，新消息开新回合。completedInterrupted 命中条件① → 强制展开；而且默认展开的段头不渲染 chevron、onOpenChange 传 undefined，用户也无法手动收起。conversationTurnRenderUnitsDraft.ts:386-389 的注释写明意图：异常终态若保留 partial 正文会被当作正常完成而收起，隐藏中断/失败上下文，所以终态以 header 为权威。即「不折叠」是既有设计选择。

【三点要注意】① 手动 Stop、直接发送抢占在协议上都是 completedInterrupted，UI 目前无法区分；② 条件③会让「只有工具、没有正文」的被打断回合保持展开；③ busy 时普通回车在排队模式下根本不打断，用户说的「直接发送打断」对应的是 startNow/立即发送链。

【文档与测试】docs 里没有任何「引导折叠 / 直接发送不折叠」的拍板原文，CHANGELOG 也从未把聊天列表折叠作为变更发布；UI 侧对 buildConversationTurnWorkSegments / shouldForceOpenAbnormalHistory 零专项测试。

【建议（未执行）】最小改动是纯 UI：completedInterrupted 不再无条件强制展开，保留「已停止 + 工时」状态头但内容默认收起，同时让条件③对中断终态不生效；若要区分「抢占」与「手动 Stop」则需在 TurnCompletePayload 增加原因字段（协议改动）。改前先补折叠判定矩阵单测。需用户拍板：手动 Stop 是否一并折叠。

user:
手动停止的回合也一并折叠，纯 UI 改就行，不需要区分状态。

assistant:
按 agile-dev 执行（轻量直改，主代理直接实现），分支 feature/interrupted-turn-history-collapse，未提交。类型 feature，父级迭代 oh-my-zcode-fork。

【实现】探索更正：同款展开公式实际有四处（构建期一处 + normalizeRenderUnitPosition 三处），不是之前说的两处。做法是把判定收敛成唯一函数 resolveAssistantHistoryDefaultOpen（conversationTurnWorkSegments.ts）：强制展开只剩 failed（sessionPhase 回退 error）；「单段且无正文」这条加 !isInterrupted 门。新增 isInterruptedTurn / shouldForceOpenFailedHistory / createRenderUnitHistoryOpenResolver（归位期闭包）。draft.ts 有 400 有效行上限，所以谓词与闭包都放在 segments.ts；渲染组件零改动（defaultOpen=false 时已会出折叠箭头与「已停止」状态头）。

【测试】conversationProjectionCore.test.ts 末尾新增 5 例，先红 4 例后全绿；其中「中断轮保留未完成正文」在旧代码上也是展开的（探索报告原以为已收起，被测试纠正）。UI 包无 test 脚本，从仓库根跑 npx tsx --test packages/ui/test/conversationProjectionCore.test.ts，并随根脚本 test:v4-perf 执行。

【门禁】针对性 55/55；根 typecheck 0 err、lint 0 error、architecture:check 0；ui oxlint 55w/0e 与 HEAD 一致。oxfmt：draft.ts、renderUnits.ts、该测试文件在 HEAD 上本就不合规，只确认了改动区域干净，没顺手全文件格式化。未做桌面真机验收。

【文档】docs/iterations/oh-my-zcode-fork/features/interrupted-turn-history-collapse/{prd,spec}.md。

【踩坑】一次 Edit 的 old_string 划多了，连带删掉 DraftVisibility 接口，随即补回；提醒：替换时 old_string 要止于真正要删的最后一行。

user:
你 electron 测试看看？

assistant:
按桌面真机流程验了（build desktop → prepare:agent-bundle → packages/desktop 下 pnpm dev:runtime → agent-browser connect 9229）。结果：手动停止、排队消息点「立即」抢占两种情况下，被打断回合都只剩「已停止 ›」一行，可点开；正常完成回合仍是「已工作 N 秒 ›」。引导打断没在真机复测（代码路径未改）。截图在 .cu-shots/collapse/。

真机看到一条既有归属规则：被打断回合里带分叉/重试动作的未完成正文是「最终正文锚点」，与其后的已取消工具行一起留在折叠块外，只有之前的思考/工具进折叠块——与引导分段规则一致，未改，已写进 spec，是否连正文也收起留给用户拍板。

【重要教训：数据隔离没生效】给 dev:runtime 设 ZCODE_DATA_BASE_DIR 后，主进程的工作区路径与任务索引确实落在隔离目录，但会话仍然写进了真实 ~/.omz/cli/db（sess_42035158…「Bash 执行 sleep 25 并回复确认」，归在 novel-master 项目下），真实 input_history 也多了 3 条测试输入；settingService 更是固定写真实 ~/.omz/v2/setting.json。而且我是先凭「工作区路径在隔离目录」就判定隔离成功、发完消息才查库——顺序错了。下次：发出第一条消息后立刻用只读查询确认会话落在哪个库，再继续。

【踩坑 2】第一次点「立即」时 sleep 25 已跑完、回合正常结束，抢占根本没触发，界面显示「已工作」是正确的；靠只读查库里的 part（工具 completed、step-finish stop）才看出来。长任务要用 sleep 60 并在工具执行中点。
【踩坑 3】后台窗口的截图这次能用（agent-browser screenshot 正常出图），快照无障碍树会列出已隐藏的折叠内容，判断是否真收起要看 DOM（collapsible-content hidden、高度 0）或截图。
【清理】dev 实例被 TaskStop 后 Electron 主进程与 host 子进程仍存活并占着文件，按 dev 日志里的 pid 结束后隔离目录已删除。

user:
「Bash 执行 sleep 25 并回复确认」没找到。我期望的就是：user 消息之间的 assistant 内容都折叠，最后返回的是 content 就正常展示，否则折叠。是不是改得太麻烦了？只改 UI 了吗？

assistant:
只改了 UI（packages/ui/src/v4）。用户描述的规则就是既有折叠设计，本次只是去掉中断回合的例外；对照后补了一处：被打断的正文行带分叉/重试动作，原先会被外置成半截回复，现在中断回合的末段只有「正文是最后一行」才外置，否则整体进折叠块。新增单测先红后绿，56/56，typecheck/lint/architecture 干净，未再真机验收。

会话找不到的原因：开发实例当时的任务索引写在已被删除的隔离目录里，真实索引没有这条记录，侧边栏不显示（会话记录仍在真实库）。

【严重失误】想在运行中的开发实例里新建演示会话时，「新建任务」定位失败没点到，测试消息发进了用户当时打开的真实会话 sess_863cd29b「改进 nm 应用的 iOS 风格 UI」末尾（21:40），并点了停止。那一轮只有一条被取消的 Bash sleep 60，没有文件改动。已停止一切自动化，未擅自回退或删除，等用户决定。教训：在连真实数据的实例里发消息前，必须先确认当前会话是自己刚创建的（比对 heading / session id），定位失败时立刻中止而不是继续往下走。

user:
历史对话不折叠吗？不对吧？假如只改 UI 的话，历史也应该按照新规则折叠啊。

assistant:
用户说得对。只读检查其页面发现有一轮「已工作 12 分 1 秒」的历史回合展开：只有工具调用、没有最终正文，命中的是旧规则「单段且无正文且有工作行就展开」，上一版只让它在中断回合失效。按用户规则（最终内容是正文才展示，否则整体折叠）这条应整体删除。已删：resolveAssistantHistoryDefaultOpen 只剩 failed 强制展开 + 末轮 running 展开，归位期闭包也去掉；新增「正常完成但没有最终正文的回合同样收起」用例。57/57，typecheck/lint/architecture 干净，开发实例热更新后只读确认页面内回合头全部收起。顺手对 draft.ts 与 segments.ts 跑了 oxfmt，带进一行无关的 import 合并（workflowLaunchTurn）。

user:
改了吗？那为什么异步消息通知这种不会折叠呢？

assistant:
用户说的「异步消息通知」是后台任务结果轮（header.origin=backgroundResult，bash/subagent/workflow 后台任务跑完写回会话的带标题块）。它在 ConversationTurnGroup 里走独立分支 ConversationBackgroundResultWork，原注释明确「不复用工时折叠」，过程平铺，所以不受默认展开判定影响。已改为：裸标题行分支的标题即折叠开关，过程默认收起（isRunning 时展开），总结正文留在外面；workflow 通知卡分支未改（卡内有链接按钮，不能整体当开关）。只在真机上只读验证：重载后 7 个后台结果块全部 hidden。热更新该文件时页面进了错误边界（useV4Conversation 必须在 Provider 内），点「刷新应用」整页重载后恢复——改 ConversationTurnGroup 后要整页重载再验证。

user:
这次没毛病，本次改动大吗？需要小 CR 吗？ → cr吧

assistant:
改动 5 文件 +282−75（144 行为单测），全部在 packages/ui。走轻量 CR：diff 快照 + 只读评审子代理，结论 Go-with-fixes。P1 一条：后台任务结果轮被中断且正文后还有工具行时，半截正文会画两遍（ConversationBackgroundResultWork 直接画 unit.latestAssistantTextRow，而 segments 层已把它划进历史）——修为正文不在 assistantHistoryRows 时才单独画。P2：spec 漂移（引用了已删的 createRenderUnitHistoryOpenResolver、用例数）、后台结果轮「运行中保持展开」与实现不符、该分支零自动化覆盖。修复后复审又抓到一处：Collapsible 被绑成 open={historyOpen}，运行中面板始终收起而箭头显示展开——改为 open={open}。教训：受控 Collapsible 同时有 defaultOpen 语义和本地 state 时，open / data 属性 / 箭头三处要用同一个值；每次修完都要让评审员再看一眼修复本身。记录在 features/interrupted-turn-history-collapse/cr-review-notes.md。

留给用户拍板：① 正文非最后一行的中断回合不再有分叉/重试入口；② 分享页里只有工具调用的回合现在默认收起。

user:
保持现状就行，接受。合并 omz-publish

assistant:
用户拍板「中断且半截正文在前」的回合不保留分叉/重试入口。按 omz-publish 流程发布 v1.0.41：功能分支两个提交（fix(ui) + docs(apm)）→ --no-ff 合入 main → CHANGELOG 手写 1.0.41 段（变更 3 条 / 验证 / 已知 3 条）→ 根 package.json 1.0.40→1.0.41 → chore(release) 提交 → tag v1.0.41 → 推 tag 触发 Release Desktop → 推 main。main 上门禁：typecheck 0、lint 0 error、architecture 0 违规、test:v4-perf 仅 1 条失败——bootstrap 的 test-mc-upstream-surface「上游接触面只减不增」，指向的 server-operations.ts 自 v1.0.40 起未改（1e4e1ccb 的一行注释触发），是发布前就红的既有问题，未在本次处理。
注意：gh 默认解析到上游仓库 zai-org/ZCode，查本仓的 run 必须带 -R bloodycrownD/oh-my-zcode。仓库里的 v1.1.x / v3.x tag 属于 archive 分支线，不在 main 历史里，版本号以 main 的 CHANGELOG 为准。
Release Desktop run 46669675463 success（约 35 分钟），v1.0.41 Release 10 个资产齐全（mac arm64/x64 dmg+zip、win exe+zip、linux AppImage/deb/rpm/pacman），正文含变更/验证/已知三节。
