---
date: 2026-12-19 02:30
title: 程序化上下文压缩取代 magic-context：一次完成、beta 分支开发
keywords: 上下文压缩, magic-context 移除, ctx_memory, 压缩阈值, 初始阈值, History, 子代理, 工作流, beta
abstract: 用户决定移除 magic-context（含 ctx_memory、/ctx、设置面板、记忆管理页）并替换为纯程序化压缩：两个 token 阈值（压缩阈值、初始阈值），超压缩阈值先裁剪工具调用输入输出，仍超初始阈值再按完整回合截掉最早的旧消息，并在相应位置插入提示调用 History 恢复；保护最近若干轮不裁；子代理与工作流子运行时必须同样生效；不要多策略并存，一次完成，在 beta/context-compression 分支开发。三个只读探索代理已返回完整清单（钩子在 turn-loop 的单一转换口；代理侧与界面侧共三百余文件受影响；旧历史 9,522 条带 §N§ 标签；workflow actor 禁用 History）。spec 落盘 docs/iterations/context-compression/spec.md，待用户确认。
---

user:
进行下一个迭代，我想要移除magic context并替换为新的压缩策略——纯程序化压缩，有两个阈值，压缩阈值和初始阈值，大于压缩阈值则进行压缩，压缩方法是压缩工具调用的输入和输出，比如write工具隐藏content参数，read工具隐藏输出结果，最简单的方式就是对输入输出的参数进行超长截断。压缩后，如果仍然比初始阈值大，则进行二次截断直接截去尾部消息，保证剩下的消息在初始阈值之内。最后在最新和最后分别插入一条消息【消息被压缩，需要调用history工具恢复记忆】【消息被截断，更多消息请调用history恢复】……先不改代码，讨论下实现难度

assistant:
量了接线面后回答：能移除。对模型请求的全部影响只经过核心回合循环里的一个可选转换口（turn-loop.ts 的 runMagicContextTurnTransform），新策略放进同一个口即可，子代理和工作流子会话已透传；但防腐层只保护了 bootstrap，core/adapters/contracts 里的 magic-context 代码是直接写的，删除会形成永久的上游同步差异。提出七个待定规则（阈值口径、确定性重算、回合边界、提示消息角色、保护最近若干轮、占位带恢复指引、ctx_memory 会一起没掉）。

user:
阈值用什么衡量、什么时候触发：token，稍微超一些可接受……裁剪的粒度建议加一个"保护最近若干轮不裁"：可以；ctx_memory：全部移除；另外子agent 工作流agent都要使用这套压缩，我担心像之前没接magic context一样。你确定你能拆干净吧？因为还包含设置页面的magic context面板啥的

assistant:
做了全仓盘点：三百多个文件受影响（magic-context 包 175、bootstrap 63、core 40、界面 20、cli/adapters/contracts 25、services/shared/desktop 9），设置页分区、输入框上方用量面板、记忆管理页、首次引导的记忆开关、/ctx 命令都在其中。承诺把"拆干净"做成机械验收：全仓搜索零命中。指出 ctx_memory 的数据留在本机 magic-context.db、移除后不再被读取；建议新阈值占用现有设置分区位置。

user:
不要变成多策略，就要一次完成，可以维护一条beta分支。

assistant:
按 spec-generate 流程并行派出三个只读探索代理（核心钩子与用量数据；代理侧移除清单；界面与宿主侧移除清单），同步等待后汇总撰写 spec。探索得出的关键现状：转换口每个模型步都从原始历史重算，所以新压缩必须是确定性纯函数；上一轮 token 用量是在压缩后的请求上测得的，不能直接当触发依据（会来回抖动），要用原始历史的本地估算；条目没有回合标识，需按序列推导回合边界并保持工具调用与结果成对；提示消息需要登记为系统提醒来源；workflow actor 禁用 History，与"提示调用 History 恢复"冲突；旧历史有 9,522 条带标签的正文，剥离逻辑需保留并改名。
