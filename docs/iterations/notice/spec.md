---
date: 2026-12-28
---

# Notice：会话级 agent 便签技术规格（SPEC）

## 需求来源与目标

- 需求来源：用户口述（2026-12-28 对话）。
- 目标：提供一个由 agent 自己维护的纯文本便签。agent 通过工具 `Notice(action: "read" | "write", content?)` 读写；内容在界面上对用户可见；对 agent，便签内容**每一轮都跟在用户输入之后一起发送**，用于承载「写代码要用 either」这类需要持续遵守的小约定。
- 与待办的区别：待办是进度记录；Notice 是每轮都要被提醒的规则片段。
- 非目标：不做项目级/工作区级便签；不做用户手动编辑；不做多条便签、不做分类与标题；不改变待办工具。

## 已确认的产品决定

| 决定       | 结论                                                                                               |
| ---------- | -------------------------------------------------------------------------------------------------- |
| 作用域     | 按会话。同一会话的所有轮次共享一份；不跨会话、不跨工作区                                           |
| 注入方式   | 每轮一次，只在构造请求时注入，放在本轮用户输入之后；不落库、不进入持久化消息历史，历史消息里不重复 |
| 上限       | 4,000 字符（`NOTICE_MAX_CHARS`）；`write` 超限直接被输入校验拒绝                                   |
| write 语义 | 整份覆盖；`read` 返回全文；内容为空时不注入                                                        |
| UI         | 只读展示，agent 写入后实时刷新；用户编辑留作后续                                                   |
| 权限       | 低风险、不需要确认，与待办工具一致                                                                 |

## 数据所有权与持久化

- **唯一所有者**：会话库里的 session entry，类型 `runtime/notice`（`SESSION_ENTRY_NOTICE`），`data` 为 `{ content: string }`。每次 `write` 追加一条新 entry，读取取该类型最后一条；不提供删除，清空即写入空字符串。
- 运行时不缓存第二份真相：每轮注入前从会话库读取最后一条。写入频率低、读取是一次主键查询，不值得为省这次查询引入需要失效的内存副本。
- 读写都经 `SessionStorePort` 的可选方法 `sessionEntries` / `saveSessionEntry`；宿主没有实现这两个方法时，工具返回明确的配置错误而不是静默成功。
- fork 子会话是否继承便签取决于既有 session entry 的 fork 复制规则，本规格不做特殊处理。

## 工具契约

- 名称 `Notice`，单一工具，入参 `{ action: "read" | "write", content?: string }`（strict）。`action="write"` 时 `content` 必填且不超过 4,000 字符；`action="read"` 时忽略 `content`。
- 出参统一为 `{ action, content, charCount, summary }`：`read` 的 `content` 是当前便签（没有则为空串）；`write` 的 `content` 是刚写入的内容。`summary` 是给模型看的一句话（例如已保存、将在下一轮随用户输入发送）。
- 元数据：`readOnly: false`、`destructive: false`、`concurrentSafe: false`（整份覆盖，并发写会互相覆盖）、`sideEffectScope: "session"`、`riskLevel: "low"`、`needsApproval: false`、权限标识 `notice.write`，`alwaysAllowPatternSources: ["toolName"]`。
- 注册：加入内置工具列表，不做端口门控；加入 `SORTED_PROVIDER_TOOL_NAMES` 保持工具顺序稳定。Explore 子代理的只读工具白名单不加入；工作流子运行时与 actor 沿用默认（可用）。

## 每轮注入

- 位置：`runRegularTurnLoop` 在构造请求之前、与 `output_style` 同一处；仅在该轮第一个模型步（`modelStepCount === 0`）且不是输出续写恢复时注入，因此一轮只出现一次，并位于本轮用户输入之后。
- 形态：`systemReminderAttachmentEntry("notice", body)`，`notice` 登记为 per-request 来源（channel `current_turn`、lifecycle `per_current_turn`、provider 可见）。附件只存在于本轮的请求条目里，不落 session。
- 正文：固定一句说明 + 便签原文，让模型知道这是它自己写下的、需要持续遵守的内容：
  `This is the notice you wrote for this session. Keep it in mind and follow it in this turn.` + 空行 + 原文。
- 便签为空、工具不可用、或读取会话库失败时不注入并记一条 debug 日志；读取失败不阻断本轮。
- 与上下文压缩的关系：附件是本轮条目，位于保护区边缘，不参与步骤 1 的移除；便签上限 4,000 字符，不会成为占用主体。

## UI 展示

- 会话快照增加 `notice: string | null`（additive，默认 `null`）；`Notice` 的 `write` 成功返回后，投影层从 `ToolCallResult` 事件里取出参 `content`，发一条 `state.updated` 增量。`read`、失败结果与其它工具不产出增量；空串原样透传。
- 冷恢复与待办同一条路径：打开/恢复会话时重放事件日志，`notice` 由最后一条 `write` 结果重建，不另读会话库。
- 状态面板在「进程」之外增加一块「便签」：原文按原样换行、只读、可选中复制；内容为空或纯空白时不显示，也不计入「面板有内容」。
- 顶部摘要胶囊把「便签」作为最低优先级的一项：没有 Git、目标与运行中任务时，它是用户点开面板看到便签的唯一入口。

## 事件顺序

```text
agent 调用 Notice(write)
  → handler 校验入参 → sessionStore.saveSessionEntry(runtime/notice)   ← 唯一写入路径
  → ToolCallResult 事件 → v4 投影 state.updated { notice }              ← UI 实时刷新
下一轮 runRegularTurnLoop 第一个模型步
  → sessionStore.sessionEntries 取最后一条 → 非空则追加 notice 附件 → 构造请求发出
```

## 测试用例

- T-N1 — blocking: yes — 契约：入参 strict；`write` 缺 `content` 或超过 4,000 字符被拒绝；`read` 不带 `content` 合法；出参结构一致。
- T-N2 — blocking: yes — 处理器：`read` 没有便签返回空串、有便签返回最后一条；`write` 追加一条 entry 且 `read` 立刻读到新内容；宿主缺少 session entry 端口时返回配置错误。
- T-N3 — blocking: yes — 注册与顺序：`Notice` 在内置工具列表中，模型可见；在 `SORTED_PROVIDER_TOOL_NAMES` 内。
- T-N4 — blocking: yes — 注入：`notice` 是 per-request 来源且 provider 可见；正文构造在空内容时返回空串、非空时包含原文；含嵌套 `<system-reminder>` 标签时被中和。
- T-N5 — blocking: yes — 协议与 UI：快照与增量的 `notice` 字段可解析、缺省为 `null`；`Notice` 工具结果投影出 `state.updated { notice }`；状态面板有内容时显示、为 `null` 时不显示。

## 风险与回滚

- 提示注入：便签由模型自己写入，用户可在界面看到全文；来源固定为当前会话的 agent。
- 覆盖冲突：整份覆盖语义简单明确；并发写由 `concurrentSafe: false` 交给执行器串行化。
- 回滚：全部改动在 `beta/context-compression` 之后的提交里；工具、注入、协议字段三者互相独立，可分别回退；已写入的 `runtime/notice` entry 留在会话库中无害。
