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

user:
方案我暂时不看了，我要休息了，但是我理解magic context的清理和spec设计管联性不大，这部分也是工作量最大的，你可以按照我们前面讨论的思路派遣异步子智能体进行拆解。并设置sleep terminal定时通知自己检查子agnet执行情况

assistant:
按包归属把清理拆成三条互不重叠的线并行派出后台子智能体：core/contracts/adapters；bootstrap/cli/整包删除/打包脚本/锁文件/根 package.json；shared/services/ui（含把 magic-context-tag.ts 改名为 legacy-section-tag.ts）。另挂每 20 分钟一次的定时自查。三线全部完成后我做了收口并提交到 beta/context-compression（未推送、未合并）：bc406248 删除 474 个文件、约 12.1 万行；cee49ee8 新增零残留门禁 apps/zcode-cli/packages/bootstrap/scripts/test-legacy-context-tool-removed.mjs（全仓搜索 magic-context 标识与 ctx_* 工具名，白名单只有 docs/、CHANGELOG.md、第三方声明与脚本自身）并登记进根 test:v4-perf。门禁结果：根类型检查与代理侧五个包类型检查通过，lint 0 错误，架构检查 0 违规，格式与行尾干净，中英文案各 5854 键一致，保留下来的测试全部通过。

过程中的一次失误：收口时我为对比改动前后的 lint 告警执行了 git stash，把三条线的全部未提交成果存进了 stash，随后发现工作树是干净的；立刻 git stash pop 恢复并核对（474 个改动、362 个删除、新测试文件与改名都在），之后马上提交，成果未丢失。

未决与遗留：新的程序化压缩尚未实现（等用户确认 spec）；beta 分支当前没有任何上下文压缩，不能当日常版本用。旧实时端到端测试已重写为不依赖 magic-context 的 3 个用例（模型切换、编辑重发、子代理活读），丢掉了关于收尾等待与后台落定记账的断言。第三方声明与清单（THIRD-PARTY-NOTICES.md 仍含 ai-tokenizer、inventory.json 里被改 package.json 的输入哈希已过期）没有重新生成，因为生成脚本要调用这台机器上损坏的 pnpm，需在 pnpm 可用的环境里跑 node scripts/licenses.mjs notices。旧的"应用记忆"开关归零迁移移到了 settingService 的读取处，只记日志不再弹提示。真机验收未做。

user:
你清理后，有做过真机测试吗？你确定现在应用能跑起来不会报错？

assistant:
之前没做，只跑过类型检查、测试、门禁和桌面代理包的构建自检。随后补做了两层运行时验证，都通过：(1) 对构建出的 zcode.cjs 用协议直接冒烟——隔离目录 1.2 秒启动完成，列会话、建会话、读会话、读消息、读用量、读展示配置都正常，被删除的 RPC 返回 Method not found，错误输出为空；(2) 用数据目录完全隔离的桌面开发实例（独立的 home、应用名、APPDATA）走完首次引导进入主界面，设置页 12 个分区逐个点开都能渲染且没有上下文/记忆两个分区，输入 /ctx 提示没有匹配的命令，在 oh-my-zcode 工作区用 glm-5.4 发了一条消息，4 秒收到回复，会话落在隔离库里，主进程与宿主日志零错误。隔离有效性核对：真实 provider_config.json 哈希前后一致，真实会话库里没有冒烟会话，测试实例写的是临时副本的 setting.json。测试后已停掉全部进程、释放端口并删除含凭据副本的临时目录。

过程中的一个失误：验证"只设 ZCODE_HOME 是否足够"的那一次代理冒烟没有覆盖 USERPROFILE，代理因此打开了真实的会话库；核对后确认没有写入任何会话行（真实库里按标题查为零），但这次验证方式本身不该拿真实库做实验。隔离环境变量的完整写法已记入项目约束。
