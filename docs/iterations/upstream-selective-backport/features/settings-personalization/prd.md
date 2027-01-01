---
date: 2027-01-01
dependency: iterations/upstream-selective-backport/prd.md
---

# settings-personalization Feature PRD

## 背景与变更动机

上游 v3.17.1 在设置页加入「个性化」：用户写一段全局自定义指令，保存到用户目录的 `AGENTS.md`，对本机所有后续会话生效。omz 的 CLI 早已把 `~/.omz/AGENTS.md` 当作用户级指令注入上下文（上限 100 KB），只缺一个编辑入口。

## 范围说明（相对上游）

- **自动保存**：按 omz 设置页规则，不保留上游的「保存/取消」按钮；写入失败时 toast 并回滚到上次成功态。
- **路径**：`{HOME|USERPROFILE|homedir}/.omz/AGENTS.md`，与 CLI 读取路径一致；不走 `ZCODE_DESKTOP_HOME_DIR`。
- 仅桌面端可编辑；Web 端只显示提示。

## 影响模块与接口

- `ISettingService` 新增 `getUserInstructions()` / `saveUserInstructions(content)`。
- 共享常量 `USER_INSTRUCTIONS_MAX_BYTES`、`USER_INSTRUCTIONS_TOO_LARGE_ERROR_CODE`。
- 设置页「Agent 能力」分组首项新增「个性化」。

## 验收标准

- 输入后约 0.6 秒自动保存；失焦与离开分区立即保存。
- 保存成功后新会话读取到新内容；保存失败时提示并恢复上次保存内容。
- 超过 100 KB 时不保存并提示，用户可继续删减。
- 读取失败时不建立空基线，提供重试。

## 测试用例

- 服务层：缺失返回空、保存创建目录与文件、超限拒绝、连续保存保序、保存后立即可读。
- 自动保存状态机：防抖、最长等待、尾随保存、失败回滚、加载失败不建基线、超限不保存、UTF-8 计数、实例切换失效。
