---
date: 2026-12-18 12:58
title: History 工具虚拟文件系统设计：一条消息一个文件、子会话与分支嵌套
keywords: History, 会话检索, 虚拟文件系统, read/list/glob/grep, 子会话, fork, 分支, spec
abstract: 新增 History 只读虚拟文件系统工具（action=read/list/glob/grep + param）：顶层会话 /sessions/<id>/，消息一条一个 <序号>.<role>.md，children/forks/branches 递归嵌套，/self 指向当前会话。探索确认消息仅 user/assistant、现有 ReadSessionContext 未按 session.revert 裁分支、历史 rewind 分支不可完整枚举只能 active+discarded；spec 已落盘 docs/iterations/history-tool/spec.md，待用户确认。
---

user:
我希望你抽象出一个 history 工具，参数有 action="read/list/glob/grep"，param={} 是对应的参数，将一个个 session 抽象为目录和文件，方便 agent 直接检索自己的对话和其他的对话。你能懂我的设计吗？

assistant:
理解：给会话库套一层只读虚拟文件系统，action 选择操作、param 是对应参数，agent 像用 ls/read/glob/grep 一样浏览和检索会话。初步路径设计为 /sessions/<sessionId>/ 下含 meta.md 与 messages/<序号>.<role>.md，并把 /self 作为当前会话别名；同时讨论了子会话默认平铺的噪声、分支语义、输出控制与既有 ReadSessionContext 的关系。

user:
子会话默认出现在列表里没必要平铺，在虚拟文件系统中嵌套在 session 目录下很容易；分叉在文件系统也很好表达；输出控制参考你自己的 read/glob/grep 工具。懂我意思就再列一下虚拟路径。

assistant:
给出虚拟路径：/sessions 只列顶层会话；每个会话目录含 meta.md、messages/（当前活跃分支快捷入口）、branches/gen-XXXX/、children/<childSessionId>/（子会话递归嵌套）、forks/<forkSessionId>/（fork 递归嵌套）；/self 指向当前会话真实位置。跨会话 glob/grep 直接作用于这棵树。

user:
关于 message，是一轮对话一个 message 文件还是一个类型一个文件？比如 user 都在 001.user.md？我没看懂你的设计，怕理解错了。

assistant:
澄清是「一条消息一个文件」，0001.user.md 的 0001 是消息顺序号、user 是角色后缀；一轮对话可能跨多个消息文件（user → assistant 工具调用 → tool 结果 → assistant），不把所有 user 合并进同一文件。

user:
那没问题，你现在设计的就是对的。可以进入 spec-generate。

assistant:
需求确认：历史对话虚拟文件系统（History 工具），工具名按仓库惯例用 History；需求来源为用户口述。已完成只读探索（工具契约/会话数据模型/测试架构三路），关键结论：持久化消息仅有 user/assistant 两种 role，工具调用/结果在 assistant part 内；现有 ReadSessionContext 未传入 session.revert 导致包含回滚消息，History 需共用 selectActiveConversationBranchIds 活跃裁断并抽 helper 对齐；历史 rewind 分支无消息级标记/独立代次，只能暴露当前 gen 与 discarded 残留；History 默认 /sessions 只列根会话（parentID 为空），fork 归 forks/，其余子会话归 children/ 递归；workflow actor 禁用名单需加入 History 与 ReadSessionContext 对齐，READ_ONLY_TOOLS 同步登记；根 lint/架构检查不覆盖 apps/zcode-cli，需包级校验。总体方案为 contracts + core 纯函数（路径/树/消息投影/搜索分页预算）+ handler + 注册/安全/UI fallback；不调模型、不改数据库 schema。复述已给出，spec 已写入 docs/iterations/history-tool/spec.md，待用户确认。

user:
移除 maxTokens 字段，limit/offset 完全够用；字符按 KB 计算，返回内容不超过 100 KB。你知道标准的 read/glob/grep/list 工具设计吧？cursor 又是干什么的？

assistant:
承认 cursor 与 maxTokens 是多余的：cursor 是从 ReadSessionContext 搬来的不透明续读令牌，只在按字符预算截断、截断点不可推算时才有意义；改用 offset 后无用。按标准工具对齐：list 用 path/limit/offset；read 用 path/offset（行）/limit；glob 用 pattern/path/limit/offset；grep 用 pattern/path/glob/output_mode/-i/-n/-A/-B/-C/head_limit/offset。体积控制改为单一硬上限 100 KB（102400 字节），按顺序填充，截断时 truncated=true 并给 nextOffset，resultBudget 同为 102400。

user:
改吧

assistant:
已按上述设计更新 spec：删除 cursor/nextCursor/maxTokens 与字符预算，grep 补齐三种 output_mode 与 -i/-n/-A/-B/-C/head_limit，输出增加 totalCount/nextOffset/endLine，测试用例与风险章节同步改为 offset 续读与 100 KB 上限断言。spec 待整体确认后进入实现。

user:
第二轮：把旧工具 ReadSessionContext 整个移除，History 成为唯一的会话读取工具；UI 不保留旧卡片，旧会话里已有的 ReadSessionContext 工具记录改为用新的 History 卡片展示。

assistant:
负责人拍板整个移除 ReadSessionContext：契约、core 实现、handler、专属测试与脚本登记全删，不留开关/别名/兜底；只删工具不改已有会话数据，旧记录只在渲染层适配。History 复用的 session-context 文件（active-branch.ts、history-*.ts、parts.ts、utils.ts、history-types.ts）与 hydrator 的 activeSessionMessages 保留，transcript-assembly.ts 随 read-session-context.ts 删除。#sess_ 提醒的检测、附件 source 名 referenced_session_context 与注入点不变，只改文案指向 History（/sessions/<sessionId>/、/self、list、grep pattern 为正则且 -i/-n、read、短关键词、truncated 与 nextOffset）。权限 session.context.read 随旧 handler 删除，History 沿用第一轮权限与元数据。workflow actor 禁用名单以 HISTORY_TOOL_NAME 取代 READ_SESSION_CONTEXT_TOOL_NAME。UI 新增 History 专用卡片（family "history"），旧名 ReadSessionContext 也映射到 history family 由同一卡片渲染，卡片内部把旧记录输入/输出转为新展示结构，旧组件文件与旧文案键删除。旧 spec session-context-raw-search 文首标注已被 History 取代并移除。
