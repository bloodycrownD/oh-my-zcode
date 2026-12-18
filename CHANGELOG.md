## [1.0.44](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.43...v1.0.44) (2026-12-18)

常规设置新增默认会话模型与默认工作流模型，新建任务和动态工作流里的子代理可以分别预先指定默认模型。

### 新增

- **默认会话模型**：在「设置 → 常规」中选择新建任务默认使用的模型；不设置时仍自动使用第一个可用模型。
- **默认工作流模型**：在「设置 → 常规」中为动态工作流里的子代理指定默认模型；不设置时跟随当前会话模型。单次运行中显式指定的模型优先；选中的模型被删除或可用思考档位变化时自动回退到会话模型。
- 工具说明同步更新：创建、调整工作流以及查看可用模型时会说明当前的默认模型规则。

### 验证

- 自动化用例覆盖设置保存与清空、运行期配置同步、工作流模型优先级、思考档位补全与失效回退，以及设置页选择逻辑。
- 根类型检查、bootstrap 与 CLI 类型检查、架构检查、格式检查及相关回归测试全部通过。

## [1.0.43](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.42...v1.0.43) (2026-12-17)

修复子代理上下文压缩不生效：Agent 子代理此前只打标却不记自己的上下文用量，压缩清理不会触发；动态工作流里的子代理则完全没接上压缩。

### 修复

- **Agent 子代理的自动压缩恢复**：子代理此前拿不到自己的上下文占用读数，导致消息虽被标记但压缩和折叠不触发、上下文持续增长；现在每条子代理会话独立记录用量并按自己的窗口触发压缩与历史折叠。
- **动态工作流的子代理也接入自动压缩**：动态工作流里的各个执行子代理与普通子代理一样使用同一套上下文压缩，长任务的历史会被正常摘要与折叠；折叠类工具仍按既有设计在动态工作流中禁用，不影响自动压缩。

### 验证

- 新增 6 个自动化用例，覆盖主会话、Agent 子代理与动态工作流子代理的用量隔离、压缩调度绑定与子运行时接线；既有相关测试全部通过。
- Electron 真机：新建会话派发 Agent 子代理，子会话用量记录 26,454 tokens（2.65%）；再创建最小动态工作流，执行子代理用量记录 18,611 tokens（1.86%），打标与压缩链路均正常。

## [1.0.42](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.41...v1.0.42) (2026-12-16)

读取其他会话上下文改成了即时检索：不再先让模型总结、等上近一分钟，而是直接返回命中的原始消息片段，并支持按关键词翻页查看。

### 修复

- **读取其他会话上下文不再长时间无返回**：在长会话上，此前的读取会连续调用模型做摘要，耗时近一分钟且没有进度提示，中途停止就整次失败、什么也不返回；现在直接搜索并原样返回命中的原始消息，实测长会话只需几十毫秒。
- **可以按关键词或正则查找**：读取时填写的查询现在按空格分隔的关键词匹配（每个词都要出现，默认不区分大小写），也可以切换为正则匹配；返回内容带有消息序号、发送角色、消息编号与时间，便于核对原文。
- **结果太多可以继续翻页，也能直接看会话尾部**：一次没有读完时会给出继续读取的游标；也可以直接读取目标会话最近的原始消息，或从指定消息之前、之后接着读。
- **输出过长会被截断并提示续读方式**：避免一次把整个大段历史塞进当前会话的上下文。

### 验证

- 新增 12 个自动化用例，覆盖关键词与正则匹配、翻页游标、前后邻居消息、按消息前后定位、会话尾部读取、超长截断、会话不存在与读取失败等路径。
- 真实会话实测：近 2000 条消息的会话按关键词检索约 55 毫秒返回 3 条约 14.5K 字符；读取会话尾部约 21 毫秒。
- 桌面真机：在 Electron 客户端新建会话引用目标会话，模型成功调用读取工具，界面显示命中条数、续读游标与原始消息片段，过程历史和工具详情均可正常展开。

## [1.0.41](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.40...v1.0.41) (2026-12-01)

聊天消息列表的折叠规则统一成一条：每个回合只把最终正文留在外面，中间过程（思考、工具调用、半截文字）默认收起，点状态头可以展开。纯界面改动，不涉及数据与协议。

### 变更

- **没写完的回复默认收起**：被手动停止、或被新消息抢占而中断的回合，此前会把过程整段摊开而且没法收起；现在和其他历史回合一样收成一行「已停止」，点开可看过程。
- **只有工具调用、没有最终正文的回合也默认收起**：不论是不是最后一轮，统一收成「已工作 N 秒」。最终正文照常展示的回合不受影响。
- **后台任务结果默认收起**：后台命令、子代理任务跑完写回会话的那一段，过程收起、以标题行作为开关，总结正文照常展示；还在运行的后台任务保持展开。

### 验证

- 新增 7 个用例钉住折叠判定：中断回合收起、失败回合保持展开、冷恢复缺回合头、只有工具调用的回合、被打断的半截正文归属、回合从末轮变为历史轮时保持收起、增量结果与全量一致。
- 桌面真机：手动停止与「立即」抢占两种中断下，被打断的回合都收成「已停止」并可点开；正常完成的回合不受影响；含多个后台任务结果的长会话重载后相关块全部收起。
- 独立代码评审通过，评审发现的「被中断的后台任务结果里半截正文重复显示」已修复。

### 已知

- 被中断前先说了半句话、接着又去调工具的回合，那半句话会进折叠块，该回合不再提供分叉 / 重试入口。
- 分享页里只有工具调用、没有正文的回合同样默认收起。
- 工作流结束时的通知卡不折叠：卡片自带可点击链接，不能整体当作开关。

## [1.0.40](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.39...v1.0.40) (2026-11-29)

### 修复

- **用 Read 读到的图片和视频现在能真正送到模型眼前**：之前模型通过 Read 等工具读图，结果里只剩一行空文本，支持图片的模型也看不到图，只有用户在消息里附带的图片才能读到；现在工具结果里的图片、视频会原样保留并发给模型，被折叠清理后也只留下占位、不会残留。

### 验证

- 新增回归用例覆盖投影、还原、丢弃清理三条路径，以及一条不调模型的真实链路端到端测试（读图 → 带图上路 → 折叠后只剩占位）。
- 桌面真机：用 glm-5.4 通过 Read 读一张测试图，请求里工具结果带图片块，模型不借助任何图像分析工具直接描述出画面。

### 已知

- 升级前已经被折叠过的旧图片记录，回放时不会被清理附件，会继续随请求发送直到被媒体预算淘汰；占用一些 token，不丢数据。
- 智谱 GLM-5.3 通道会把内联图片转成托管文件并引导模型走图像分析工具，看起来像没读到图；判定是否送达请看请求体，或换 glm-5.4 验证。

## [1.0.39](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.38...v1.0.39) (2026-11-28)

### 修复

- **裁前缀只裁对话**：长会话裁剪前缀时，第一条对话消息之前的全部宿主内容都不再被裁——除 system prompt 外，还包括 skills 列表、当前日期、环境信息等附加上下文。此前这些内容随前缀一起消失，模型在长会话里看不到可用技能与环境（实测这部分约占请求的 5%）。这是宿主适配当初偏离上游契约留下的范围问题：上游的 system prompt 在消息数组之外，从不参与裁剪。
- 1.0.38「已知」里「裁前缀只豁免开头的 system prompt，附加上下文仍随前缀裁掉」一条随此解除。

### 验证

- 新增 T-S10（头部带附件行的会话，裁剪后 system 段与附件行都以同一引用保留）；fork-inherit 的裁前缀用例同步为「头部附件随请求发出」。`test:transform` 72 条全过。
- 真实库拷贝 e2e 在两个最长会话上 31/31，无退化。
- Electron 真机：对同一个长会话 fork 并发送，请求 727 条（1.0.38 为 725 条，多出的正是两条头部附件），输入 336K（1.0.38 为 331K），一次成功；工具调用与结果全部成对。

## [1.0.38](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.37...v1.0.38) (2026-11-27)

## [1.0.38](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.37...v1.0.38) (2026-11-27)

修三个长会话的上下文问题：发给模型的请求里没有 system prompt；续写时工具调用与结果不成对、被模型拒收；多次重启后取回的折叠原文错位。三项都只防止新的损坏，不改写存量库里已经错位的 tag。不需要迁移数据，各自可以单独回退。

### 修复

- **裁前缀时保留开头的 system prompt**：长会话的请求照常只发摘要头加最近一段原文，但 system prompt 不再被一起裁掉。五处切片点都做了豁免；裁剪点落在 system 段内部时放弃本次裁剪而不是发出坏请求。边界判定的连带修复：数组第一条仍是 system 行时，不再把摘要边界误判成「不存在」——这个误判会让超窗的请求被拒发。
- **续写不再把折叠后的条目重新交给整理**：模型输出被截断后继续生成时，下一次请求以整理前的原始历史为输入，而不是上一次折叠后的请求。此前会出现「有调用没结果 / 有结果没调用」，模型拒收；同时二次整理会把自洽的历史摘要当成越界而整本清掉。
- **重启后的折叠状态按整体平移找回**：长会话重启后，前缀长度一变，按位置命中的旧编号会落到别的消息上。现在先从数据里识别窗口整体平移了多少格，成立后每个条目按「位置减平移量」找回自己的编号和折叠状态；对不上的拿新编号。任何分支都不再覆盖已有的原文。识别不出平移时保持原有行为，编辑重发不受影响。
- `ctx_expand` 取回折叠原文时优先返回存下来的原文，不再按位置去当前消息里找。
- fork 出的子会话继承父会话的折叠状态时，裁剪量与父会话一致。

### 验证

- 新增回归用例：裁前缀保留 system（T-S1~T-S9）、续写输入（T-C1~T-C5）、平移找回（T-T1~T-T13）、fork 继承；既有 `test-transform.mjs` 里四条从未被执行的原文保护用例现在真正进入执行（打印的用例数等于实际执行数，71 条）。
- 真实数据 e2e（真实库只读拷贝）在两个最长的会话上全部断言通过：请求以 system prompt 起头，存量原文零改写（0/2354、0/1936，修复前同类数据一次平移改写 92 条），摘要块与账本完好。
- Electron 真机：对已用 337K 的长会话 fork 并发送首轮，请求 725 条、输入 331K、一次成功；system prompt 3 个块在位，120 对工具调用与结果全部成对，子会话账本完好。

### 已知

- 存量库里已经错位的 `tags.message_id` 与已被覆盖的 `source_contents` 不会自愈。magic-context trim-integrity 的三项修复都只防止新的损坏，不自动修复存量库里已经错位的 tag；是否做一次性修复脚本单独立项。
- 长会话的位置裁剪会从一对工具调用与结果中间切开。裁点按绝对位置取，落在调用与结果之间时请求里出现孤立调用或孤立结果；孤立调用会被模型拒收，而裁点在同一会话里每轮相同。既有行为，非本次引入，单独立项「裁剪边界的工具弧完整性」。
- 裁前缀只豁免开头的 system prompt。当天日期、skills 列表、用户环境信息等附加上下文仍随前缀裁掉，长会话里不可见，与修复前一致。

## [1.0.37](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.36...v1.0.37) (2026-11-26)

分叉（fork）出的会话现在会继承原会话的上下文折叠状态与历史摘要。此前分叉只复制消息，新会话第一轮把整段历史原文发出去：长会话分叉后上下文直接超出模型窗口，请求被拒，后台压缩也只能一点一点补救。**无 UI 变更、无 schema 迁移。**

### 修复

- **分叉出的会话不再丢掉上下文折叠与历史摘要**：分叉后的第一轮就按原会话的折叠状态发送——已折叠的内容交给历史摘要，只保留最近一段原文。实测一个约九千条消息的会话，分叉后首轮请求从 877 万字符降到约 60 万，与原会话自身相当。
- **折叠后的条目再次整理时不再误清历史摘要**：模型输出被截断或请求重试时会再次整理请求，此前可能把历史摘要当成越界整本清空；现在按会话的完整历史长度判断。
- 分叉会话里被折叠的内容同样可以取回原文。

### 验证

- 新增 `test-magic-context-fork-inherit.mjs` 9/9；既有 magic-context 脚本全绿（会话隔离 2、turn-transform 23、absent-event 4、historian 12）。
- 真实数据 e2e（真实库只读拷贝）在两个最长的会话上各 15/15；Electron 真机分叉并发送首轮，请求 722 条、一次成功。
- CLI turbo typecheck 27/27、根 `pnpm typecheck`、`pnpm lint` 0 errors、`pnpm architecture:check --changed` 0 violations。

### 已知

- 长会话裁掉前缀时会把系统提示词一并裁掉。既有行为，分叉会话与原会话一致，另行修复。
- 折叠后的请求在续写或重试时再次整理，可能出现工具调用与结果不成对而被模型拒收。既有问题，另行修复。
- 长会话多次重启后，取回的被折叠原文可能错位。既有问题，另行修复。
- 分叉出的会话在界面上未选中模型，需手动选择后才能发送。原因未查。

## [1.0.36](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.35...v1.0.36) (2026-11-18)

rewind 之后启动轮仍保留的 workflow run 收不到完成/升级通知：任务条目带着旧 `branchGeneration`，通知在入队与出队两处都被 stale-branch fence 静默丢弃（日志为 debug，表现为「完全不来」）。**无 UI 变更、无 schema 迁移。**

### 修复

- **rewind 后重盖任务代际**。`cancelRemovedBranchBackgroundTasks` 只停掉启动轮被裁的任务；启动轮保留的 run 会继续跑，但 registry 条目仍是旧代际。现在 rewind 提交后由 `rebaseRuntimeTasksOntoBranch` 把保留任务（含终态——通知可能还卡在队列里）重盖到新代际，被裁轮次的任务保持旧代际。
- **出队 fence 按任务当前代际判定**。`isStaleBranchRuntimeCommand` 对 `task-notification` 不再只看命令入队时的代际，覆盖「通知已入队、出队前又发生 rewind」的竞态。
- **丢弃不再静默**。入队处的 stale-branch 丢弃升到 info；出队处的 `task-notification` 丢弃升到 info，其余 mode 保持 debug。

### 验证

- 新增 `test-runtime-task-branch-rebase.mjs` 7/7：重盖（running / 终态）、fenced turn、无 turnId、已在新代际，以及出队 fence 的两个方向。
- `@zcode/core` build、CLI turbo typecheck 27/27、根 `pnpm typecheck`、`pnpm lint` 0 errors、`pnpm architecture:check --changed` 0 violations。

### 已知

- 未做真机 E2E：rewind 只能由用户触发，单测覆盖的是代际判定与重盖；现场验证信号为 `rewind.background_tasks.rebased` 与后续 `runtime_enqueued` / `batch_started`。
- 通知回合排队在前一个长回合之后造成的延迟（实测 14 分钟）不在本版范围。

## [1.0.35](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.34...v1.0.35) (2026-11-17)

Magic Context 的 historian 在长会话里连续失败、压缩停滞：sidecar 层丢掉 reasoning 内容，把「推理耗尽输出预算」误报成「模型没有输出」；同时缺省输出上限只有 8192，积压后 50K 输入的 chunk 根本写不完。**无 UI 变更、无 schema 迁移。**

### 修复

- **sidecar 保留 reasoning 并回传**。`runSidecarModelRequest` 此前对 `reasoning_start` / `reasoning_delta` / `reasoning_end` 只记 `sawDelta`、不累积内容，`sidecarStreamResult` 也不填 `reasoning`；`createZCodeSidecarModelCall` 同样只映射 `text`。推理模型把 8192 输出预算全部用于 thinking 时，historian 判定为 `!text && !reasoning` 的「Historian returned no assistant output.」，`historianReasoningBudgetDiagnostic` 永远走不到，重试只会重复同一次截断。现在 reasoning 文本随结果回传，`text` 为空且 `lengthCapped` 时给出「调大 `historian.maxTokens`」的明确诊断。
- **historian 缺省输出上限 8192 → 128K**。积压后单次 chunk 可达 146 条消息 / 50K 输入，8192 不足以写完 compartment XML（实测 12K 字符后截断，尾部缺 `<unprocessed_from>` 而 validation 失败）。缺省值仍按模型 `optionSpecs.maxOutputTokens.max` 夹紧，小输出模型不会被要求超过自己的上限；128K 是上限而非强制写满。

### 验证

- `test-sidecar-model-request.mjs` 7/7（新增 reasoning-only 用例：reasoning 随结果回传、`text` 为空）。
- `test-magic-context-historian.mjs` 12/12（新增 reasoning 透传 + `lengthCapped` 用例；缺省输出上限断言改为 128000）。
- `@zcode/magic-context test:historian` 18/18。
- CLI turbo typecheck 27/27、根 `pnpm typecheck` exit 0、`pnpm lint` 0 errors、`pnpm architecture:check --changed` 0 violations。

### 已知

- 本版不改 validation 的 repair 策略（`<unprocessed_from>` 强制补齐），也不改 historian 的 drain 预算阈值；128K 下先观察是否自然消失。

## [1.0.34](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.33...v1.0.34) (2026-11-06)

三条「早就该修、但只修在 1.1.x 线」的缺陷收回 1.0.x：会话里看不到 MCP 工具、MCP 断连后该会话永久失效、异步消息回合结束后排队命令不弹。**无 UI 变更、无 schema 迁移。**

### 修复

- **会话里看不到 MCP 工具（启动快照不完整）**。会话启动只等 15s（`MCP_SESSION_OAUTH_AUTHORIZATION_TIMEOUT_MS`），授权类 server 常驻 `connecting`，`connectConfiguredServers` 于是带着 `tools: []` 返回；`initializeMcp` 按这份空快照注册 0 个工具后把一次性门闩 `mcpToolsRegistered` 置 true，此后每回合都在第一行 return——server 后来连上了也没有任何路径注册，只有重开会话能恢复。现在注册后判断快照是否仍不完整（有 server 停在 connecting 或压根没拿到状态），是则置待补注册，在下一回合边界补一次（`settleMcpTools`：只重读 status/listTools，不重连），且**只增不减**——半连接快照不能当权威集合反注册已注册的工具。
- **MCP server 断连后该会话永久失效**（回移 1.1.x `3ef91590`）。① 此前只有 `disconnected` 会在调用前重连，重连失败一次落到 `failed` 就永久死亡，没有任何自动/手动路径再试；现在 `failed` 也重连，配 1s→30s 指数退避，连上清零。② SDK 的 `client.onclose` 只在显式 close 时派发，HTTP/SSE 断流只走 `transport.onerror`——不挂它状态会一直停在 `connected`，上面那条懒重连永远进不去；现在非 stdio 连接挂 `onerror` 并把状态翻成 `disconnected`。③ 设置页热刷新带 `revalidate`，连接池不再对已有 entry 直接返回那个早已 resolve（可能早已 failed）的 promise。④ 重连成功后工具面重新装配：1.0.x 没有 1.1.x 的 `toolListRevision`，改用 `serverName:status` 指纹，指纹变化（掉线/重连/停用）时补一次工具面 diff。
- **异步消息回合结束后排队命令不弹**（回移 1.1.x `1301dbb5`）。后台任务完成通知驱动的 turn 走 core 内部 `task-notification` runtime command，既不经过 v4 prompt 的 `afterLegacyStateMutation`，也不是 `onTargetCompleted`（后者只覆盖 canonical goal complete），于是队列里有命令却没有人重评。现在 gateway 在 TurnComplete/TurnError 投影提交后回调宿主 `onTurnSettled`，接到既有的 `autoDrainV4QueueIfReady`（detached、幂等；core 仍 busy 时 gate 自己排重试）；hydration 回放的旧终态事件跳过。

### 验证

- **真子进程 E2E** `test-mcp-live-recovery.mjs`（真 MCP stdio 协议 + 真 adapter，非假 transport）：两条用例在 **v1.0.33 原状上实跑全红**，打上本版改动后 2/2 绿；单独退回上一提交时 E1 仍绿、E2 红，说明「启动快照」与「failed 重连」两条链路各自独立成立。
- `test-mcp-tool-surface-settle.mjs` 6/6：启动快照不完整 → 下一回合补注册、完整快照不触发、半连接不误删、长期 connecting 有上限、热刷新仍 replace、掉线重连后重装配。
- `test-v4-turn-settled-autodrain.mjs` 3/3：TurnComplete/TurnError 回调、TurnStart 不回调。
- `tsc -b contracts/shared-types/core/adapters/bootstrap`：0 新增错误（既有错误与这些改动无关，改动前后条数一致）。

### 已知

- adapter 侧的失败退避**节奏**（1s→30s 翻倍）没有钉时间的用例：E2E 覆盖的是「failed 之后能重连成功」，不是退避间隔本身。
- 本版不含 1.1.x 的桌面 E2E 框架，UI 层未做脚本化验证。

## [1.0.33](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.32...v1.0.33) (2026-11-04)

冷开路径不再预载 2.2MB 的 claude tokenizer，打开会话窗口内少一次主线程同步编译。

### 性能

- **会话打开路径不再预载 tokenizer**（回移自 1.1.x `30803e4f`）。`preloadTokenizer()` 把 2.2MB 的 claude 词表交给 V8 同步编译，本机 1.0.32 实测 **1579.7ms**（上游记录 1586~1807ms）；编译期间占住主线程，同窗口到达的 host RPC 全部排队——这正是「打开会话后一段时间没反应」的直接来源。删掉后 tokenizer 退回既有懒加载语义：首个真正需要计数的 pass 才编译。

### 验证

- `preloadTokenizer` 的 import 与调用点均已移除（grep 0 命中）；`bootstrap` 包 `tsc -b` exit 0。
- Magic Context 会话隔离回归 `test-magic-context-session-isolation.mjs` 2/2 绿（本改动不触碰该路径，作为回归护栏保留）。

### 已知

- 本版**没有"冷开总时长下降多少"的实测差值**：tokenizer 预载发生在 agent 子进程内，而 1.0.x 缺少 agent 侧的事件循环停顿埋点（1.1.x 由 `fc1975cc` / `100019ec` / `870f6115` 三个提交补齐），且 agent 的 stdout/stderr 不进桌面日志。函数级耗时（1579.7ms）与上游记录吻合，判定为同一份成本。

## [1.0.32](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.31...v1.0.32) (2026-11-04)

Magic Context 的跨会话快照污染从根上修掉，并把此前只存在于 1.1.x 线的防腐层重构收回 1.0.x 基线。**无 UI 变更、无 schema 迁移。**

### 修复

- **子代理会话不再污染父会话的 compaction 账本**。一个 AgentRuntime 进程同时服务父会话与所有子代理，而 turn transform 的 runtime 快照（`currentSnapshot` / `currentRows`）与 provider 注册标记是实例级单例：子代理每跑一轮就把它覆盖掉，异步触发的父会话 historian 于是读到子代理的 entries（子代理数组必然更大），把 `mc<N>` 边界写进父会话的 compartments。父会话此后既解析不到自己的边界（前缀裁剪判为 `refused`），`/ctx-recomp` 也只会返回 0 条，长会话一旦超过上下文窗口就以 MC-H04 拒绝发送。现在快照、持久行、provider 注册三处都按 `sessionId` 隔离（`sessionSnapshots` / `sessionRows` / `registeredSessions`），持久行补齐改为非阻塞，避免把 store 延迟带进 turn 关键路径。
- **越界账本自愈**。新增 `healUnreachableCompartmentLedger`：当 compactions 的边界 ordinal 超出该会话自己的消息数（即账本是在另一套序号空间里写下的），在 turn 入口清空 compartments 并复位 `prior_boundary_ordinal`、清 M0/M1 缓存——这类账本可证明不自洽，原始消息不受影响。

### 内部

- 收回 18 个 Magic Context 防腐层重构（协议契约独立成文、工具面收进 `magic-context-tool-surface`、`ctx_*` 注册门、4 个 workspace RPC 抽出、usage sink 与加载门收进 assembly、`magic-context-file-config` 适配器、`ctxCommandDispatch`、预算摘要与互斥裁定、memory 词汇表）——这些提交本来就坐落于 v1.0.31 之上，本次 fast-forward 回 1.0.x 线。

### 验证

- 新增 `test-magic-context-session-isolation.mjs`（双会话快照隔离 + 越界自愈两条用例）：在修复前**两条均红**（父会话读到子代理 20 条而自身仅 5 条；越界账本 1 条残留），修复后全绿。
- 1.0.31 原有 Magic Context 三条门禁（turn transform / historian / lifecycle）保持绿，无回归。
- 全仓 `tsc -b` 12 个工程 exit 0；桌面 renderer 构建 exit 0。

### 已知

- 1.0.x 线不含 1.1.x 的桌面 E2E 框架（`packages/desktop/test/`），因此本轮真机验证为启动桌面实例人工确认，未做脚本化回归。
- 1.1.x 线另有 6 处修复属于升级引入（模型选择器空显示、配置不缓存、发送门禁、legacy resume 重复历史、agent 定义重读、manifest model-only 口径），1.0.31 基线不受影响，未回移。

## [1.0.31](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.30...v1.0.31) (2026-10-28)

编辑态的 skill / 文件胶囊不再退化成 markdown 字面量；同时落地 v1.0.30 之后的两条 P1 修复（Magic Context 派生 source、窗口化快照的全序量）。

### 修复

- **从消息或提示词队列重新编辑，胶囊不再消失**。两条恢复路径原本都走纯文本重建（每个段落塞一个 TextNode），markdown 字面量 `[$skill](path)` / `[@a.ts](./a.ts)` 原样留在编辑器里；唯一的 mention-aware 恢复只认 plugin。现在按 markdown 反解并重建真正的节点，覆盖 skill / 文件 / 目录 / 插件 / 会话 / 子代理 / 命令七类。节点原样保存 markdown，因此「不改字直接提交」的内容逐字节不变。
- **提示词历史回填（按 ↑）同样修好**。历史条目存的就是编辑器 markdown，原实现自己拼 TextNode，胶囊会二次退化；现在与恢复入口共用同一套重建。
- **Windows 绝对路径不再被当成 URL 协议**。`C:\Users\...\SKILL.md` 这类目标曾被 `^[a-zA-Z]…:` 误判成 scheme，导致 skill 整段退化成字面量；协议名现在要求至少两个字符（不存在单字母 scheme），盘符与 UNC 路径都能正确还原。
- **队列项正文显示胶囊**。队列行原先直接渲染原文，skill / 文件引用是字面量；现在复用消息气泡的同一套渲染器。
- **页内锚点与空目标不再被当成文件引用**。`[见上文](#commit-3)` 曾被还原成文件节点，可见文字会变成 `#commit-3`；`[x]()` 曾生成空值胶囊。链接分类现在收敛成单一入口，气泡层与编辑器层共用，避免两套判据漂移。
- **Magic Context 的 `source_contents` 恢复单一语义**（CR-1）。此前 heuristic 清理会把「剥离系统注入后的派生文本」写进 source，而 v1.0.30 的新判据把「source ≠ 入站」一律解释成 tag 已重新指向——于是带注入的消息在非 routine pass 会把注入放回 wire、每轮多写两次库、账务虚增。现在 source 始终存 pristine 原文，注入剥离改为每 pass 幂等重放（`replaySystemInjectionStrips`），与 caveman 压缩同构；顺带修掉「已 drop 的消息被 caveman 以压缩态写回 wire」的连带缺陷。**零 schema 改动**。
- **窗口化快照派生全序量**（CR-2）。facts 被 live ingest 作废后，快照曾用窗口长度冒充 `totalCount` / `firstRowId`（真机 5255 报成 ≤160），滚动条会缩水且 `hasOlderRows` 永久 false。现在在 `origin > 1` 且 facts 缺席时按 `rowIdOrigin` 派生，全量投影语义不变。

### 已知

- 消息气泡里手写的 markdown 外链（`[Google](https://…)`）仍按文件胶囊展示——这是气泡层的历史口径，要改需要先支持链接渲染（否则会显示成 markdown 字面量且复制丢 URL），本次不动；编辑态对同类外链已保持纯文本。
- 路径里含 `)` 的引用会在构造 markdown 时被截断（`escapeMarkdownDestination` 不转义括号）。往返仍逐字节成立，但编辑态可能出现假胶囊 + 尾部字面量；修它要改落库形态，需兼容旧数据。
- 白板引用与子代理同形（都是 `@名称`），恢复后一律显示为子代理胶囊；属既有编码歧义。

## [1.0.30](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.29...v1.0.30) (2026-10-27)

修复 v1.0.29 仍存在的「编辑消息后重发，模型读到的还是旧消息」。

### 修复

- **编辑重发不再被 Magic Context 回放旧正文**。Magic Context 给每条消息打 `§N§` 标签时，标签身份用的是**位置**（宿主投影的 `mc<序号>`），打标签前的原文存在 `source_contents[tagId]`，之后每个 pass 都优先用这份持久原文覆盖当前文本。编辑重发（rewind）会让同一位置换成另一条消息，标签身份却不变，于是新正文被缓存里的旧正文覆盖——界面上看就是「编辑后发出去的还是历史消息」。现在只有当持久原文与入站正文一致时才恢复缓存；不一致时以宿主 `messageHistory` 的正文为准并用 upsert 纠正缓存，同一轮内生效。历史会话里已经写错的缓存不需要迁移，下次打开会自动纠正。
- 回归：`magic-context` 的 `test:transform` 新增 b5（同一位置先 `123` 后 `789`，断言 wire 文本为 `§N§ 789`，并覆盖「内容不变时跨 pass 字节稳定」）。

### 已知

- 此前的修复方向（执行侧文本权威、队列抢跑）与本根因无关；相关 spec 的五条不变式仍成立，但不再作为本症状的修复依据（已在 spec 中登记根因修订）。

## [1.0.29](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.27...v1.0.29) (2026-10-27)

以 **v1.0.27 为基线**重新发版：v1.0.28 里合并的三条改造（编辑重发根治 / Magic Context 插件化 / 会话打开慢）全部不带入——其中「编辑重发」那条在真机上仍复现原症状，且引入了「排队命令不再自动发送」的确定性回归，因此整体放弃，只保留两项在真机上被证明有效的性能修复。

### 性能

- **重会话首次打开：文件变更摘要改为持久缓存**。冷开时为每轮重建文件变更摘要，要对每个 workspace checkpoint 读一次 artifact 并反序列化整份快照（真机约 7ms/条）。真机实测该项 70~1918ms，占 `mergeMs` 的 95%。现在先按 session 批量读缓存（<2ms），未命中的只现算最近 16 条（覆盖首屏尾部），其余不阻塞、后台补齐后落库（同会话单飞，避免与下一次冷开抢 I/O）。artifact 读取失败的批次不写负缓存，避免一次瞬时失败把该轮永久钉成「无变更」。实测该项降到 **0~36ms**。
- **只读打开不再等控制面同步**。`hostPrepareMs` 在真机上为 1241~1357ms，其中 1239~1775ms 是「交互偏好 + 动态工作流策略」两个 RPC 往返排队在会话运行时激活之后，而 `processManager.getClient` 只占 47~200ms。现在只读路径不等这两个同步（后台推进），写路径仍然等待，模型执行前偏好照旧必须追平。后台同步失败不再静默：按 workspace 计数并记 error，连续 2 次后退回等待语义。

### 已知

- 编辑消息后重发的「沿用旧文本」问题在本版**仍存在**（该修复不随本版发布，需要重新定位后单独处理）。

## [1.0.27](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.20...v1.0.27) (2026-10-25)

回滚到 v1.0.20 基线后，把「与上游同步无关、v1.0.20 本身就存在」的四条缺陷单独迁回。不含任何 v1.0.21+ 的新架构（虚拟项目 / 远程开发 / 设备管理 / 按设备设置均不涉及）。

### 修复

- **Magic Context 自标注 §N§ 不再上屏**：MC 要求模型每条回复以 `§N§ ` 打头，上游在持久化边界剥离，本仓移植时只搬了打标没搬剥离（`stripPersistedAssistantText` 零调用点）。现在落库前剥离（含中断落库路径 `cancelled-stream-persistence`），并在气泡正文、复制、会话列表预览、会话内搜索、CLI transcript 五处消费端剥离——历史里已带标记的消息也不再显示。用户消息与工具参数不剥离。
- **中断暂停队列后输入不再被吞**：暂停态下输入新消息会被「clear/keep」确认框分支吃掉（该分支历史上被误删了一行 `return;`，确认状态立刻被同函数尾部覆盖，输入被清空且没发出去）。现在补回 `return;`，并把 held 路由从 `choice` 改为 `enqueue`——暂停只停自动派发，追加的输入照常入队（用户拍板语义）；「立即发送」手动提升一条后自动恢复派发，暂停横幅随之消失。
- **崩溃遗留的「运行中」不再永久显示**：进程被强杀时任务索引最后写入停在 `status=running`，而 sessions-index 同步器刻意不回放历史终态，于是老会话永远显示运行中、点停止也停不下来（本地库实测 82 条任务里 15 条）。现在启动时做一次全量对账、打开项目时再按 workspace 对一次，把「已终态」的 running 收敛为 completed；同一事实的 `task_status` 列与 `meta_json.status` 两处一起写（读路径优先 meta_json，只改列不生效）。对账失败只记 warn，绝不阻断应用启动。
- **死链 MCP 不再拖住冷启动**：MCP 连接池没有聚合上限，单 server 要等到 `timeoutMs`（默认 30s）——不可达 endpoint 与首次 `npx` 拉包把 MCP startup 拖到 9.4s。现在单 server 连接最多等 4 秒，超时记为 failed（工具不注册），后台连接继续、日后连上自动恢复；`Promise.all` 不会整批失败。

### 已知限制

- MCP 连接上限未覆盖「设置页刷新」的 revalidate 重连分支，该路径仍可能被单个慢 server 拖到 30s。
- 启动对账会刷新被收敛任务的 `updated_at`，它们会出现在列表顶部。

## [1.0.20](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.19...v1.0.20) (2026-10-23)

### 修复

- **修复旧 CLI config.json 导入丢失输出上限**：导入 `~/.omz/cli/config.json` 旧格式时只迁移带 contextWindow 的模型且丢掉 maxOutputTokens——只设输出上限的模型被整段跳过，`limit.output`/`options.max_tokens`/顶层 `maxOutputTokens` 三种形态的取值也不落库。现在三种形态按优先级全部迁移（limit.output > options.max_tokens > 顶层），无 contextWindow 的纯输出上限模型不再被跳过（上游 v3.16.2 backport U1）。
- **修复 V4 迟到原始流覆盖已定稿工具输入**（行为变化）：`tool_call`（带完整 input）已定稿后，迟到的 `tool_input_delta` 与迟到 `tool_call` 不再覆盖已定稿的 input/inputText，工具名只由权威的 scheduled 事件落——此前断流恢复的二次投递可乱序覆盖工具配对卡「调用参数」格的数据源（上游 v3.16.2 backport U3）。
- **修复模型创建失败时已发送消息无终态**（行为变化）：Provider/Model 在 Registry 短暂缺失时，创建失败不再在 TurnStarted 之前直接夭折——已接纳输入先提升为 TurnStarted + 持久化用户消息，再以原始创建错误写 `model_creation` 终态；落库链失败只记 warn 不覆盖创建错误。重启后文本可恢复、桌面端可见错误（上游 v3.16.2 backport U4）。
- **加固 dynamic-workflows 提示词跨 provider 模型纪律**：CreateWorkflow/AmendWorkflow 的 `subagent_model` 参数说明与 Confirmation 段明确「不得在用户未要求时把子代理设到另一 provider 的模型，应先询问」；技能文档 §2 与 run 级 `subagent_model` 语义统一（模型选择唯一杠杆是 run 级参数，无 per-subagent 开关）（上游 v3.16.2 backport U2）。

## [1.0.19](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.18...v1.0.19) (2026-10-23)

### 修复

- **换模型后轨迹面板空白自愈**：模型切换/运行时重启的读取窗口期内，轨迹面板不再永久停留在报错或空白态。三条恢复路径：空读与读取失败共用同一份有界退避重试（3 次 × 5 秒，重试期间保持加载态不闪报错）；运行时重启（自定义 provider 恢复、会话重建）后立即重读；手动刷新重置重试预算随时重开一轮。
- **搜索多命中全部高亮**：默认折叠下搜索命中多处时，全部命中行自动展开且高亮可见（此前只有当前激活命中的正文可高亮，计数前进但其余命中不可见）。

### 变更

- **轨迹默认全部折叠（行为变更）**：此前消息行与工具配对卡在展开的回合内默认展开；现在所有内容默认收起——回合点开后是单行行列表（消息行单行预览、配对卡单行头部），点击行/卡片展开。「自定义展开」菜单可按类恢复默认展开行为。
- **「全部展开/收起」语义修正（行为变更）**：该按钮现展开/收起**所有内容**（回合与其内全部行、配对卡），此前在默认折叠下仅翻转回合层外壳、行内容保持收起。
- **助手长内容单行截断（行为变更）**：思考过程等长文本的折叠预览从 6 行渐隐改为单行截断，与用户消息预览形态一致；「查看全文」与全屏只读视图不变。

## [1.0.18](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.17...v1.0.18) (2026-10-22)

### 新增

- **轨迹工具调用配对卡**：每次工具调用以「调用 / 结果」两格卡片呈现（状态点标记成功/失败/等待），结果不再错位挤进下一次调用的输入区。跨记录配对——结果在后续轮次到达也能对上；等待结果仅在会话尾部出现；无法配对到调用的孤立结果保留原位不丢失。搜索可命中卡片内的工具名与结果文本，命中自动展开定位。
- **回合头计数行**：回合头部新增「N 次调用 · 工具 M 次 · K 字 · Z 失败 · 时长 · 来源」计数行，失败时点亮红色失败标识（悬停可见明细）。
- **长内容折叠与全屏查看**：轨迹中的长文本统一折叠为 6 行渐隐预览，「查看全文」进入全屏只读视图（Esc/遮罩关闭、可复制）；工具调用与思考块的原始内容同样适用。

### 变更

- **配对卡徽标真名优先**：卡片徽标优先取结果里携带的真实工具名，兜底名（"tool"）仅在无结果时出现——搜索兜底名不再命中已配对的调用。
- **回合错误标识口径变更**：回合头错误图标不再统计 sidecar 辅助调用的失败；工具调用自身失败（含工具报错）新增点亮与「N 失败」计数，口径更贴近真实失败。
- **DOM 锚点替换**：回合统计行锚点 `data-trajectory-turn-stats` 更名为 `data-trajectory-turn-meta`——依赖该锚点的自定义样式/脚本需同步更名。

## [1.0.17](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.16...v1.0.17) (2026-10-20)

### 新增

- **调用轨迹查看器重构为回合视图**：轨迹不再平铺全部消息，默认折叠为「用户输入 / 助手回复」交互回合——头部显示两侧预览、调用次数与时长，点击展开才看具体调用与消息；支持回合级全部展开/收起，搜索命中自动展开并滚动定位到具体消息。
- **轨迹占位行默认隐藏**：已被上下文管理清理的消息在 wire 上只剩 `[dropped §N§]` 等占位文本，现在默认隐藏（工具栏可一键显示并计数），轨迹只呈现真正发给模型的内容。
- **`/ctx-status` 新增上下文窗口上限**：状态输出显示最近一次占用读数的 context limit；设置页「上下文管理」说明同步澄清——65% 是已排队上下文操作的执行时机而非压缩阈值，日常占用稳态由「历史预算占比」直接调节（默认 0.15 约三成、0.30 约五成、0.50 逼近上限）。

### 修复

- **修复系统语言为「系统默认」时 agent 系统提示词与界面语言不一致**（界面中文、提示词却英文）：Desktop 的界面语言此前从未传入 agent 进程，GUI 环境下只能回落系统环境变量解析、中文系统被解析成英文。现在冷启动即接线（界面语言 → agent 进程环境），新会话首轮系统提示词直接跟随界面语言，无需任何手动设置。
- **修复调用轨迹「只展示尾部消息、系统消息加载不出来」**：落盘侧只保留尾部滑动窗口，窗口之前的消息（含系统提示词段）磁盘上就不存在。现在每条记录额外保留开头 12 条消息（含系统段原文，64KB 预算内整条截断），轨迹查看器能完整还原上下文头部。
- **修复助手消息思考过程在关闭「显示思考过程」开关后仍然显示**：轨迹面板此前从未读取该全局设置、无条件渲染思考内容。现在与聊天页同一开关接线，关闭即全部隐藏（搜索与复制同步干净）。

## [1.0.16](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.15...v1.0.16) (2026-10-19)

### 修复

- **根治系统提示词段可被上下文清扫整体丢弃**：此前 agent 可通过 `ctx_reduce` 把会话开头的系统提示词段（身份设定、行为规则、语言约束）当作普通上下文盖章清扫，清扫后整段被替换成 `[dropped]` 占位符——模型从此失去全部行为约束，表现为「会话以为自己是子会话」等自我认知错乱。现在从存储到执行建立四层防线：上下文标签落库时记录所属消息角色（本地库自动迁移 v10000，升级无感且数据无损）；`ctx_reduce` 的清扫请求一旦涉及系统提示词段即整体拒绝并说明原因；后台清理与回放阶段发现系统段被误标为已丢弃时自动修复回原文（逐字节恢复）并回填角色；所有内容中和层（占位符替换、启发式清理、极简压缩模式）对系统段一律豁免。升级后的首个会话轮次即自动修复存量受损数据。
- **`ctx_reduce` 工具说明与系统提示词明确禁令**：工具描述（全量/精简双档）与中英文会话提示词均写明「系统提示词段永不可盖章归档」，从源头防止模型误用；防线的拒绝与自愈行为均有日志可查。

## [1.0.15](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.14...v1.0.15) (2026-10-18)

### 新增

- **项目记忆管理面板**：设置页「记忆」分区从原生工作区记忆开关改为 magic-context 跨会话项目记忆管理——列表带分类/状态/已合并徽章与计数汇总、真分页（页码跳转、页大小 10/20/50/100 可调默认 20、服务端分类过滤、内容两行省略按需展开），支持勾选多条批量废弃（跨页累计，确认对话框可填原因，≤4096 字；超 100 条自动分片提交，失败即停保留进度）；旧 CLI 不支持时显示升级占位。面板经新增 `workspace/listMagicContextMemories`/`workspace/archiveMagicContextMemories` RPC 直连本机记忆库；废弃与 mutation 日志在同一事务成对落盘，保证后续对话轮次注入面收敛。
- **对话内废弃记忆**：`ctx_memory` 工具新增 `archive` action（`ids`+`reason`），agent 可在对话中直接废弃项目记忆；与设置面板共用同一组合函数，逐 id 返回「已废弃/已归档/不存在/拒绝」四态（跨项目与不存在的 id 统一不透明文案，防探测）。

### 变更

- **原生工作区记忆入口退场**：设置页移除原生记忆开关、引导页移除记忆勾选，存量 `memoryEnabled=true` 打开设置页时自动归零并一次性提示；协议字段全链保留（默认 false 照发）保兼容，旧版文件式记忆目录不迁移不删除。
- **换号不再复活记忆开关**：onboarding 记录停写 `memoryEnabled`（schema 改为可省略），换号/重装同步不再把该开关回写。

## [1.0.14](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.13...v1.0.14) (2026-10-16)

### 修复

- **修复 mac Dock 图标圆角丢失（v1.0.13 修法的修正）**：v1.0.13 的满幅直角图标在 macOS 上不会被系统自动施加 squircle 圆角（实测），Dock 中显示为直角方块。现改为 Apple 官方模板式做法：图标自带标准 824/1024 连续曲率超椭圆（squircle）圆角、圆角外真透明、边缘 ~1px 均匀抗锯齿；内容层为方形满幅深色（灰白描边带按亮度区间剔除）。形状由图标自带且与系统遮罩重合——有圆角、无垫底、无白边、无灰环。

## [1.0.13](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.12...v1.0.13) (2026-10-16)

### 修复

- **修复 mac Dock 图标灰白边框（v1.0.12 修法的修正）**：v1.0.12 的全出血化保留了图标源文件固有的灰白描边环，Dock 上反而出现更明显的灰色边框。现改为取源图深色主体的内切圆放大铺满整个画布（alpha 加权混合，圆外回填同系深底），图标源、应用 icns、安装器 icns 同步重制——满幅深色无任何边框，由 macOS 施加标准 squircle 圆角。

## [1.0.12](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.11...v1.0.12) (2026-10-15)

### 修复

- **修复 MCP 服务器增删改后需重启应用才能生效**：此前在设置页新建/改名/禁用/删除 MCP 服务器后，已打开的会话永远看不到变化（工具面是会话创建时的快照），必须重启应用。现在保存或启停后立即对当前所有活跃会话热刷新——新工具立即可用、删除/禁用的工具即时消失，无需重启。单个会话刷新失败不影响其余会话；导入配置与远端同步后同样即时生效。
- **修复 Shift+Enter 偶发直接发送**：中文输入法确认候选词的 Enter 在特定时序下（compositionend 先于 keydown 派发）被误判为裸 Enter 触发发送。现在 Enter 判定链的三处（入口门禁、发送分支、改绑路径）都加了 `keyCode 229` IME 兜底。
- **修复换模型后编辑重发报错**：编辑重发的模型优先级从「会话活值优先」改为「编辑提交时的当前模型优先」——换模型后立即编辑上一条消息重发，会用新模型发请求，不再因活值停留在旧模型而报错。
- **修复重启后编辑重发仍用旧消息**：编辑上一条 user 消息重发时，输入元数据（intent）里的 text 字段保留了被编辑轮的旧文本，而持久化事实优先取 `intent.text`——重启后消息历史从持久化事实重建，模型收到的仍是编辑前的旧提示词（在线时直接用新文本所以平时正常）。现在 intent.text 一律取编辑后的新文本。编辑重发被 CLI 拒绝时也会给出可见提示，不再静默。
- **修复引导在轮次间隙点击后永久滞留**：上一轮已结束、新轮未开始时点击「引导」，消息既不会被注入（core 物化要求活跃轮次）也不会被自动消费（队列只消费普通车道）——表现为"第一轮引导无效"。现在间隙点击引导等效「立即执行」。
- **修复 Magic Context 对子代理不生效**：子代理 runtime 构造时未继承 magic context 的配置门与三个端口（transform/提示词段/工具描述），导致子代理看不到记忆摘要、ctx\_\* 工具也不注册。现在随主会话透传。
- **修复 mac Dock 图标白边框**：原图标为圆形 logo 带透明边距（非全出血设计），macOS 的 Dock 会先垫一层标准浅色圆角底再叠加图标，露出均匀白边框线。图标已改为全出血设计（满幅深色底+居中 logo），由系统圆角裁切，不再有白边。

## [1.0.11](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.10...v1.0.11) (2026-10-14)

### 新增

- **Doom loop 检查**：agent 对同一工具发起**完全相同的调用连续重复到第 4 次**时（事不过三：重复 3 次内属正常验证，第 4 次即死循环征兆，第 3 次已有文字提醒），该次调用在执行前被拦截并弹出确认卡——可「允许一次」「本会话总是允许该工具」或「拒绝并停止本轮」；拒绝时本轮停止、排队消息保留。子代理或无确认通道的场景自动降级为直接拒绝（不会悬挂等待）。可在配置中调整：`ask`（默认，弹卡）/ `deny`（检测即停不弹卡）/ `off`（关闭检查）。

### 修复

- **修复「引导」排队项实际从未在当前轮内执行**：此前点击「引导」后消息只是显示为「等待引导」，但底层从未把它注入当前对话——当前任务结束后仍按普通排队逐条开新轮，引导语义名存实亡。现在点击引导后，消息会在当前正在执行的步骤（工具调用或回复文本）结束后的下一个边界直接插入当前轮执行；切回「排队」则恢复原样。带附件的排队项暂不支持引导（保持普通排队）。

## [1.0.10](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.9...v1.0.10) (2026-10-14)

### 新增

- **排队消息可改「引导」**：消息排队后（上一条还在跑时发送），队列里每项新增「引导」按钮——点击后该项在当前轮的下一个工具调用边界插入执行（不打断当前轮），随即转入「等待引导」列表，可再点「恢复排队」改回普通排队。此前投递方式在提交时定下后不可更改。

### 变更

- **界面语言与模型语言合并为「系统语言」**：设置页只保留一行「系统语言」（系统默认 / 简体中文 / English），agent 系统提示词语言跟随该设置同步，不再单独配置；原「模型语言」下拉移除。此前界面用中文、提示词却用英文（或相反）的分裂组合不再可能出现；切换语言对运行中会话下一轮生效，无需重启。

### 修复

- **修复排队项「引导」切换在会话繁忙时点击无效**：会话流式输出期间投影版本号快速前进，点击瞬间携带的版本号到达时已落后被拒，且此前的静默回滚让操作无痕丢失。现在切换命令在被拒后会带最新版本号自动重试（最多 2 次），重试仍失败会显式提示；被并发消费的极端竞态也从「假装成功」改为显式拒绝，便于观测。

## [1.0.9](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.8...v1.0.9) (2026-10-13)

### 新增

- **失败/停止的子智能体可以继续对话**：子智能体失败或被停止后，结果里现在会带回它的 agentId——直接用 SendMessage 就能让它在原有上下文里继续跑（此前失败结果只有报错原文、句柄丢失，只能整个重开）；后台失败/停止的完成通知同样附带续跑提示；Agent 与 SendMessage 的工具说明也如实写明了终态续跑能力。句柄仅在当前会话内有效，重启应用后无法续跑（会如实提示）。

## [1.0.8](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.7...v1.0.8) (2026-10-12)

### 修复

- **异常状态码不再打死应用**：代理或网关返回 999 等标准 HTTP 表示不了的状态码时，该次请求按失败返回，应用不再整个退出；无正文状态（204/304）也不误判为超限。
- **长会话内存不再随轮次暴涨**：会话事件的驻留副本此前随轮次线性增长（长会话实测可达百余 MB），现在只保留计数不保留全文，内存平稳。
- **超大内容的卡顿与假死**：单条超大输出（巨型快照帧、超长命令输出）此前会让内存分配暴涨、CPU 拉满甚至界面假死，现在分帧与缓冲都有上界，超限自动降级。
- **中断后恢复不再丢媒体**：会话中途停止后恢复，截图等媒体内容此前会丢失，现在完整保留。
- **旧格式会话恢复更稳**：升级后找不到新版会话快照时，自动回退读取旧格式文件（含早期导入的 Claude 会话），不再直接报错丢会话；恢复时流式输出的最后一段也能补齐。
- **Windows 上 MCP 服务器无法启动**：从 git-bash/WSL 继承的 SHELL 环境变量指向 Windows 用不了的路径时，stdio 方式的 MCP 服务器会全部启动失败——现在自动回退到系统默认命令行。
- **Windows 关窗后应用失联**：关闭窗口时若托盘还没就绪，现在会弹窗确认退出，不再无声隐藏导致找不到应用入口。
- **深链与调试参数安全加固**：外部链接唤起应用时的参数注入边界收紧；打包版忽略调试检查器启动参数。
- **长工作流不再拖慢会话**：工作流运行详情、恢复与订阅推送等主要读取路径改为带上界的有界读取（另有非轮询的运行清单读取维持原状），几十上百节点的工作流不再引起卡顿或内存堆积。
- **上下文记忆在某些模型上错位**：部分模型底层会把相邻的同角色消息合并，导致上下文记忆的分段标记失效或定位错位——现在发送前按原边界拆回。
- **工作流快照报告总数显示错误**：报告条数超过上限被截断时，完成通知与清单里的条数此前只报截断后的数量，模型会误以为全部就这些、不去取剩下的；现在如实报告真实总条数。
- **超大型工作流运行详情打不开**：运行事件一页的数据量过大时会超出底层单帧上限、整页读取失败；现在分页按字节上界收口，再大的运行也能正常打开。
- **剪贴板长文本附件无法预览**：长粘贴落盘的文本附件此前点不开预览（授权与结果两道校验只认图片、上行数据也丢了标记），现在从上传、授权到预览全链可用；普通文本文件不受影响。
- **旧版导入会话升级后收不到实时消息**：早期导入的会话升级为正式会话后，本进程内仍被当作只读旧格式，该会话的实时更新被永久降级；现在升级成功后恢复正常订阅。

### 维护

- 上游 v3.15.1 修复批次同步：30 项崩溃/内存/协议/Windows/安全修复与配套重构移植，遥测、上下文记忆集成、品牌命名等本项目的既有差异全程保持不变；测试防线从 236 例扩到 357 例（补齐存储层读写契约、附件预览链、深链安全、托盘异常兜底等自动化钉子），桌面端类型错误面继续收敛。

## [1.0.7](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.6...v1.0.7) (2026-10-11)

### 修复

- **提问卡片显示「未提供回答」**：模型中途弹出提问、你作答之后，提问卡片现在如实回显所选答案（或自定义输入；全部跳过时如实显示自动继续）；此前仅界面回显错误地显示「未提供回答」，提问与作答功能本身一直正常（模型始终能收到回答）。修复也覆盖关窗重开后的历史回看；更早版本的旧会话因当时未记录答案，维持原显示。

## [1.0.6](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.5...v1.0.6) (2026-10-11)

### 新增

- **项目记忆**：上下文管理现在自带跨会话的项目记忆——模型会把值得长期记住的发现（尤其是翻了好几轮才找到的）钉进记忆库，之后的会话自动带上、随时可搜；记忆按项目归档，重启应用仍在。可在设置中整体关闭。
- **记忆与折叠设置面板**：设置里新增记忆开关、按模型的提示词分档（完整/轻量）、记忆图开关，修改即时生效。
- **上下文搜索工具**：新增 `ctx_search` 与 `ctx_memory`——会话中可直接搜索这个项目曾说过的、决定过的、记下的一切（含已归档内容），不再只靠翻聊天记录；搜索结果只返回仍有效的记忆。

### 修复

- **排队消息被卡住**：桌面端把消息排队后（上一条还在跑时发送），提升开跑不再被后台整理拖住——此前最坏要多等约两分钟，现在上一条完成即接续。
- **切换模型不生效**：已有会话里选模型立即生效，不用再开新会话或重启；排队中的消息和编辑重发的消息也都用切换后的最新模型。
- **子智能体模型改动不生效**：设置里改子智能体模型，同一会话内下一次派遣立即用新模型，此前需要重启应用。
- **新会话第一条消息卡顿**：把首条消息前的内部准备（词典加载、项目识别）移到应用启动时后台完成，实测首条消息的等待从约 1.4 秒降到毫秒级。
- **搜索翻出过期记忆**：上下文搜索不再返回已归档或已过期的记忆。

### 变更

- **移除内置安全提示段**：系统提示词中「仅在获得明确授权的场景下协助安全测试」一整段按要求移除。
- **上下文管理指令跟随语言设置**：上下文管理相关的系统指令（折叠、标签、记忆的用法说明）现在随语言设置显示中文或英文，与整体提示词语言保持一致。

### 维护

- 上游 magic-context 能力全量移植收口（此前搁置清单从 21 项收到 7 项，逐字对照纪律），补齐记忆链、提示词面与视觉记忆图的承载；测试防线大幅扩充（含编辑重发、中文提示词、端到端四场景）；桌面端类型错误面从 366 种收敛到 55 种。

## [1.0.5](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.4...v1.0.5) (2026-10-10)

### 新增

- **Windows 便携版**：Release 页新增 zip 安装包，解压即可运行，无需安装——与 macOS 的 dmg + zip 双产物对齐。
- **上下文折叠默认继承会话模型**：分舱折叠（后台把长历史摘要成「折叠区」的机制）不再需要手动配置模型，默认直接使用会话当前模型，开箱即用；仍可在设置中换一个更便宜的小模型，或显式关闭折叠。

### 维护

- **Release 更新说明改由 CHANGELOG 驱动**：发布时自动把 CHANGELOG 对应版本段落写入 GitHub Release 正文，不再显示机器生成的提交列表。

## [1.0.4](https://github.com/bloodycrownD/oh-my-zcode/compare/v1.0.3...v1.0.4) (2026-10-10)

### 新增

- **子智能体手动停止**：状态面板与子智能体目录页都可停止正在运行的子智能体，停止后如实显示「已取消」而不再误报「失败」。
- **工具输出清理**：资源管理器新增历史命令输出日志的清理入口（覆盖 cli/exec 输出，界面文案注明范围）。
- **上下文回收工具更易懂**：模型现在会主动使用 ctx_expand 找回被压缩的内容（上下文出现 §N§ 标记时），不再需要精确指令。

### 修复

- **编辑消息重发**：编辑后发送不再发出旧内容，编辑时选择的模型会被正确应用；修改默认模型后新会话即时生效；并修复编辑回退后偶发的界面崩溃。
- **切换会话列表跳顶**：长会话之间切换时，消息列表保持原位与滚动位置，不再跳回顶部。
- **上下文到了阈值也不压缩**：修复多处导致「占用已很高却始终不压缩」的问题（装配静默失败、数据库忙等无重试、模型窗口缺失）；未单独配置模型的会话也能正常压缩。
- **失控命令撑爆磁盘**：命令输出上限收紧至 256MiB（可用环境变量调整），超限终止后自动截断、保留开头与结尾各约 1MiB，并在结果中明确提示已截断。
- **同步派遣子智能体缺少会话标识**：同步派遣的工具结果现在与异步派遣一致，附带子会话 ID，便于后续查询与停止。

### 维护

- 大量稳定性建设：上下文管理的事件可观测性、模型选择的写回防线、消息映射对异常数据的防御、清理计划的时钟语义锁定等；上游 magic-context 包核心区零改动。

## v1.0.3（2026-10-09）

两处本地已验证修复的上游落地：magic-context 会话卡死修复、macOS 打包 ad-hoc 签名开关（CI mac 产物默认开启）。

### 修复

- **magic-context tool drop 残留孤儿 tool-call，会话卡死且重启/重放不恢复**：ZCode 把一个 tool call 拆成两个 part——assistant 消息上是 running 的 invocation（只有 input），user 结果消息上才是 completed/error 的 result（有 output）；而 tool 弧分类把 `type:"tool"` 一律当 result，FIFO 配对收不到 invocation 入队，result 一侧又复用了 user 宿主绑定（本是为 OpenCode「调用/结果同消息」形态准备的快路径）。两个 part 落进不同 composite key 后，drop 只清 result 一侧，invocation 成孤儿：客户端持续报 `AI_MissingToolResultsError: Tool result is missing for tool call ...`，坏字节还会被 LKG 固化逐 pass 重放。现在 `extractToolCallObservation` 按弧是否闭合（`partHasCompletedResult`）分流——完成/出错 → result、pending/running → invocation（anthropic 的 `tool_use`/`tool_result` 形态不变）；result 复用宿主绑定补 `role === "assistant"` 条件，user-role 宿主交回 FIFO 配对；`tag-messages` 与 `read-session-chunk` 两个 FIFO 消费方同时修正。缺陷链路与规则见 `docs/specs/magic-context-tool-arc-pairing.md`，transform 常驻测试 +3 例（38 cases 全过）。

### 功能

- **macOS 打包 ad-hoc 签名开关 `ZCODE_MAC_ADHOC_SIGN`**：无证书时 `identity: null` 让 bundle 完全不签名（没有 `_CodeSignature`），浏览器下载（带 com.apple.quarantine 隔离属性）后被 Gatekeeper 判「已损坏」且无法自救。开关打开后以 ad-hoc（identity `"-"`）完整封签，报错回到真实可行动的「无法验证开发者」提示。identity 回退链为 真实证书 → ad-hoc → 不签名；`notarize` 恒 false、`hardenedRuntime` 只跟随真实证书签名；默认关闭，本地与 CI 现状行为不变。CI 的 mac 产物自本版起默认 ad-hoc 封签（按 matrix 注入开关）——未公证包首次打开仍需右键 → 打开（或系统设置放行 / `xattr -rd com.apple.quarantine`），彻底解决需要开发者证书 + 公证。

## v1.0.2（2026-10-09）

v1.0.1 发布 diff 全量代码评审（32 项）+ 三线实机 E2E 验证后的修复批次：启动稳定性、品牌一致性收尾、模型体验补漏与测试基建。

### 修复

- **带残留旧版环境变量的机器上，打包版桌面仍「启动即退」（v1.0.1 修复的盲区）**：v1.0.1 的修复只在开发布局验证过——CLI 侧解析「随包基线」的候选清单缺桌面打包布局（`resources/glm` → `resources/config/provider`），打包产物在残留 stale `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 的机器上仍会抛「无法定位 CLI ZCode Built-in Provider Config」退出（read-only 控制面与会话 agent 均受影响）。现在解析收敛为 `@zcode/provider-node` 公共函数，CLI 与桌面 Main 共用同一候选清单（CLI 打包/桌面打包/桌面 dev/CLI dev 四布局），并在解析失败时接受继承的 `ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE` 兜底；agent spawn env 的 BUNDLED 恒指真实随包基线（fallback 优先、显式值仅兜底，单测锁定）。附带：成对环境变量探针改为纯读取校验，不再对（可能属于另一旧安装的）显式文件目录产生 mkdir/文件锁写副作用。
- **模型语言「自动」在 Windows 中文系统热切换回落英文**：运行中把「模型语言」切到「自动」（或从显式值切回）时，热路径只探测 `LANG`/`LC_*`（Windows 常缺位）会解析为英文直至重启，与冷启动（env → `Intl`）分叉。现在热路径与冷启动同源（公共函数单点），冷热一致有测试锁定；`zh_CN` 等 POSIX 风格标签也能正确识别为中文。
- **模型列表拉取三处补漏**：legacy 导入的自定义请求头（`api.headers`）随拉取上行——此前被丢弃，依赖自定义鉴权头的 provider 会 401 且误提示「请检查 API Key」（同名头大小写不敏感覆盖，显式鉴权头优先，头值不进日志/错误）；超时不再误报为「响应不是合法 JSON」、全链 405 不再误报 404（错误文案附最后状态与已尝试路径）；「密钥不经过 renderer」类注释与 CHANGELOG 措辞订正为事实（API Key 不作为 RPC 参数传递，由主机本地读取）。
- **「添加模型」可输入下拉的竞态与键盘可达性**：拉取未完成时关闭弹窗，晚到的响应不再把旧候选写进下次打开的弹窗（此前存在幽灵候选闪入）；已展开候选时点击输入框定位光标不再丢候选；补齐 combobox ARIA 契约（role/aria-expanded/aria-activedescendant），纯键盘（↓/↑ 选择、Enter 填入、Esc 收起候选且不连锁关弹窗）可完成全流程。
- **web 标签页标题回退 ZCode**：web 入口 `main.tsx` 运行时覆盖 `document.title` 的两处品牌串漏改（静态 `<title>` 已改但会被覆盖），现收敛为单一品牌常量；CUA 权限面板的运行时标题同理修正。

### 品牌

- **资产再生成管线可复现**：字标缩放精度修正（0.0185567，不再四舍五入漂移）、Z 字形保留原始贝塞尔曲线（不再折线化）、新增 `--check` 模式——36 项资产映射逐字节比对（SVG/PNG/ICO/ICNS/DMG/内嵌 favicon + 5 处内联 `d` 串），「重跑产物与仓库资产字节一致」首次可机验。
- **macOS 图标档位与 DMG 背景修正**：icns 补回 ic11..ic14（32/64/256/512 的 @2x 槽位——v1.0.1 重生成时档位回退，Finder 小图标此前只能降采样）；DMG 背景箭头纵向归位（与图标行 y=220 对齐，v1.0.1 补齐 mac 资产时错位约 80px 不指向「应用程序」）。
- **web 内嵌 favicon 与重生成图标同步**（v1.0.1 重绘全量图标后内嵌副本漂移）；`app-logo.svg` 描边环一处贝塞尔控制点抄错订正（与 Z.ai 供应商图标壳形逐字一致）；空状态明/暗线框线宽补偿（缩放后有效线宽此前约为原设计一半）；**原生菜单/托盘品牌词补齐**——Windows 帮助菜单「关于 omz」、托盘 tooltip「omz」/「打开 omz」（v1.0.1 改名在 shared 原生菜单 catalog 的漏网项，E2E 实机发现）；陈旧品牌注释清理与 DMG 卷图标注释对齐（安装器图标统一复用应用方标）。

### 工程

- 四组常驻测试落盘（共 40 用例）：Built-in 基线回落（含桌面打包布局回归锁）、模型语言（RPC 写盘/上下文构建三态/旧 CLI -32601 降级）、模型列表拉取（候选路径链/超时与错误分类/鉴权头/脏数据/密钥不泄漏）；资产 `--check` 纳入门禁（UPSTREAM-SYNC.md 测试族 15→17 项）。
- `electron-builder.config.js` 行尾归一 LF 并以 `.gitattributes` 锁定（`*.js text eol=lf`，消除 746/737 行的整文件噪音 diff）；设置页 i18n 清理删除组件遗留的 10×2 个孤儿 key（parity 5891=5891）；`presetLoading` 死别名与不可达 preset 分支清理。
- 全部 32 项经三线实机 E2E 验证：打包布局模拟 + stale env 真实 bundle、桌面实机（含真实端点拉取与键盘操作）、web 运行时标题；相关 feature/bug 的 PRD/SPEC 文档同步订正。

### 已知限制

- macOS 安装包仍未签名/未公证，首次打开需右键 → 打开（沿用 v1.0.1）。
- DMG 背景箭头指向与 icns 小尺寸槽位表现为像素级/结构级验证（箭头中心 y≈219.5、ic07..ic14 齐备），mac 实机视觉终判建议发版后目检确认。

## v1.0.1（2026-10-09）

品牌视觉定型 omz + 模型体验补齐（中文提示词、拉取模型列表、预设清理）与三处稳定性修复。

### 变更

- **桌面应用品牌由 ZCode 收敛为 omz**：打包身份（`productName` = `omz`、`appId` = `dev.omz.app`、Linux 可执行名/包名 = `omz`、Windows 开发态 AUMID）、运行时应用名（数据目录随之变为 `omz`/`omz Dev` 等，与旧 `ZCode` 安装互不干扰）、关于面板、深链确认文案、Linux 桌面项显示名、资源管理器右键项（新键 `omz.OpenInOmz` 并清理旧 `ZCode.OpenInZCode`）、界面 i18n 品牌词全部改为 omz，Windows 产物名随之变为 `omz-<version>-win-x64.exe`。`ZCODE_*` 环境变量、`@zcode/*` 包名、`zcode://` 深链 scheme 与 `~/.omz` 数据目录保持不变，详见 [docs/specs/desktop-app-rename-omz.md](docs/specs/desktop-app-rename-omz.md)。
- **品牌标志 Z → OMZ**：应用内全部 Z 字标渲染点（启动壳/关于面板/引导页/侧栏与顶栏方标/空状态明暗两套/CLI TUI ASCII）与全平台二进制图标（Windows icon.ico×3 同源/九档 png/icon_windows/web favicon、macOS icon.icns×2/DMG 背景 dmg_background×2）替换为 OMZ 三字母字标（设计语言沿用原 Z：笔画比例、末端斜切、对角斜率；Z 字母逐字沿用原字形）；安装器图标（icon_installer.\*，原“包裹箱插画”）统一复用应用方标；DMG 安装背景以 OMZ 字标重绘同构图；新增 `scripts/generate-omz-brand-assets.mjs` 作为可复用的再生成管线（纯 Node 栅格化 + ICO/ICNS 容器写入，无新依赖）。
- **模型语言选项与中文提示词**：`~/.omz/cli/config.json` 顶层新增 `promptLanguage: "auto" | "zh-CN" | "en-US"`（缺省 auto，中文环境自动中文），设置页「通用 → 模型语言」可切换（自动保存、热生效于下一轮对话）；agent 系统提示词的身份/沟通规范/行为段/桌面上下文段支持中文（文案集中在 `prompt-copy-zh-cn.ts`，英文原文保留为回退），中文提示词显式要求以简体中文交流、技术名词保持原文。协议 `workspace/read|updatePromptLanguage` 旧 CLI 自动降级。
- **设置页移除 zai/bigmodel 预设可见面**：左栏「智谱」预设占位组（OAuth 早已删除的死占位卡）与「添加供应商」模板选择器的智谱分组（zai-api/zai-standard-api/bigmodel-api/bigmodel-standard-api 四张模板卡）整体移除；`config/provider/zcode-builtin.json` 的模板数据保留不动（存量用户从模板创建的 provider 依赖稀疏 overlay，删除数据属破坏性变更，登记为后续可选）。

### 新增

- **「添加模型」支持拉取模型列表**：`IProviderSettingsService.listProviderModels` 在主机侧按 provider 的 api 类型请求模型列表端点（走 host 代理/CA 传输层，API Key 不作为 RPC 参数传递）；模型 ID 输入框为可输入下拉框——拉取后聚焦/输入即弹出候选、输入即过滤、点选即填入，也保留任意手输。**路径兼容**（实测各家网关差异）：anthropic-messages 按 `/v1/models` 约定先试（对齐 SDK 消息端点 `{base}/v1/messages`），OpenAI 系先试 `{base}/models`；404/405 时逐条回落（含源站根路径 `/v1/models`、`/models` 兜底，覆盖 DeepSeek `/anthropic` 这类只在 OpenAI 面提供列表的双面网关及 API 类型与基址错配的配置）；全部 404 时错误信息列出已尝试路径。

### 修复

- **设置页「读取上下文管理配置失败」（read-only 控制面进程启动即退出）**：CLI 入口 `prepareCliProviderRuntimeEnv` 在显式 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 存在时把该值直接当随包基线且无兜底（成对快捷路径更是零校验透传），残留旧安装 env 的机器上 app-server 启动即抛「Bundled 与 Active 均不可用」退出（桌面侧表现为 read-only 协议请求 `stdout_closed`）。现在无条件解析真实随包基线并作为 `bundledFallbackFilePath` 兜底（与桌面侧/构建脚本 D-16 同语义），显式值失效时回落并告警；返回 env 的 bundled 基线恒指向真实基线。

- **桌面端「Bundled 与 Active ZCode Built-in Release 均不可用 / 模型加载失败」**：用户级环境变量 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 若指向旧版本缓存（如 ZCode 3.14.4 的 `~/.zcode` 运行时文件，schema 已不兼容），桌面 Main 会把它当作 Bundled 基线原样透传给 Host，双候选同源失效后所有 provider/model RPC 持续失败。现在 `NodeZCodeBuiltinProviderConfigSource` 支持 `bundledFallbackFilePath`：Bundled 基线无效时回落随包基线（打包 `resources/config/provider/zcode-builtin.json`、开发态仓库 `config/provider/zcode-builtin.json`）并输出可检索告警，语义与构建脚本 `builtin-provider-config.mjs` 一致；接线经 shared `hostInitLocalMessageSchema` → Desktop Main/Host → Services → provider-node 全链路。

- **桌面版启动停在「数据准备进程意外退出或连接中断」**：`glm/zcode.cjs` 的运行期 external 依赖 `@zcode/magic-context`（连同闭包内的 `zod`、`ai-tokenizer`）从未随桌面包暂存，Host 的存储准备 Worker 一启动就 `Cannot find module` 静默退出，用户侧只看到 `Storage preparation failed: transport_closed`。现在 `stage-agent-bundle.mjs` 按生产依赖闭包把 external 依赖平铺到 `glm/node_modules/`，并在暂存后实跑 `zcode.cjs --version` 自检（含 require.resolve 断言）；`electron-builder.config.js` 的 agent 资产条目改为从平台目录取件，绕开 electron-builder 对「拷贝根下 node_modules」的剪枝；`bundle.mjs` 新增打包后校验，源已暂存而产物缺失时直接失败。规则与验收场景见 [docs/specs/desktop-agent-bundle-externals.md](docs/specs/desktop-agent-bundle-externals.md)。

### 已知限制

- macOS 安装包仍未签名/未公证，首次打开需右键 → 打开（沿用 v1.0.0）。

## v1.0.0（2026-10-06）

首个正式版本：本地化 fork 定型（官方端点退场）+ 长会话性能治理完成。

### 变更

- **官方端点与账号域全线退场**：自动更新链（electron-updater、强更 gate、菜单/托盘/设置页更新入口）、登录与订阅账号态（UI 订阅额度族、CLI `/login`、官方 MCP 鉴权）、闲时任务（off-peak）链路、会话分享域（发布/导入/web 落地页）、帮助/反馈/社区入口、OAuth/支付 deep link 死管道整删。模型 provider 收敛为本地配置两组（preset / custom），仅凭自备 API 即完整可用；zh/en 键集对齐（5893 键，新增 parity 门禁）。
- **长会话性能**：投影层增量渲染（accumulator + copy-on-notify 引用复用 + renderUnits 增量缓存）、turn 目录窄投影（侧边消息 rail 的目录合并 / 跳转 / 上滚分页）、内存护栏（shiki tokensCache LRU 上限 500 + 订阅表上界）、全局秒级 tick 下线改局部组件自刷新。979 消息会话实测：滚动 longtask 121→43（2.8x）、阻塞时长 12293→3553ms（3.5x）、滚动行程归一 5.8–7.1x、heap 增长 +81.8MB→−3.7MB。
- **测试基建**：`pnpm test:v4-perf` 单命令聚合全部本期 blocking 测试（125 项），测试文件纳入根 typecheck 工程。

### 修复

- **v0.1.1 全量代码评审的 22 条 must-fix**：无行变更帧引用复用、共享缓存 (scopeKey, phase) 口径统一、rail 可见性单一真源、rowElementRegistry 跨 pane 撞号过滤、跳转 loading 接入 aria-busy 与禁点、目录翻页截断显式提示等，全部落地并通过独立终验（22+1 条矩阵 + 四门禁复跑）。
- **升级兼容**：旧版本 provider 缓存含已删字段（access.accountType/mode）时按随包基线回落，不再「模型配置加载失败」；bootstrap 严格模式编译错修复。

### 已知限制

- macOS 安装包未签名/未公证，首次打开需右键 → 打开。
- GitHub Release 单文件上限 2 GiB：超限产物不上传 Release，仍在 workflow 的 Artifacts 中完整保留。
- CLI 单文件（SEA）运行时仍需显式加载层（推迟项）。

## v0.1.1（2026-10-05）

### 新增

- **免登录完整使用**：只配置外部 API（DeepSeek、OpenCode Go、bigmodel-api key 等自定义 provider）不再被首启欢迎页强制选择品牌身份或登录，直接进入主界面；会话、工具调用、设置全部可用。不登录仅缺少账号态功能（剩余额度/Pro 展示、Coding Plan 订阅管理、官方 MCP 配额、会话分享），均静默降级。
- **`/ctx-*` 命令接入桌面端**：`/ctx-status`（状态快照）、`/ctx-reduce`（排队回收上下文）、`/ctx-expand`（取回已丢弃内容）、`/ctx-recomp`（分舱重算）在桌面 composer 输入 `/` 即可见、可执行，结果以底部信息浮层展示（状态快照常驻可手动关闭）。与 CLI/TUI 共用同一份实现，行为一致。
- **发布自动化**：推送 `v*` tag 即自动构建并发布四平台安装包——macOS（dmg + zip，arm64/x64）、Windows（NSIS exe）、Linux（AppImage / deb / rpm / pacman）——并附到 GitHub Release。

### 修复

- **设置页「折叠模型」无法设置**：选中任何模型都被静默清空（模型选择器编码与落盘格式的转换不对称），保存按钮永不点亮。已修复并补转换链测试锁定。
- **magic-context 设置改自动保存**：移除「保存 / 放弃修改」按钮，任何改动自动写盘并即时生效；保存失败弹提示并回滚到上次成功状态。
- **v0.1.0 全量代码评审的 33 条修复**，要点：
  - `magicContext.enabled = false` 时 transform 直通且不再打开/创建 magic-context 数据库（此前存在不生效与多余落盘两类缺陷）
  - 内置市场 CDN 旧 id 别名容忍——官方市场刷新必败的问题修复
  - `workspace/updateMagicContextConfig` 拒绝空 config，杜绝整域静默重置
  - 设置页清空「Token 覆盖」只摘除 default 分支，不再误删用户已有的 per-model 键
  - 生命周期/中断守卫、协议信封校验、UI 无障碍标注、品牌与合规文档口径等其余各项

### 已知限制

- macOS 安装包未签名/未公证，首次打开需右键 → 打开。
- GitHub Release 单文件上限 2 GiB：超限产物不上传 Release，仍在 workflow 的 Artifacts 中完整保留。
- CLI 单文件（SEA）运行时仍需显式加载层（推迟项，计划 v0.1.1+ 版本处理）。

## v0.1.0（2026-10-04）

首个可用版本：magic-context 上下文管理 MVP（裁剪/折叠/分舱、historian 旁路模型、执行阈值与预算参数域、用户级配置与设置页、`/ctx-*` 命令）；移除上游 `/compact` 链路（由 magic-context 取代）；品牌由 ZCode 过渡为 omz；tarball + install.sh 主分发通道与 E2E 终验通过。

## v0.1.0 之前

继承上游 ZCode v3.14.3 基线（tag `baseline/v3.14.3`）：phase1 移除遥测并完成基线评审修复；phase2a magic-context MVP；phase2b 移除 compact。
