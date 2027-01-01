---
date: 2027-01-01
title: 上游 v4.2.0 盘点与选择性回合：四条缺陷修复 + 设置页个性化
keywords: 上游同步, 上游盘点, 选择性回合, 个性化, 自动保存, shutdownSignal, beta 线
abstract: 拉取上游 ZCode 到 v4.2.0 后与 omz 对比：omz 只回合过 v3.15.1 的 30 项与 v3.16.2 的 4 项修复，上游新功能全部没有；上游 issue 文档里大量是登记未修。用户拍板先做 4 条缺陷修复与个性化设置分区，不看 UI 改版。已在分支 fix/upstream-selective-backport 完成并通过门禁，留痕在 docs/iterations/upstream-selective-backport/。
---

user:
帮我拉取 zcode 的代码，看看更新了什么，然后和 omz 对比下，看看增加了哪些功能，哪些是 bug 修复。

assistant:
在 `.reference/ZCode` 里 fetch，并把最新分支检出到 `.reference/ZCode-main`（旧目录有 1 万多处本地改动，没动）。omz 分叉自上游 v3.14.3 的开源子集（7060 文件，无 docs），之后上游 10 个同步提交到 v4.2.0。按每个版本提交新增的 issue/plan/spec 文档整理清单，再用源码路径在 omz 核对。结论：omz 没吸收任何上游新功能；远程连接、数据同步、预装文档工具链、Gen UI/插件 UI、session-control/design-runtime/plugin-api 包全无；Electron 上游 44.7.0、omz 41.0.3。

user:
现在 omz beta 线合并到稳定线你知道吧？

assistant:
核实：main 与 beta/context-compression 同指 49dd57a2（1.0.11-beta），main 就是 beta 线；之前把 main 当旧稳定线的说法已过时。

user:
有哪些 bug 可以修？Gen UI/插件 UI/Design 模式好移植吗？个性化提示词能移植吗？不看 UI，底层新增了哪些功能和重构？

assistant:
四路并行调查。bug：15 条候选逐条在 omz 验证，上游有现成补丁的只有 3 条（标题请求关闭后继续、推理签名、插件 seed 阻塞），另 4 条可自补（图片错误码、测试 Store 门禁、插件来源错误被覆盖、文件树 tooltip）；`-legacy`/`mcp-settings-legacy` 工单是上游登记未修。Gen UI 与插件 UI 难度高且依赖插件沙箱与外部插件仓库，Design 模式中等。个性化即上游 v3.17.1 的设置页「个性化」，omz CLI 已读 `~/.omz/AGENTS.md`，只差入口，难度低。底层值得单独移植：ApplyPatch+命令判定、Session Control、Context composition、SQLite 迁移、Windows 原生宿主、MCP 增强。

user:
12 做吧。session control 是什么工具？Context composition 干什么的？Windows 原生支撑呢？那几组好迁移吗？

assistant:
按 agile-dev 流程：建分支 `fix/upstream-selective-backport`，两路只读探索后三路实现子代理并行（CLI 关闭信号；三条 UI 修复；个性化）。探索报告称 `beginShutdown` 有早退，实际没有，以代码为准。项目规则要求设置页自动保存，因此个性化不照搬上游的保存/取消，改为防抖 600ms + 最长 2s + 失焦/卸载 flush，失败 toast 并回滚；服务层用 `withFileLock` + `atomicWritePrivateTextFile`，路径每次调用解析且只认 HOME/USERPROFILE。

桌面实机验收（隔离环境：临时 HOME + `ZCODE_DESKTOP_USER_DATA_DIR`，dev 实例自带 9229；驱动脚本 `.cu-shots/e2e-personalization.mjs`）：个性化出现在「Agent 能力」首项、无保存按钮；输入后防抖落盘到 `<HOME>/.omz/AGENTS.md`、切走再回来内容保留、失焦保存、把文件换成目录制造写入失败后 toast「保存失败，已恢复为上次保存的内容」且编辑器回滚、30 万字符超限显示提示且不写文件。四条缺陷修复未做实机验证（均为边界路径）。

提交：4c8dc02f（关闭信号）、c2e53c2f、bad3780a、f6d67517（三条 UI 修复）、2a092a20 与 7ecbfab0（个性化）、41784874（用例登记进 test:v4-perf）。门禁实跑：根 typecheck 通过、架构检查 0 违规、i18n 键集一致（5638）、新测试 31 例通过（1 例 Windows 跳过）、改动文件零新增 lint 告警。

assistant:
对用户追问的回答：Session Control 是给模型的跨会话操作工具（8 个通用 + 4 个桌面），移植中偏高，App 位置依赖 omz 没有的反向 RPC 与 Host 扩展体系；Context composition 是「这次请求 token 花在哪」的明细分类，核心分类器中等、协议暴露难；Windows 原生支撑分三块，Git Bash 发现易、运行时宿主中偏高、入口 shim 依附预装工具体系不建议。MCP 增强只有传输错误分类、资源订阅、Node fallback 自包含；指令文件与提示快照挂在大改的上下文公告系统上，中等；回合稳定性里只有中断标记、隐藏提醒持久化、复读守卫是通用修复，其余绑定已移除能力。

user:
先 electron 测试吧。

assistant:
隔离环境（临时 HOME + `ZCODE_DESKTOP_USER_DATA_DIR`，dev 实例自带 9229）实机验收个性化：入口、防抖落盘、切走保留、失焦保存、写入失败 toast + 回滚、超限提示，全部通过。四条缺陷修复未实机验证（边界路径）。收尾按仓库路径前缀匹配关掉 Electron，再按命令行确认后关掉 vite/tsup/concurrently。

user:
把 git 那个优化加上吧，它比较简单。

assistant:
理解为 Windows Git Bash 发现（非默认目录下找 bash.exe）。上游模块 280 行在 `packages/shared`，自包含；omz 有两份重复的同步查找（CLI Bash 工具、集成终端）。发现是异步的（要调 PowerShell 读注册表），因此 `resolveEffectiveBashShellSelection`、`resolveExecutionCommand`、`resolveProtocolBashShellSelection`、`resolveDefaultShellSelection` 改为 async；调用点都在异步上下文内（`prepareChildSpawn` 等），没有额外扩散。子代理实现 4 个提交 + 我改正模块公开入口 1 个提交（上游清单登记了不存在的 index.ts）。测试：共享 51 例、服务 3 例、适配器 4 例，登记进 test:v4-perf。门禁：根 typecheck 通过、架构检查 0/0、改动文件零 lint 告警。实机：本机 Scoop Git 在 E 盘，新发现返回 `E:\App\Scoop\apps\git\2.45.1\bin\bash.exe`；旧逻辑在本机恰好也能命中，漏检场景靠用例覆盖。行为差异：非固定目录要求 `bin\bash.exe`+`cmd\git.exe`+`git-bash.exe` 三件套；PATH 首个 git 无 Bash 时继续向后找。提交：bab319e4、480a59f0、b8c76eee、db78c8f7、2bf0e7b2。
