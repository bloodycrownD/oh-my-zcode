// 集成终端 Shell 枚举接入共享 Windows Git Bash 发现后的行为用例：
// CMD 仍在首位，Git Bash 追加在其后，路径与来源映射保持上游语义。
import assert from "node:assert/strict";
import { win32 } from "node:path";
import test from "node:test";
import { listIntegratedTerminalShellOptions } from "../src/system/integratedTerminalShells.js";

function isolatedGitBashDiscovery() {
  const counters = { registryCalls: 0, textFileCalls: 0 };
  return {
    counters,
    // 隔离真实注册表和 Scoop 配置，避免宿主安装影响枚举结果。
    gitBashDiscovery: {
      readRegistryInstallRoots: async (): Promise<string[]> => {
        counters.registryCalls += 1;
        return [];
      },
      readTextFile: async (): Promise<string> => {
        counters.textFileCalls += 1;
        throw Object.assign(new Error("Missing fixture file"), { code: "ENOENT" });
      },
    },
  };
}

function installationFiles(root: string): string[] {
  return [
    win32.join(root, "bin", "bash.exe"),
    win32.join(root, "cmd", "git.exe"),
    win32.join(root, "git-bash.exe"),
  ];
}

test("非 Windows 返回空列表且不探测可执行文件", async () => {
  const isolated = isolatedGitBashDiscovery();
  let probeCalls = 0;
  const options = await listIntegratedTerminalShellOptions({
    env: { PATH: "C:\\Program Files\\Git\\cmd" },
    gitBashDiscovery: isolated.gitBashDiscovery,
    isExecutable: () => {
      probeCalls += 1;
      return true;
    },
    platform: "linux",
  });

  assert.deepEqual(options, []);
  assert.equal(probeCalls, 0);
  assert.equal(isolated.counters.registryCalls, 0);
  assert.equal(isolated.counters.textFileCalls, 0);
});

test("Windows 下 CMD 在首位，PATH 推导的 Git Bash 追加在其后且来源为 path", async () => {
  const root = "D:\\Git With Spaces";
  const bashPath = win32.join(root, "bin", "bash.exe");
  const executables = new Set([win32.join(root, "cmd", "git.exe"), bashPath]);
  const isolated = isolatedGitBashDiscovery();
  const comSpec = "C:\\Windows\\System32\\cmd.exe";
  const options = await listIntegratedTerminalShellOptions({
    env: {
      ComSpec: comSpec,
      PATH: `;;"";"${win32.join(root, "cmd")}";;`,
    },
    gitBashDiscovery: isolated.gitBashDiscovery,
    isExecutable: (path) => executables.has(path),
    platform: "win32",
  });

  assert.equal(options.length, 2);
  assert.deepEqual(options[0], {
    dialect: "cmd",
    id: `cmd:${comSpec}`,
    label: "CMD",
    path: comSpec,
    source: "system",
  });
  assert.deepEqual(options[1], {
    dialect: "git-bash",
    id: `git-bash:${bashPath}`,
    label: "Git Bash",
    path: bashPath,
    source: "path",
  });
  assert.equal(isolated.counters.registryCalls, 0);
});

test("Windows 下 GIT_INSTALL_ROOT 完整布局来源为 system", async () => {
  const root = "E:\\CustomGit";
  const bashPath = win32.join(root, "bin", "bash.exe");
  const executables = new Set(installationFiles(root));
  const isolated = isolatedGitBashDiscovery();
  const options = await listIntegratedTerminalShellOptions({
    env: { GIT_INSTALL_ROOT: root, PATH: "" },
    gitBashDiscovery: isolated.gitBashDiscovery,
    isExecutable: (path) => executables.has(path),
    platform: "win32",
  });

  assert.equal(options.length, 2);
  assert.equal(options[0]?.dialect, "cmd");
  assert.equal(options[0]?.path, "cmd.exe");
  assert.deepEqual(options[1], {
    dialect: "git-bash",
    id: `git-bash:${bashPath}`,
    label: "Git Bash",
    path: bashPath,
    source: "system",
  });
  assert.equal(isolated.counters.registryCalls, 0);
});
