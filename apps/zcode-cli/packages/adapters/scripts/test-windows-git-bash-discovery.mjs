#!/usr/bin/env node
/**
 * Windows Git Bash 发现接入适配器层后的验收：
 *   - resolveEffectiveBashShellSelection 走异步共享发现，并返回 git-bash selection/provider；
 *   - resolveExecutionCommand 异步解析出 git-bash 执行命令；
 *   - 已有 user-config / auto-detected 选择时不读取安装来源（不触发异步发现）；
 *   - 注入 exists 时默认隔离本机注册表与 Scoop 配置。
 *
 * 运行：`node --import tsx --test scripts/test-windows-git-bash-discovery.mjs`
 * （直接跑 src/ TypeScript，无需先 build。）
 */

import assert from "node:assert/strict";
import { win32 } from "node:path";
import test from "node:test";

const { resolveEffectiveBashShellSelection } = await import("../src/exec/bash-shell-provider.js");
const { resolveExecutionCommand } = await import("../src/exec/execution-command.js");

function installationFiles(root) {
  return [
    win32.join(root, "bin", "bash.exe"),
    win32.join(root, "cmd", "git.exe"),
    win32.join(root, "git-bash.exe"),
  ];
}

function isolatedDiscovery() {
  const counters = { registryCalls: 0, textFileCalls: 0 };
  return {
    counters,
    gitBashDiscovery: {
      readRegistryInstallRoots: async () => {
        counters.registryCalls += 1;
        return [];
      },
      readTextFile: async () => {
        counters.textFileCalls += 1;
        throw Object.assign(new Error("Missing fixture file"), { code: "ENOENT" });
      },
    },
  };
}

test("Scoop 安装被异步发现并映射到 selection、provider 与执行命令", async () => {
  const scoopRoot = "E:\\ScoopUser";
  const root = win32.join(scoopRoot, "apps", "git", "current");
  const bashPath = win32.join(root, "bin", "bash.exe");
  const executables = new Set(installationFiles(root));
  const isolated = isolatedDiscovery();
  const options = {
    env: { SCOOP: scoopRoot },
    gitBashDiscovery: isolated.gitBashDiscovery,
    exists: (path) => executables.has(path),
    platform: "win32",
  };

  const resolution = await resolveEffectiveBashShellSelection(options);
  assert.deepEqual(resolution.selection, {
    dialect: "git-bash",
    display: { name: "Git Bash" },
    id: "auto:git-bash",
    label: "Git Bash",
    path: bashPath,
    source: "auto-detected",
  });
  assert.deepEqual(resolution.provider, {
    dialect: "git-bash",
    envOverlay: { GIT_EDITOR: "true", SHELL: bashPath },
    file: bashPath,
    shell: false,
  });
  assert.deepEqual(
    await resolveExecutionCommand(
      { mode: "shell", command: "printf ok", shellProfile: "posix-bash" },
      options,
    ),
    {
      args: ["-c", "-l", "printf ok"],
      cwdDialect: "git-bash",
      envOverlay: { GIT_EDITOR: "true", SHELL: bashPath },
      file: bashPath,
      shell: false,
      usesLoginShell: true,
    },
  );
});

for (const source of ["user-config", "auto-detected"]) {
  test(`已有 ${source} 选择时不读取安装来源`, async () => {
    const bashPath = "E:\\SelectedGit\\bin\\bash.exe";
    let probeCalls = 0;
    const isolated = isolatedDiscovery();
    const override = {
      dialect: "git-bash",
      display: { name: "Git Bash" },
      path: bashPath,
      source,
    };
    const options = {
      env: { SCOOP: "D:\\OtherScoop" },
      gitBashDiscovery: isolated.gitBashDiscovery,
      exists: (path) => {
        probeCalls += 1;
        return path === bashPath;
      },
      platform: "win32",
    };

    // 用户选择和 runtime 快照已有确定的路径；异步发现不能重新读取安装来源覆盖它。
    const resolution = await resolveEffectiveBashShellSelection({ ...options, override });
    assert.equal(resolution.selection.dialect, "git-bash");
    assert.equal(resolution.selection.path, bashPath);
    assert.equal(resolution.selection.source, source);
    assert.equal(resolution.provider.file, bashPath);
    assert.equal(resolution.provider.shell, false);
    const command = await resolveExecutionCommand(
      {
        mode: "shell",
        command: "printf ok",
        shellProfile: "posix-bash",
        shellOverride: override,
      },
      options,
    );
    assert.equal(command.file, bashPath);
    assert.equal(command.shell, false);
    assert.equal(isolated.counters.registryCalls, 0);
    assert.equal(isolated.counters.textFileCalls, 0);
    if (source === "auto-detected") assert.equal(probeCalls, 0);
  });
}

test("注入 exists 时默认发现不混入本机注册表或 Scoop 配置", async () => {
  const resolution = await resolveEffectiveBashShellSelection({
    env: {
      ProgramData: "E:\\ProgramData",
      SystemDrive: "E:",
      USERPROFILE: "D:\\Users\\dev",
    },
    exists: () => false,
    platform: "win32",
  });

  assert.equal(resolution.selection.dialect, "legacy-shell");
  assert.equal(resolution.provider, undefined);
});
