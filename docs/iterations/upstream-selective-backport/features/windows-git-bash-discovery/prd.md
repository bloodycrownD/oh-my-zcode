# Windows Git Bash 发现

## 背景

omz 在 Windows 上查找 `bash.exe` 有两份重复的同步实现：CLI 的 Bash 工具（`adapters/src/exec/bash-shell-provider.ts`）和桌面集成终端的 shell 列表（`services/src/system/integratedTerminalShells.ts`）。两处都只看 `C:\Program Files\Git` 和 PATH 上第一个 `git.exe` 的上级目录。Git for Windows 装在 Scoop、自定义盘符、只在注册表留有安装记录，或 PATH 上第一个 git 只是 shims 代理时，Bash 工具会回落到系统 shell，集成终端不出现 Git Bash。

## 用户拍板（2026-01-01）

把上游的 Windows Git Bash 发现作为下一个移植项（「它比较简单」）。

## 产品规则

- 发现顺序沿用上游：固定目录 → PATH 上的 git → PATH 上的 `git-bash.exe` → `ProgramFiles*`/`GIT_INSTALL_ROOT` → 注册表 `GitForWindows\InstallPath` → Scoop（环境变量、`config.json`、shims 目录、用户 scoop 根）→ Chocolatey 工具根。
- PATH 上第一个 git 没有配套 Bash 时继续看后面的 git，不再直接失败。
- 来源标签只有 `system`（固定目录、环境变量、注册表、Scoop 配置）与 `path`（从 PATH 推断），集成终端的选项 id/label/来源映射不变。
- 除固定目录外，安装根必须同时具备 `bin\bash.exe`、`cmd\git.exe`、`git-bash.exe` 才算有效安装（与上游一致）。
- 不改 shell 选择策略：没有 Git Bash 时仍按原逻辑回落到系统 shell（上游 v4.2 回落到 CMD 的改动不在本次范围）。

## 状态所有者

- 发现逻辑唯一所有者：`packages/shared/src/node/windowsGitBashDiscovery`（受管模块，`requires: []`），经 `@zcode/shared/node` 公开 `discoverWindowsGitBash`。
- 调用方只负责把 `env`、`platform` 和可选的注入项（`isExecutable`、`readRegistryInstallRoots`、`readTextFile`）传进去，不再各自实现查找。

## 验收场景

1. Git 装在 `E:\App\Scoop\apps\git\<版本>` 且 PATH 首个条目是 `mingw64\bin`：返回该版本目录下的 `bin\bash.exe`，来源 `path`。
2. PATH 首个 git 是 Scoop shims 代理、其后才是真实安装：跳过代理，找到真实安装。
3. PATH 条目带引号：引号被剥掉后仍能命中。
4. 仅注册表有安装记录、PATH 与固定目录都没有：返回注册表路径，来源 `system`。
5. 注册表读取失败：不报错，继续后面的线索。
6. 安装根缺少 `cmd\git.exe` 或 `git-bash.exe`：拒绝该根。
7. 非 Windows 平台：返回 `undefined`，集成终端列表为空。
8. 集成终端 shell 列表在 Windows 上第一项是 CMD，其后（若发现）是 Git Bash。
