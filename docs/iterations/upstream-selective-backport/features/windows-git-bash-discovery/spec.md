# Windows Git Bash 发现 — 技术规格

## 来源

上游 v3.15 起（`packages/shared/src/node/windowsGitBashDiscovery`，280 行，原样移植）；消费者改动取自上游 `bash-shell-provider.ts`、`execution-command.ts`、`integratedTerminalShells.ts`、`systemService.ts` 中与发现相关的 hunk。

## 模块与接口

| 位置                                                            | 作用                                                                                                                                                                                                |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/shared/src/node/windowsGitBashDiscovery/discovery.ts` | `discoverWindowsGitBash(options): Promise<WindowsGitBashInstallation \| undefined>`；只用 node 内置模块，注册表读取经系统 PowerShell 只读固定键（3 秒超时、64 KB 上限），安装记录文件读取有大小上限 |
| `packages/shared/src/node/windowsGitBashDiscovery/types.ts`     | `WindowsGitBashInstallation { path; source: "system" \| "path" }`、`WindowsGitBashDiscoveryOptions { env; platform; isExecutable?; readRegistryInstallRoots?; readTextFile? }`                      |
| `packages/shared/src/node.ts`                                   | 对外导出 `discoverWindowsGitBash` 与两个类型                                                                                                                                                        |
| `architecture-policy.yaml`                                      | 受管模块 `windows-git-bash-discovery`，公开入口 `contract.ts`（上游清单误登记为不存在的 `index.ts`，omz 已改正）                                                                                    |

## 异步化传播

发现需要异步 IO，因此以下同步接口改为返回 Promise。所有调用点原本就在异步上下文内，未扩散到题面列出的文件之外。

| 文件                                                                          | 改动                                                                                                                            |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `apps/zcode-cli/packages/adapters/src/exec/bash-shell-provider.ts`            | `resolveEffectiveBashShellSelection` 改为 async；新增 `gitBashDiscovery?` 选项；删除旧的固定目录常量与从 git.exe 推断的两个函数 |
| `apps/zcode-cli/packages/adapters/src/exec/execution-command.ts`              | `resolveExecutionCommand` 改为 async，透传 `gitBashDiscovery?`                                                                  |
| `apps/zcode-cli/packages/adapters/src/exec/node-execution-adapter-process.ts` | `prepareChildSpawn` 内两处调用加 `await`                                                                                        |
| `apps/zcode-cli/packages/bootstrap/src/app/create-app.ts`                     | `resolveDefaultShellSelection` 改为 async（`resolveInitialShellSelection` 原本就 await）                                        |
| `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/server-operations.ts`   | `resolveProtocolBashShellSelection` 改为 async，调用点 `await`                                                                  |
| `packages/services/src/system/integratedTerminalShells.ts`                    | 替换为上游异步版本，删除重复实现                                                                                                |
| `packages/services/src/system/systemService.ts`                               | `listIntegratedTerminalShells` 透传 `gitBashDiscovery` / `isExecutable`                                                         |

## 事件顺序（Bash 工具一次执行）

```mermaid
sequenceDiagram
  participant E as node-execution-adapter-process
  participant R as resolveExecutionCommand
  participant S as resolveEffectiveBashShellSelection
  participant D as discoverWindowsGitBash
  E->>R: await resolveExecutionCommand(command)
  R->>S: await resolveEffectiveBashShellSelection(env, platform)
  S->>D: await discoverWindowsGitBash({env, platform})
  D-->>S: { path, source } 或 undefined
  S-->>R: provider + selection（git-bash / legacy-shell）
  R-->>E: resolvedCommand
  E->>E: 用 resolvedCommand 的 shell/file 拼命令并 spawn
```

## 注入边界

- `exists`（CLI 旧的同步可执行检查）注入给 `isExecutable` 时，同时关闭注册表与安装记录文件读取，避免测试或隔离布局混入本机线索；与上游一致。
- 生产调用方（`create-app`、`server-operations`、`execution-command`）都不传 `exists`，注册表线索在生产中完整生效。
- `command.execution` 已解析出 `resolvedShell` 时的第二次 `resolveExecutionCommand` 调用不再触发现（直接复用）。

## 测试

| 文件                                                                           | 数量 | 覆盖                                                                                                           |
| ------------------------------------------------------------------------------ | ---- | -------------------------------------------------------------------------------------------------------------- |
| `packages/shared/test/windowsGitBashDiscovery.test.ts`                         | 51   | 发现顺序、来源标签、引号 PATH、shims 代理跳过、注册表成功/失败、Scoop 四种线索、Chocolatey、缺件拒绝、非 win32 |
| `packages/services/test/integratedTerminalShells.test.ts`                      | 3    | CMD 在首、Git Bash 追加、无 Git Bash                                                                           |
| `apps/zcode-cli/packages/adapters/scripts/test-windows-git-bash-discovery.mjs` | 4    | 异步后的 CLI 解析映射到 `git-bash` 选择、发现结果为空时回落                                                    |

三个测试均已登记进根 `test:v4-perf`（显式链，不登记不会执行）。

## 实机

本机 Git 由 Scoop 安装在 `E:\App\Scoop\apps\git\2.45.1`。新发现返回 `E:\App\Scoop\apps\git\2.45.1\bin\bash.exe`（`source: "path"`），文件存在。本机旧逻辑恰好也能经 PATH 推断命中同一文件，因此实机只验证了返回有效路径，漏检场景靠注入用例覆盖。

## 未做

- 上游 v4.2 在找不到 Git Bash 时回落到 CMD 的改动（与发现无关）。
- 上游 `resolveExecutionCommand` 的其余改动。
