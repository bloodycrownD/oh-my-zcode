---
date: 2026-12-20 12:00
title: 程序化上下文压缩取代 magic-context：五级流程与 AGENT 总结
keywords: 上下文压缩, magic-context 移除, AGENT 总结, 压缩阈值, 初始阈值, 保护区消息数, History 路径, 子代理, 工作流, beta
abstract: 上下文压缩已从移除 magic-context 演进到程序化两级压缩并多轮修订。2026-12-20 用户拍板五级流程：步骤1 工具字段截断+移除保护区外 reasoning；步骤2 成对移除保护区外工具调用/结果并合成 user 占位；步骤3 旧 user/assistant 文本按 1500 字符截断并附 History 路径；步骤4 新增可开关 AGENT 总结（默认聚合 10k token、无工具模型请求、可复用 git 41aff443^ 的摘要请求骨架），到达基线即停；步骤5 消息截断无条件兜底（无开关），保护区边缘接受略超。该需求为独立迭代，spec 落盘 docs/iterations/context-compression-v2/spec.md（前置 docs/iterations/context-compression/spec.md 保持原样），待用户确认。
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

user:
上游核心本来就没有压缩？上游不是有一个 compact命令吗？怎么会没有压缩？你知道zcode才是真源吧？

assistant:
我错了。我只查了本分支没看上游参照。核实结果：上游 ZCode 有完整原生压缩（微压缩、摘要式自动压缩、超长恢复、/compact 命令，核心约 3,700 行，带端到端测试），是本仓库在 2026-10-05 起引入 magic-context 的"压缩移除"系列提交（s26–s28）里删掉的。初版 spec"核心里没有原生压缩"的前提错误。量过恢复可行性：上游压缩代码 67 处内部引用指向的文件在本分支一个不缺，风险在接入点。建议先恢复再改造，用户同意。

user:
另外你看到上游了，我建议再对比一下，把magic context相关内容再清理看看，而且你看看changelog，有更改历史，我理解我们移除magic context 后，和原始zcode的区别就在于这些优化迭代，你觉得呢？

assistant:
按文件对比与更新日志统计后回答：大方向对，但有两处不成立——除了优化迭代，我们还少了上游原生压缩，并多留了不带 magic-context 名字的残留：core 的 sidecar-model-request.ts 及测试（归档器用的旁路模型请求，现已无调用方，上游没有）、adapters test-feature-flag.mjs 的 T-M10 两例（断言压缩开关被剥掉，与恢复冲突）、settingService 把记忆开关强制归零。后者牵出上游原生记忆功能（设置分区、后台提炼、注入上下文，默认关闭），与 magic-context 记忆板共用 memoryEnabled；本分支核心代码在但被按死、无界面入口。更新日志 1.0.4–1.0.46 共 37 版约 246 条，按关键词约 165 条是优化迭代、约 80 条是 magic-context 自身；另有一批"修复"其实在给 magic-context 擦屁股（图片透传 1.0.40、裁前缀 1.0.38/39、§N§ 剥离 1.0.27/30、分叉未选模型 1.0.37 等）。

user:
图片透传 也是magic context的bug，建议和上游对齐时一起
【上游的记忆设置分区】这是干嘛的？我记得这个是个可开启功能？主要我们有history工具后，这些就没什么大用了

assistant:
说明上游记忆功能是默认关闭的可选开关（后台提炼项目记忆并注入上下文，可在设置里浏览），与 History 的区别是提前消化好的结论 vs 按需查原文。建议不恢复，但把 settingService 的归零逻辑写成"本项目不启用上游记忆功能"的正式约定；与上游对齐时，凡改动理由只是 magic-context 的补丁一律取回上游版本，图片透传放第一批。

user:
可以，改spec吧，然后对齐，我理解现在仍然没有进行实际的压缩开发，还是做清理工作

assistant:
确认：到现在都是清理，压缩本身没写。spec 整体重写为三阶段：阶段一移除 magic-context（已完成，记录提交与验证）；阶段二与上游对齐（恢复上游原生压缩、取回被 magic-context 补丁改掉的上游代码、清理三处残留、记忆不恢复并写成正式约定、设停机点）；阶段三在原生压缩上做程序化改造（保留用户拍板的需求与带单位的阈值配置，持久化标记与现算截断的关系等设计点待阶段二后定稿）。

user:
子代理干活太慢了，不要分配这么大的任务

assistant:
停掉「取回被 magic-context 补丁」的大任务子智能体（它跑了不到两分钟、未改任何文件），改由主代理按版本标签逐个核对更新日志点名的修复：绝大多数补丁的文件已随 magic-context 包删除（图片透传 1.0.40、裁前缀 1.0.38/39、编辑重发 1.0.30、标签漂移），真正留在代码里的只有三处并已处理——续写分支取回上游写法（请求状态从 options.requestEntries 推进，超长恢复同样）、核心两处写入前剥标签取回上游、删除无使用者的分叉登记表（9a8884bc）。教训：核查类工作主代理自己做，子智能体只用于并行改大量文件。

user:
进行验证吧，验证完不要进入阶段3，我们先推送一个 release-clean分支，表示这是一个干净的维护版本

assistant:
隔离桌面实例验证通过：/compact 出现在命令菜单，执行后时间线出现「上下文已压缩」分隔行，刷新后仍在，压缩后可继续对话；会话库里写入 compaction part；真实配置哈希前后一致、真实会话库无测试会话；实例与进程已清理、临时 home 已删。静态检查全绿后提交 CHANGELOG Unreleased 段，推送 release-clean 分支。第三方声明生成因 pnpm EMFILE（UPSTREAM-SYNC.md 已知项）未做，留到发版前。

user:
可以执行第三阶段了，重写为我们的压缩思路。你还记得我们当初的方案吗？重述一下，分为UI操作和压缩逻辑（主动/自动）压缩范围（子智能体/工作流）

user:（纠正）现在不是有zcode原生压缩吗？你之前不是说我们复用原生的程序能力吗？只是移除了agent压缩？

user:（逐条拍板）保护区可配置且有 UI；初始阈值默认 30%、压缩阈值 65%；固定开销超初始阈值报「初始阈值过小 或 MCP 工具配置过多」；保留空闲触发电可配置；/compact 改成手动触发源

assistant:
阶段三实现完成并真机验收通过（beta/context-compression，提交 16c61c8f、41aff443、c41562fa、6243f67f、51d58718）。复用上游微压缩骨架：第一级 = 截断到上限并覆盖输入、按回合保护、写回运行历史；第二级 = 请求侧截掉最早回合、不写回；摘要式压缩路径整删；/compact = 手动触发 + 时间线分隔行；提示过长恢复 = 两次程序化重试。设置来源为桌面设置经运行时偏好链路（config.json 域未做）；用量面板只显示阈值、未显示压缩状态。隔离桌面实例验证：设置页读写与非法值拦截、6000 字符工具输出在 /compact 后被截短（模型如实回答只看到开头）、压缩后可继续对话。

user:
继续优化压缩流程：步骤1 工具压缩同时移除保护区外 reasoning；步骤2 不足 10% 则移除保护区外全部工具调用及结果并用 user 消息占位；步骤3 对保护区外 user/assistant 文本用 1500 字截断并附 History 路径；步骤4 增加 AGENT 总结开关与聚合 token 配置（如 10k 一批循环总结），截断保留为兜底且兜底不能有开关。

assistant:
确认新流程为五级递进：步骤1 工具截断+保护区外 reasoning 整块移除；步骤2 成对移除保护区外工具调用/结果并合成 user 占位；步骤3 旧 user/assistant 文本截到 1500 字符、附 History 路径、从老到新循环到基线；步骤4 可开关 AGENT 总结（默认关闭/聚合 10k、无工具模型请求、复用 git 41aff443^ 摘要请求骨架并裁剪）；步骤5 消息截断始终作为无开关兜底。2026-12-20 按 spec-generate 流程并行派 3 个只读探索代理，确认：现有配置 strict schema、运行条目缺 messageId、保护区两处口径不一致、CompactBoundary 可复用 `summarySource: "model"`。用户指出这是独立需求、不要合并进旧 spec；已将前置 docs/iterations/context-compression/spec.md 恢复原样，独立 spec 落盘 docs/iterations/context-compression-v2/spec.md，待用户确认。

user:
稍等，更改压缩流程是否同时对子agent/工作流生效？我们之前出好几次对子代理不生效的问题了

assistant:
已核对当前代码：五级流程放在 core 共享入口（microcompactIfNeeded / runProgrammaticCompaction）会覆盖所有 taskType；Agent 子代理经 resolveChildContextCompression 复制父 contextCompression（新平铺字段随 spread 继承，84d0cb08 修复仍在）；工作流 child 从 deps.runtimeConfig 展开继承，协议 strict schema/startup inherit 透传；但摘要模型必须经 createRuntimeModel 构造以保留子运行时 modelSelection 与动态工作流 actor 的 modelRequestAdmission，无 History 的 actor 走无 History/无路径文案。已把「子代理与工作流生效范围（强制）」、Step 23、T-V13（真实子运行时触发五级流程测试）补进 docs/iterations/context-compression-v2/spec.md。

