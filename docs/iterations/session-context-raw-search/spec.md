> 注：该工具（`ReadSessionContext`）已于 2026-12-18 被 `History` 工具取代并移除，本文档仅作历史记录。

# ReadSessionContext 原始消息检索改造

## 背景

`ReadSessionContext` 目前把目标会话清洗后交给当前会话模型做「lite 抽取」（超过 80,000 字符按 28,000 字符切块，最多 5 块串行抽取后再综合一次），再返回模型摘要。对 agent 使用来说代价明显：

- 一次调用最多触发 6 次串行主模型请求（实测 50–90 秒），期间没有中间输出；用户停止后工具以 `TOOL_CANCELLED` 失败，表现为「无返回」。
- 摘要有损、不可核对、不可续读；agent 无法指定看哪条消息或翻页。
- 纯只读的「读另一个会话」本应是确定性、低延迟的操作。

## 目标

把 `ReadSessionContext` 改成 **确定性原始消息检索**（类 grep），不调用任何模型：

- 默认 `strategy="relevant"`：按 `query` 关键词（或正则）在目标会话活跃消息中检索，返回命中消息的原始文本片段；可选包含命中前后若干条上下文消息（`context`）。
- `strategy="handoff"`：按原样返回会话尾部（或指定锚点前/后）的原始消息，用于续接上下文。
- 提供确定性分页：`limit` + 返回的 `nextCursor` / `beforeMessageId` / `afterMessageId` 续读。
- 输出受字符预算约束（`maxTokens` → 字符预算），超限明确标记 `truncated` 并给出续读入口。

## 非目标

- 不做模型总结、不做语义改写、不调用 lite/主模型抽取。
- 不改 `#sess_*` 引用的注入与提醒机制（只改提醒文案，去掉「lite 模型抽取」的暗示）。
- 不改权限（`session.context.read`）、只读属性、`ReadSessionContext` 工具名与 UI 渲染器种类。

## 状态所有权与边界

- 数据所有者仍是持久化会话存储（`SessionStorePort.getSession` / `SessionStorePort.messages`），本工具只读。
- 检索与格式化是 `core/session-context/read-session-context.ts`（编排/格式化）与 `core/session-context/transcript-assembly.ts`（匹配器、分页游标与预算内块拼接）的纯函数；工具执行器 handler（`core/tool/handlers/read-session-context.ts`）只做参数校验、读库、调用纯函数和组装输出。
- 活跃分支过滤沿用 `activeSessionMessages`（`selectActiveConversationBranch`），与运行时恢复同一口径。

## 输入契约（`ReadSessionContextInputSchema`，`strict`）

| 字段 | 类型 | 语义 |
| --- | --- | --- |
| `sessionId` | `sess_*` 字符串，必填 | 目标会话 |
| `strategy` | `"relevant" \| "handoff"`，默认 `"relevant"` | `relevant` 为检索；`handoff` 为尾部/锚点原始消息 |
| `query` | 字符串 1..4000，可选 | `relevant` 必填；空格分隔的关键词（全部命中才匹配，大小写不敏感默认）；`regex=true` 时是 JS 正则。`handoff` 忽略 |
| `regex` | 布尔，可选，默认 `false` | 把 `query` 当正则 |
| `caseSensitive` | 布尔，可选，默认 `false` | 大小写敏感 |
| `context` | 整数 0..10，可选，默认 `0` | 每个命中消息前后附加的邻居消息条数（类似 `grep -C`） |
| `limit` | 整数 1..100，可选 | `relevant` 每次最多返回的命中消息数（默认 10）；`handoff` 最多返回的消息数（默认 20） |
| `beforeMessageId` | 字符串，可选 | 仅考虑该消息之前的部分；`handoff` 表示从它往前读 |
| `afterMessageId` | 字符串，可选 | 仅考虑该消息之后的部分；`handoff` 表示从它往后读 |
| `cursor` | 字符串，可选 | 上一次返回的 `nextCursor`，从该命中位置继续检索 |
| `maxTokens` | 整数 1..12000，可选 | 输出字符预算 = `maxTokens * 4`，夹在 4000..48000；默认 6000 → 24000 字符 |

- 锚点 id 不在活跃消息序列中时返回 `status="failed"`，error 说明未找到该 message id。
- `regex=true` 且模式非法时返回 `status="failed"`，error 说明正则非法。
- `relevant` 缺少 `query` 时返回 `status="failed"`（模型可以自行纠正）。
- `beforeMessageId` 与 `afterMessageId` 同时出现且顺序无交集时返回空结果，不报错。

## 输出契约（`ReadSessionContextOutputSchema`，`strict`）

保留原有字段：`status`（`success|not_found|failed`）、`sessionId`、`title?`、`directory?`、`path?`、`strategy`、`query?`、`source`（`local|none`）、`content`、`messageCount`、`selectedMessageCount?`、`truncated`、`error?`、`references?`。新增：

- `matchCount?`: `relevant` 模式下搜索范围内的总命中消息数（不受 limit/cursor 影响）。
- `nextCursor?`: 还有更多命中可读时的续读令牌；把它原样传回 `cursor`。
- `query` 改为可选（`handoff` 可不传）。
- `references` 中的 `reason` 取值 `match | context | handoff`。
- `source` 不再出现 `lite`/`fallback`，统一为 `local`（未找到/失败为 `none`）。

## 检索语义

1. 读取目标会话全部消息并按活跃分支过滤（`activeSessionMessages`），跳过 `visibility="model-only"` 的用户消息；part 格式化沿用 `parts.ts` 的过滤（丢弃 reasoning、step-start、system-reminder 文本等），但把 preview 上限提高（text 4000、工具输入 2000、工具输出 4000、附件 4000），让命中片段尽量保留原文。
2. `relevant`：对范围内每条可读消息，用未截断的格式化正文（不含消息头/元数据）做匹配：
   - 关键词模式：`query` 按空白分词，**全部词**都以子串出现才算命中；
   - 正则模式：`new RegExp(query, caseSensitive ? "" : "i").test(text)`；
   - 命中列表按会话顺序保存（确定性）。
3. `cursor` 解码为命中列表的偏移；从该偏移取至多 `limit` 个命中，并围绕每个命中扩展 `context` 条邻居消息（在搜索范围内 clamp），去重后按会话顺序输出。
4. 组装文本时按字符预算逐条追加；预算不足时截断该条并停止。若命中未全部返回（受 `limit`/预算/截断影响），设置 `nextCursor` 指向第一个未完整返回的命中，并在 `content` 末尾给出续读提示；`truncated=true`。若命中列表已取尽且无截断，`truncated=false`。
5. 无命中时返回 `status="success"`、`matchCount=0`、`source="local"`，`content` 是带查询条件的说明（提示换关键词或改用 `handoff`），不是错误。

## handoff 语义

- 无锚点：在活跃消息尾部向前回取，按**从旧到新**的顺序输出，直到 `limit` 或字符预算耗尽；被跳过的更早消息使 `truncated=true`，`content` 末尾提示用 `beforeMessageId=<最早返回消息 id>` 继续向前读。
- `beforeMessageId`：在该锚点之前向前回取（规则同上）。
- `afterMessageId`：从该锚点之后向后取，最多 `limit` 条 / 预算内；若后面还有未返回消息，提示 `afterMessageId=<最后返回消息 id>`。
- 全部消息在预算内返回时 `truncated=false`。
- `handoff` 不调用模型、不做摘要。

## 失败语义

- 会话不存在：`status="not_found"`，`source="none"`，`content` 说明会话未找到（沿用 `formatLocalSessionNotFound`）。
- 存储读取异常：`status="failed"`，`source="none"`，保留 `messageCount=0` 等字段，`error` 为异常文本。
- 调用方取消（`abortSignal`）仍直接抛出，由执行器生成 `TOOL_CANCELLED`；本工具没有可返回的部分模型结果需求。
- 预算/参数校验失败不会 throw 到执行器，统一转换为 `status="failed"` 输出，让模型读到原因后自行修正。

## 兼容与影响面

- 输入仍是 `strict` 对象；旧调用参数（`sessionId/query/strategy/maxTokens`）全部被接受，`query` 语义从「自然语言描述」变为「关键词」，tool entry 描述与 model instructions 明确要求短关键词。
- 提醒文案 `buildReferencedSessionContextReminderBody` 改为建议用关键词调用，不再声称会做抽取。
- UI 渲染器 `packages/ui/src/ToolCallBlocks/renderers/read-session-context.tsx` 只读 `query`/`sessionId`/输出文本，`query` 可选时已有 fallback，无需改结构。
- `workflow-actor-tools.ts` 继续对 actor 禁用本工具，不变。
- 工具超时从 5 分钟可下调为 60 秒（纯本地检索）；`maxOutputBytes` 从 80,000 提升到 160,000 以容纳 48,000 字符预算的最坏 UTF-8 字节数。

## 验收与测试

- 新增 `apps/zcode-cli/packages/core/scripts/test-read-session-context-tool.mjs`（`tsx --test`），覆盖：
  1. 关键词 AND 命中、大小写不敏感、正则模式与非法正则失败；
  2. `limit` + `nextCursor`/`cursor` 分页遍历全部命中，`matchCount` 稳定；
  3. `context` 扩展、去重、范围（`beforeMessageId`/`afterMessageId`）；
  4. 预算截断、`truncated`、`nextCursor`、`references`；
  5. `handoff` 尾部、`beforeMessageId`/`afterMessageId` 续读与提示；
  6. 缺 `query`、未知锚点、非 `sess_` sessionId、会话不存在、`model-only` 用户消息与不可读 part 的过滤；
  7. 证明不会读取 `context.model`（不调用任何模型生成）。
- 工具入口的模型可读描述保留旧参数兼容说明，并明确关键词参数与续读方式。
