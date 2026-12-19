# 上游同步 SOP

oh-my-zcode 是 [ZCode](https://github.com/zai-org/ZCode)（Apache-2.0）的 fork。本文件是**维护者操作手册**：把上游新版本同步进本 fork 时按顺序执行，不写背景故事。

红线：本 fork 的 phase 差异（遥测移除 / 品牌改名 / 不启用上游记忆功能）是产品决策，**同步上游时不许顺手回退**。遇到上游改动与这些差异冲突时，改上游适配层，不改决策。

---

## 1. 更新参照快照

参照快照在**本仓库根目录下的 `.reference/`**（`<repo>/.reference/`），只读，禁止从本仓库反向写入。

| 路径               | 内容                      | 本 fork 当前基线     |
| ------------------ | ------------------------- | -------------------- |
| `.reference/ZCode` | 上游 zai-org/ZCode 源码树 | v3.15.1 @ `aac47556` |

更新方式：把整个目录替换为目标上游版本的干净 checkout（例如 `git clone` 后 `git checkout <tag>` / `git checkout <commit>`），不要在旧快照上增量改。随后记下 commit，写进本文件的基线表格。

```bash
cd .reference/ZCode && git fetch --tags && git checkout <target>
```

快照更新后**不要**立刻动 fork 代码，先做第 2 步的影响面评估。

## 2. diff 与影响面评估

本 fork 的 tag 链（每个 tag 都是一次可回退的改造快照）：

| tag                        | 含义                                                |
| -------------------------- | --------------------------------------------------- |
| `baseline/v3.14.3`         | 上游 v3.14.3 快照导入点，之后所有提交都是 fork 差异 |
| `phase1/telemetry-removed` | 遥测/崩溃上报全链移除                               |
| `phase1/cr-fixed`          | Phase 1 评审修复收口                                |
| `phase2b/compact-removed`  | ZCode 原生压缩移除（历史 tag；该决策已于 2026-12 撤销） |
| `rollback/before-upstream-align` | 与上游对齐前：原生压缩恢复的起点（分支 `beta/context-compression`） |
| `v0.1.0`                   | 首个发布点（合规收口）                              |

两个变更面：

- **fork 改动面** = `git diff baseline/v3.14.3..HEAD --stat`（含未发布提交时用 `..HEAD`）。
- **上游变更面** = 两个参照快照目录之间的差异（各自是 git 仓库时用 `git -C <snapshot> log --oneline <old>..<new>` + `git -C <snapshot> diff --stat <old>..<new>`；不是 git 仓库时用 `git diff --no-index`）。

**交集判定是本步骤唯一要做的事**：把上游变更文件清单与 fork 改动文件清单求交，得到"两边都动过"的文件集。交集为空 → 本次同步对 fork 无侵入，只做门禁复核即可。交集非空 → 逐个交集文件读 diff，按第 3 步映射到 phase，逐个判定：

1. 上游改动是否落在 fork 已删除的代码上（遥测族 / 品牌字面量）——落在已删除面上，**丢弃**，不重放。压缩（compact）**不属于**已删除面：原生压缩已恢复，上游对它的改动按常规代码重放。
2. 上游改动是否落在 fork 新写的适配层（`adapters`、`bootstrap`、`ui`、`desktop`）——需要人工适配 + 回归测试。
3. 上游改动了 `preserveProviderStreamBoundaries` / raw-message / hostProcessLifetime 任一契约（见第 3 步硬约束）——停下来，先读硬约束再改。

结论落成一份"受影响文件 → 所属 phase → 处置（丢弃/逐字重放/人工适配）"清单，再开工。

## 3. 重放改造

按 phase 顺序映射，**后面的 phase 依赖前面的**：

| 顺序 | phase        | 同步时的处置                                                                                                                                                                                                                                                                                                                                                  |
| ---- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | 遥测移除     | 上游新增遥测/上报/ARMS/OTLP 接线一律不重放（已删族的复活=回退决策）。上游删除遥测代码时，fork 侧对应文件可能已是死代码，顺手清掉                                                                                                                                                                                                                              |
| 2    | 原生压缩（已恢复） | 上游对压缩/compact 的改动按常规重放，并重跑各包 `test:*compact*`。压缩文件若引用 fork 已删的遥测/工具搜索/代理列表，按「fork 删除前的同一上游版本」做最小适配，不把已删功能带回来                                                                                                                                                                                                     |
| 3    | 品牌改名     | 上游新增的 ZCode 字面量（包名、目录名、市场 id、`~/.zcode`）一律改写成 fork 词汇（`omz` / `oh-my-zcode` / `~/.omz` / `oh-my-zcode-official`）；官方市场 id 需保留旧 id 别名兼容。**改名只覆盖用户级 HOME 下的 `.zcode`**——工作区级 `<cwd>/.zcode` 与插件清单目录 `.zcode-plugin/` 跟随仓库内容、不参与品牌改名，刻意保留（见 `NOTICE.md` 零节「品牌改名」行） |
| 4    | 新增内容     | 常规上游代码                                                                                                                                                                                                                                                                                                                                                  |

### 硬约束

这些是 fork 内部发明或收紧的语义，**任何同步/重构都不得回退**：

- 旧版上下文工具（magic context）及其 `ctx_*` 工具、归档器专用的旁路模型请求已全部移除，不得复活。门禁：`apps/zcode-cli/packages/bootstrap/scripts/test-legacy-context-tool-removed.mjs`。
- 上游记忆功能（`memoryEnabled`）在本 fork 不启用：`packages/services/src/setting/settingService.ts` 的读取边界把开启值强制按关闭处理，不得改成透传。
- 旧回复里的 `§N§` 标签剥离（`packages/shared/src/text/legacy-section-tag.ts`）是数据兼容垫片，保留。

表中路径除已写全前缀者外，均为**包内相对路径**（根在 `apps/zcode-cli/packages/`）：`contracts/` 指 `contracts` 包，`core/` 指 `core` 包，`bootstrap/` 指 `bootstrap` 包。

## 4. 门禁清单

按顺序跑，全绿才算同步完成。Windows 提示：先 `set PATH=<repo>\node_modules\.bin;<node-24.14.0>;%PATH%`（Node 必须 24.14.0，见 `mise.toml`）。

| 门禁                            | 命令                                                                     | 判据                                                                                                                                    |
| ------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| 根类型                          | `pnpm typecheck`                                                         | 0 error                                                                                                                                 |
| CLI 类型                        | `pnpm --dir apps/zcode-cli typecheck`（= `turbo run typecheck`）         | 与基线同，无新增                                                                                                                        |
| desktop 类型                    | `pnpm typecheck:desktop-full`                                            | 差分模式：只看 `removed` 与新增 kind，基线既有错误不算回归                                                                              |
| lint                            | `pnpm lint`                                                              | 74 warnings / 0 errors（排除未跟踪快照 `.reference/**` 后；根 `.oxlintrc` ignorePatterns 含 `apps/zcode-cli`，CLI 子树另有 turbo lint） |
| knip                            | `pnpm knip`                                                              | 与前一提交 stash 对比**零新增**                                                                                                         |
| 格式                            | `pnpm fmt:check` / `oxfmt --check <改动文件>`                            | 改动文件零新增不合规（`.oxfmtrc` 已忽略 THIRD-PARTY-NOTICES.md / inventory.json；markdown 不在 oxfmt 范围）                             |
| 三方许可                        | `node scripts/licenses.mjs notices` 后 `node scripts/licenses.mjs check` | 包版本数变化 = 依赖真实变化；无 `Stale npm notice override`；check 通过（`reviewRequired` 15 项为既有基线）                             |
| 测试族                          | 各包 `package.json` 中的 `test:*` 脚本                                   | 全绿                                                                                                                                    |
| prompt-language 降级（host 侧） | `tsx --test packages/services/test/promptLanguageDegradation.test.ts`    | 全绿（旧 CLI -32601：read → supported:false/auto 无 path；update → 可读错误）                                                           |
| E2E                             | 隔离环境下跑（见第 5 节）                                                | 主链路一致，且**零污染**：不碰用户真实 `~/.omz` 会话库                                                                                  |

**发布前额外一条（sea-config 全 target 重建）**：`apps/zcode-cli/packages/cli/dist/sea-config-*.json` 是 SEA 打包的资产清单快照，逐 target 生成、**不进版本库**（`apps/zcode-cli/.gitignore` 忽略 `dist/`）。只重建部分 target 会留下上一版的陈旧清单（曾出现某个 workspace 包资产数为 0 的陈旧产物，发布后 SEA 起不来）。因此：发布任何 target 前必须对**全部 target** 重跑 SEA 构建，确认 `dist/` 下每个 `sea-config-<target>.json` 都包含当期包资产；发现陈旧文件直接删除后重建，不要就地编辑。

## 5. 已知不适配项

以下是"上游有、fork 没有 / fork 改了、上游没有"的已知项。同步时遇到它们，**不要**当成 bug 修回去。

| 项                                      | 事实                                                                                                                                                                                                                                            | 处置                                                                                                                                                                                                                                                                                                             |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 上游记忆功能 | 上游有默认关闭的记忆开关、设置分区与后台提炼；fork 已删除设置分区，并在设置读取边界把开关强制关闭 | **不要恢复**记忆设置分区，也不要删掉 `settingService.ts` 里的强制关闭逻辑（它是长期约定，不是待清理的残留） |
| 工具搜索 / 代理列表 | 上游的 ToolSearch（服务商侧工具检索请求头）与 AgentListing（给模型的子智能体目录附件）在 fork 已删除 | 恢复或重放上游代码时若引用它们，做最小适配绕开，不带回 |
| 对话分享 | 分享域已整体下线；上游分享相关代码（含分享时间线里的压缩行）不恢复 | 丢弃 |
| `scripts/bootstrap.mjs` 的 submodule 行 | 上游 `bootstrap.mjs:161` 有 `runGit(["submodule","update","--init","--recursive","apps/zcode-cli"])`（连带 `gitCommand` 常量与 `runGit` 函数）。phase-0 Step 1 已删；`apps/zcode-cli` 在 fork 里是普通目录                                      | 上游同步回来后**重新删掉这三处**                                                                                                                                                                                                                                                                                 |
| `scripts/check-workspace-freshness.mjs` | 脚本按上游 `origin/main` 设计。本 fork 若无 origin remote，默认跑法会在 `git fetch origin --prune` 硬失败退出 128                                                                                                                               | 无 remote 时用 `node scripts/check-workspace-freshness.mjs --no-fetch`（会跳过 behind-remote 与 behind-main 检查并打印"基线新鲜"）；配了 origin 的 fork 按原样跑                                                                                                                                                 |
| `pnpm -r ls` EMFILE                     | 本机 `node-linker=hoisted`、`node_modules` 1077 项时，`pnpm -r ls --prod --json --depth Infinity` 必现 `EMFILE: too many open files`（Node 直接并发读 981 个 package.json 正常，是 pnpm 自身 fd 累积）。`licenses.mjs notices` / `check` 都经它 | 临时把 `scripts/third-party-npm.mjs` 的 `readWorkspaceProductionGraph` 改成"按 `pnpm -r ls --depth -1` 列出的项目逐个 `pnpm --filter <name> ls --prod --json --depth Infinity` 串行跑"，跑完**回滚**（与 s12 同做法）。注意 `pnpm -C <dir> ls` / `cd <dir> && pnpm ls` 在本机返回**空依赖树**，必须用 `--filter` |
| `pnpm -C` 空树                          | 同上：workspace 包用 `-C` 或 cwd 进去跑 `ls`，只回项目自身、无 dependencies；用 `pnpm --filter <name>` 才有完整树                                                                                                                               | 排查依赖图时统一用 `--filter`                                                                                                                                                                                                                                                                                    |
| `knip` 计数口径                         | 历史上出现过 742 / 719 / 718 / 676 等不同数——口径不同（分类和 vs 行数）与存量漂移都算在内                                                                                                                                                       | 判据只用"与前一提交 stash 对比零新增"，不要用绝对数当门禁                                                                                                                                                                                                                                                        |
| desktop 完整构建                        | 基线 `tsc` 有既有错误，门禁是差分模式（基线快照在 `scripts/desktop-typecheck-baseline.txt`）                                                                                                                                                    | 不要试图把基线错误清零                                                                                                                                                                                                                                                                                           |

## 6. omz 自有的存储层改动（上游同步时保留）

- 迁移 `0025_omz_part_text_search_index`（`apps/zcode-cli/packages/adapters/src/storage/session-store/migrations/0025-omz-part-text-search-index.ts`）：History 跨会话 grep 的正文部分索引。上游若也新增 0025，编号重复但 id 不冲突（迁移按 id 记账、按列表顺序执行），无需处理。
- `SessionStorePort.searchSessionText`（可选方法）与 adapters 的 `messageRepository.searchSessionText`：对话正文关键词检索。只搜 user/assistant 的 text part，依赖上面的索引；查询在会话数不超过 64 时不强制走该索引。
