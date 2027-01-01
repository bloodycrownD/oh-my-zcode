---
date: 2027-01-01
---

# 上游选择性回合（upstream-selective-backport）PRD

## 背景

上游 ZCode 从 omz 的分叉点 v3.14.3（`29628c9a`，2026-09-23）推进到 v4.2.0（`82a618d4`，2026-12-07），共 10 个整树同步提交。omz `main`（现为 beta 线，`1.0.11-beta`）只回合过上游 v3.15.1 的 30 项修复与 v3.16.2 的 4 项（U1–U4），此后未吸收任何上游功能。

2026-01-01 盘点结论（方法：按上游每个版本提交新增的 `docs/issues`、`docs/plans`、`docs/specs` 整理清单，再用源码路径/标识符在 omz 中核对存在性）：

- 上游新增的功能（远程连接向导、数据同步、预装文档工具链、Gen UI/插件 UI、Session Control 等）omz 均无。
- 上游 `docs/issues` 中带 `-legacy` / `mcp-settings-legacy` 的工单多数为 `needs-triage`，即**上游登记但未修**，不是可回合的补丁。
- 一批缺陷的代码路径在 omz 中存在（omz 很可能同样带病），其中只有少数上游有现成补丁。

## 用户拍板（2026-01-01）

1. 不看 UI 改版，只看底层新增功能与重构；是否纳入远程开发、数据同步等大块由用户另行决定。
2. 本轮只做两步：
   - **步骤 1**：4 条可修缺陷——运行时关闭后标题请求继续（上游 v3.17.1 定点补丁）、超限图片暴露内部错误码、生产暴露模型轨迹测试 Store、插件目录后台刷新吞掉前台错误（后三条上游未修，omz 自补）。
   - **步骤 2**：移植上游 v3.17.1 的设置页「个性化」，按 omz 规则改为**自动保存**。
3. 以下按既有产品决策**不采用**（三态之「用户拍板不做」）：登录/官方端点、Relay V2 登录配对、闲时任务、会话分享、遥测、上游记忆功能。
   - **步骤 3**（同日追加）：移植上游 Windows Git Bash 发现，见 `features/windows-git-bash-discovery/`。
4. 待用户决定：ToolSearch（曾被明确删除）、推理签名修复持久化、官方插件 seed 异步化、ApplyPatch 独立工具、Session Control、Context composition、Windows 原生运行时宿主。

## 范围外（未实现，非拍板不做）

- 上游同批的「工作流关闭时排空在飞操作（trackOperation / drain）」：会让 close 变为等待，有挂死风险，本轮未搬。
- `goal-summary-title.ts` 在 `model_error` 时仍会写兜底标题（关闭导致的 reject 路径未单独处理）。
- 设置同步服务（`settingsSyncService`）用无锁 `copyFile` 写同一个 `~/.omz/AGENTS.md`，与自动保存并发时存在交错风险，概率低，未处理。

## 验收

- 4 条缺陷各有自动化用例并登记进根 `test:v4-perf`。
- Git Bash 发现：共享模块 51 例、集成终端 3 例、CLI 异步映射 4 例；本机 Scoop 安装实测返回有效路径。
- 个性化：服务层读写用例 + 自动保存状态机用例；中英文案键集一致。
- 根 `pnpm typecheck`、架构检查通过；改动文件零新增 lint 告警。
