// Windows Git Bash 发现模块的行为用例（移植自上游 adapters/tests/exec.test.ts 的
// "Windows Git Bash discovery" 组，改用 node:test + node:assert/strict）。
// 只用相对路径导入（不用 `@/` 别名），`npx tsx --test` 可直接跑。
import assert from "node:assert/strict";
import { win32 } from "node:path";
import test from "node:test";
import { discoverWindowsGitBash } from "../src/node/windowsGitBashDiscovery/discovery.js";

const fixedBashPath = "C:\\Program Files\\Git\\bin\\bash.exe";
const fixedX86BashPath = "C:\\Program Files (x86)\\Git\\bin\\bash.exe";

function installationFiles(root: string): string[] {
  return [
    win32.join(root, "bin", "bash.exe"),
    win32.join(root, "cmd", "git.exe"),
    win32.join(root, "git-bash.exe"),
  ];
}

function discoveryFixture(
  env: NodeJS.ProcessEnv,
  executables: string[],
  textFiles: Record<string, string> = {},
) {
  const availablePaths = new Set(executables);
  const state = {
    isExecutableCalls: [] as string[],
    readRegistryInstallRootsCalls: 0,
    readTextFileCalls: [] as string[],
    // 回归测试必须隔离真实注册表和 Scoop 配置，避免当前机器的 Git 安装掩盖漏检。
    readRegistryInstallRoots: (): Promise<string[]> => Promise.resolve([]),
    readTextFileOverride: undefined as ((path: string) => Promise<string>) | undefined,
  };
  const fixture = {
    env,
    platform: "win32" as const,
    isExecutable: (path: string): boolean => {
      state.isExecutableCalls.push(path);
      return availablePaths.has(path);
    },
    readRegistryInstallRoots: async (): Promise<string[]> => {
      state.readRegistryInstallRootsCalls += 1;
      return state.readRegistryInstallRoots();
    },
    readTextFile: async (path: string): Promise<string> => {
      state.readTextFileCalls.push(path);
      if (state.readTextFileOverride) return state.readTextFileOverride(path);
      if (Object.hasOwn(textFiles, path)) return textFiles[path]!;
      throw Object.assign(new Error("Missing fixture file"), { code: "ENOENT" });
    },
    state,
  };
  return fixture;
}

function assertCalledWith(calls: string[], expected: string): void {
  assert.ok(
    calls.includes(expected),
    `expected probe of ${expected}; got ${JSON.stringify(calls)}`,
  );
}

function assertNotCalledWith(calls: string[], unexpected: string): void {
  assert.ok(!calls.includes(unexpected), `did not expect probe of ${unexpected}`);
}

test("keeps legacy fixed directories ahead of PATH and added installation roots", async () => {
  const customRoot = "D:\\PortableGit";
  const fixture = discoveryFixture(
    { PATH: win32.join(customRoot, "cmd"), GIT_INSTALL_ROOT: customRoot },
    [fixedBashPath, fixedX86BashPath, ...installationFiles(customRoot)],
  );

  assert.deepEqual(await discoverWindowsGitBash(fixture), {
    path: fixedBashPath,
    source: "system",
  });
  assert.equal(fixture.state.readRegistryInstallRootsCalls, 0);
  assert.deepEqual(fixture.state.readTextFileCalls, []);
});

test("keeps the legacy x86 fixed directory without requiring new layout markers", async () => {
  const fixture = discoveryFixture({ PATH: "" }, [fixedX86BashPath]);

  assert.deepEqual(await discoverWindowsGitBash(fixture), {
    path: fixedX86BashPath,
    source: "system",
  });
});

for (const pathKey of ["PATH", "Path", "pAtH"]) {
  test(`handles quoted PATH entries, empty entries and the ${pathKey} environment key`, async () => {
    const root = "D:\\Git With Spaces";
    const bashPath = win32.join(root, "bin", "bash.exe");
    const fixture = discoveryFixture(
      { [pathKey]: `;;"";"${win32.join(root, "cmd")}";;`, pAtHeXt: ".EXE;.CMD" },
      [win32.join(root, "cmd", "git.exe"), bashPath],
    );

    // 原 PATH 推导只检查 Git 和 Bash，不能因新增布局校验而要求旧安装提供启动器。
    assert.deepEqual(await discoverWindowsGitBash(fixture), { path: bashPath, source: "path" });
    assertNotCalledWith(fixture.state.isExecutableCalls, "git.exe");
    assertNotCalledWith(fixture.state.isExecutableCalls, "bash.exe");
  });
}

test("continues after the first PATH Git has no Bash and finds the next installation", async () => {
  const root = "E:\\WorkingGit";
  const bashPath = win32.join(root, "bin", "bash.exe");
  const fixture = discoveryFixture({ PATH: `D:\\BrokenGit\\cmd;${win32.join(root, "cmd")}` }, [
    "D:\\BrokenGit\\cmd\\git.exe",
    win32.join(root, "cmd", "git.exe"),
    bashPath,
  ]);

  assert.deepEqual(await discoverWindowsGitBash(fixture), { path: bashPath, source: "path" });
  assertCalledWith(fixture.state.isExecutableCalls, "D:\\BrokenGit\\bin\\bash.exe");
});

test("keeps PATH ahead of newly discovered system installation roots", async () => {
  const pathRoot = "D:\\PathGit";
  const fixture = discoveryFixture(
    { PATH: win32.join(pathRoot, "cmd"), GIT_INSTALL_ROOT: "E:\\ConfiguredGit" },
    [...installationFiles(pathRoot), ...installationFiles("E:\\ConfiguredGit")],
  );

  assert.deepEqual(await discoverWindowsGitBash(fixture), {
    path: win32.join(pathRoot, "bin", "bash.exe"),
    source: "path",
  });
});

for (const key of ["GIT_INSTALL_ROOT", "git_install_root"]) {
  test(`discovers a complete installation from ${key}`, async () => {
    const root = "E:\\CustomGit";
    const fixture = discoveryFixture({ [key]: root }, installationFiles(root));

    assert.deepEqual(await discoverWindowsGitBash(fixture), {
      path: win32.join(root, "bin", "bash.exe"),
      source: "system",
    });
  });
}

for (const key of ["ProgramFiles", "ProgramFiles(x86)", "pRoGrAmFiLeS"]) {
  test(`discovers Git when the system ${key} directory is relocated`, async () => {
    const programsRoot = "E:\\System Programs";
    const root = win32.join(programsRoot, "Git");
    const fixture = discoveryFixture({ [key]: programsRoot }, installationFiles(root));

    assert.deepEqual(await discoverWindowsGitBash(fixture), {
      path: win32.join(root, "bin", "bash.exe"),
      source: "system",
    });
  });
}

test("uses injected official installation roots and skips a stale installation record", async () => {
  const root = "E:\\OfficialGit";
  const fixture = discoveryFixture({}, installationFiles(root));
  fixture.state.readRegistryInstallRoots = async () => ["D:\\RemovedGit", root];

  assert.deepEqual(await discoverWindowsGitBash(fixture), {
    path: win32.join(root, "bin", "bash.exe"),
    source: "system",
  });
  assert.equal(fixture.state.readRegistryInstallRootsCalls, 1);
});

for (const { label, env, root } of [
  { label: "SCOOP user root", env: { SCOOP: "D:\\ScoopUser" }, root: "D:\\ScoopUser" },
  {
    label: "SCOOP_GLOBAL root",
    env: { SCOOP_GLOBAL: "E:\\ScoopGlobal" },
    root: "E:\\ScoopGlobal",
  },
  {
    label: "case-insensitive Scoop key",
    env: { scoop: "D:\\ScoopLower" },
    root: "D:\\ScoopLower",
  },
  {
    label: "default user root",
    env: { USERPROFILE: "D:\\Users\\dev" },
    root: "D:\\Users\\dev\\scoop",
  },
  {
    label: "explicit global root under ProgramData",
    env: { ProgramData: "E:\\ProgramData", SCOOP_GLOBAL: "E:\\ProgramData\\scoop" },
    root: "E:\\ProgramData\\scoop",
  },
]) {
  test(`discovers Scoop Git from ${label}`, async () => {
    const gitRoot = win32.join(root, "apps", "git", "current");
    const fixture = discoveryFixture(env, installationFiles(gitRoot));

    assert.deepEqual(await discoverWindowsGitBash(fixture), {
      path: win32.join(gitRoot, "bin", "bash.exe"),
      source: "system",
    });
  });
}

for (const { configKey, location } of [
  { configKey: "ROOT_PATH", location: "xdg" },
  { configKey: "GLOBAL_PATH", location: "xdg" },
  { configKey: "ROOT_PATH", location: "profile" },
  { configKey: "GLOBAL_PATH", location: "profile" },
  { configKey: "root_path", location: "xdg" },
  { configKey: "global_path", location: "profile" },
]) {
  test(`reads Scoop ${configKey} from the ${location} config location`, async () => {
    const root = "E:\\ConfiguredScoop";
    const gitRoot = win32.join(root, "apps", "git", "current");
    const env: NodeJS.ProcessEnv = { USERPROFILE: "D:\\Users\\dev" };
    if (location === "xdg") env.XDG_CONFIG_HOME = "D:\\UserConfig";
    const configPath =
      location === "xdg"
        ? "D:\\UserConfig\\scoop\\config.json"
        : "D:\\Users\\dev\\.config\\scoop\\config.json";
    const fixture = discoveryFixture(env, installationFiles(gitRoot), {
      [configPath]: JSON.stringify({ [configKey]: root }),
    });

    assert.deepEqual(await discoverWindowsGitBash(fixture), {
      path: win32.join(gitRoot, "bin", "bash.exe"),
      source: "system",
    });
    assertCalledWith(fixture.state.readTextFileCalls, configPath);
  });
}

test("infers a custom Scoop root from PATH shims without Scoop environment variables", async () => {
  const root = "E:\\CustomPackageRoot";
  const gitRoot = win32.join(root, "apps", "git", "current");
  const fixture = discoveryFixture({ Path: `"${win32.join(root, "shims")}"` }, [
    win32.join(root, "shims", "git.exe"),
    ...installationFiles(gitRoot),
  ]);

  // shims 中的 Git 代理不是安装根；只用父目录线索，绝不执行代理读取目标。
  assert.deepEqual(await discoverWindowsGitBash(fixture), {
    path: win32.join(gitRoot, "bin", "bash.exe"),
    source: "path",
  });
});

for (const { label, env, root } of [
  {
    label: "ChocolateyToolsLocation",
    env: { ChocolateyToolsLocation: "E:\\ChocoTools" },
    root: "E:\\ChocoTools",
  },
  {
    label: "legacy ChocolateyBinRoot",
    env: { ChocolateyBinRoot: "D:\\LegacyTools" },
    root: "D:\\LegacyTools",
  },
  {
    label: "legacy chocolatey_bin_root",
    env: { chocolatey_bin_root: "D:\\OldTools" },
    root: "D:\\OldTools",
  },
  {
    label: "explicit tools root on SystemDrive",
    env: { SystemDrive: "E:", ChocolateyToolsLocation: "E:\\tools" },
    root: "E:\\tools",
  },
]) {
  test(`discovers Chocolatey PortableGit from ${label}`, async () => {
    const gitRoot = win32.join(root, "git");
    const fixture = discoveryFixture(env, installationFiles(gitRoot));

    assert.deepEqual(await discoverWindowsGitBash(fixture), {
      path: win32.join(gitRoot, "bin", "bash.exe"),
      source: "system",
    });
  });
}

for (const { label, root } of [
  {
    label: "global Scoop under ProgramData",
    root: "E:\\ProgramData\\scoop\\apps\\git\\current",
  },
  { label: "portable Git under SystemDrive tools", root: "E:\\tools\\git" },
]) {
  test(`ignores an unhinted shared installation in ${label}`, async () => {
    const fixture = discoveryFixture(
      { USERPROFILE: "D:\\Users\\dev", ProgramData: "E:\\ProgramData", SystemDrive: "E:" },
      installationFiles(root),
    );

    // 共享目录的三文件布局可被伪造；仅知道系统目录位置不能授权自动执行其中的 Bash。
    assert.equal(await discoverWindowsGitBash(fixture), undefined);
    assertNotCalledWith(fixture.state.isExecutableCalls, win32.join(root, "bin", "bash.exe"));
  });
}

for (const kind of ["missing", "blank", "stale", "read-failure"]) {
  test(`does not restore shared directory defaults when installation clues are ${kind}`, async () => {
    const env: NodeJS.ProcessEnv = {
      USERPROFILE: "D:\\Users\\dev",
      ProgramData: "E:\\ProgramData",
      SystemDrive: "E:",
    };
    if (kind === "blank") Object.assign(env, { SCOOP_GLOBAL: " ", ChocolateyToolsLocation: "" });
    if (kind === "stale") {
      Object.assign(env, {
        SCOOP_GLOBAL: "D:\\RemovedScoop",
        ChocolateyToolsLocation: "D:\\RemovedTools",
      });
    }
    const fixture = discoveryFixture(env, [
      ...installationFiles("E:\\ProgramData\\scoop\\apps\\git\\current"),
      ...installationFiles("E:\\tools\\git"),
    ]);
    if (kind === "read-failure") {
      fixture.state.readRegistryInstallRoots = async () => {
        throw new Error("Registry unavailable");
      };
      fixture.state.readTextFileOverride = async () => {
        throw new Error("Config unavailable");
      };
    }
    assert.equal(await discoverWindowsGitBash(fixture), undefined);
  });
}

for (const kind of ["scoop-config", "scoop-path", "chocolatey-path"]) {
  test(`keeps an explicitly referenced shared installation via ${kind}`, async () => {
    const root =
      kind === "chocolatey-path" ? "E:\\tools\\git" : "E:\\ProgramData\\scoop\\apps\\git\\current";
    const env: NodeJS.ProcessEnv = { USERPROFILE: "D:\\Users\\dev" };
    const textFiles: Record<string, string> = {};
    if (kind === "scoop-config") {
      textFiles["D:\\Users\\dev\\.config\\scoop\\config.json"] = JSON.stringify({
        GLOBAL_PATH: "E:\\ProgramData\\scoop",
      });
    } else {
      env.PATH = kind === "scoop-path" ? "E:\\ProgramData\\scoop\\shims" : win32.join(root, "bin");
    }
    const fixture = discoveryFixture(
      env,
      [
        ...installationFiles(root),
        ...(kind === "chocolatey-path" ? [win32.join(root, "bin", "git.exe")] : []),
      ],
      textFiles,
    );
    assert.deepEqual(await discoverWindowsGitBash(fixture), {
      path: win32.join(root, "bin", "bash.exe"),
      source: kind === "scoop-config" ? "system" : "path",
    });
  });
}

for (const missingFile of ["bin\\bash.exe", "cmd\\git.exe", "git-bash.exe"]) {
  test(`rejects an added installation root missing ${missingFile}`, async () => {
    const root = "D:\\IncompleteGit";
    const fixture = discoveryFixture(
      { GIT_INSTALL_ROOT: root },
      installationFiles(root).filter((path) => path !== win32.join(root, missingFile)),
    );

    assert.equal(await discoverWindowsGitBash(fixture), undefined);
  });
}

test("continues from stale environment roots to a valid later installation", async () => {
  const root = "E:\\ScoopGlobal\\apps\\git\\current";
  const fixture = discoveryFixture(
    {
      GIT_INSTALL_ROOT: "D:\\RemovedGit",
      SCOOP: "D:\\RemovedScoop",
      SCOOP_GLOBAL: "E:\\ScoopGlobal",
    },
    installationFiles(root),
  );

  assert.deepEqual(await discoverWindowsGitBash(fixture), {
    path: win32.join(root, "bin", "bash.exe"),
    source: "system",
  });
});

for (const code of ["ENOENT", "EACCES"]) {
  test(`continues after registry and Scoop config reads fail with ${code}`, async () => {
    const root = "E:\\ChocoTools\\git";
    const fixture = discoveryFixture(
      { USERPROFILE: "D:\\Users\\dev", ChocolateyToolsLocation: "E:\\ChocoTools" },
      installationFiles(root),
    );
    const readError = Object.assign(new Error("Unavailable fixture source"), { code });
    fixture.state.readRegistryInstallRoots = async () => {
      throw readError;
    };
    fixture.state.readTextFileOverride = async () => {
      throw readError;
    };

    assert.deepEqual(await discoverWindowsGitBash(fixture), {
      path: win32.join(root, "bin", "bash.exe"),
      source: "system",
    });
    assert.equal(fixture.state.readRegistryInstallRootsCalls, 1);
    assertCalledWith(
      fixture.state.readTextFileCalls,
      "D:\\Users\\dev\\.config\\scoop\\config.json",
    );
  });
}

test("continues after a malformed Scoop config to a valid Chocolatey root", async () => {
  const root = "E:\\ChocoTools\\git";
  const fixture = discoveryFixture(
    { XDG_CONFIG_HOME: "D:\\UserConfig", ChocolateyToolsLocation: "E:\\ChocoTools" },
    installationFiles(root),
    { "D:\\UserConfig\\scoop\\config.json": "{invalid-json" },
  );

  assert.deepEqual(await discoverWindowsGitBash(fixture), {
    path: win32.join(root, "bin", "bash.exe"),
    source: "system",
  });
});

test("does not accept arbitrary WSL, MSYS2 or Cygwin Bash executables", async () => {
  const bashPaths = [
    "C:\\Windows\\System32\\bash.exe",
    "D:\\msys64\\usr\\bin\\bash.exe",
    "D:\\cygwin64\\bin\\bash.exe",
  ];
  const fixture = discoveryFixture(
    { PATH: bashPaths.map((path) => win32.dirname(path)).join(";"), SHELL: bashPaths[1] },
    bashPaths,
  );

  assert.equal(await discoverWindowsGitBash(fixture), undefined);
});

test("uses a PATH Git Bash launcher only as a layout clue and returns bin Bash", async () => {
  const root = "E:\\PortableGit";
  const fixture = discoveryFixture({ PATH: `"${root}"` }, installationFiles(root));

  assert.deepEqual(await discoverWindowsGitBash(fixture), {
    path: win32.join(root, "bin", "bash.exe"),
    source: "path",
  });
});

test("does not return git-bash.exe when the corresponding bin Bash is missing", async () => {
  const root = "E:\\LauncherOnly";
  const fixture = discoveryFixture({ PATH: root, GIT_INSTALL_ROOT: root }, [
    win32.join(root, "git-bash.exe"),
    win32.join(root, "cmd", "git.exe"),
  ]);

  assert.equal(await discoverWindowsGitBash(fixture), undefined);
});

test("awaits an asynchronous executable probe", async () => {
  const fixture = discoveryFixture({}, []);
  const probeCalls: string[] = [];
  const isExecutable = async (path: string): Promise<boolean> => {
    probeCalls.push(path);
    return path === fixedX86BashPath;
  };

  assert.deepEqual(await discoverWindowsGitBash({ ...fixture, isExecutable }), {
    path: fixedX86BashPath,
    source: "system",
  });
  assertCalledWith(probeCalls, fixedBashPath);
  assertCalledWith(probeCalls, fixedX86BashPath);
});

for (const platform of ["linux", "darwin"]) {
  test(`does not probe any Windows source on ${platform}`, async () => {
    const fixture = discoveryFixture(
      { PATH: "C:\\Program Files\\Git\\cmd", GIT_INSTALL_ROOT: "C:\\Program Files\\Git" },
      [fixedBashPath],
    );

    assert.equal(await discoverWindowsGitBash({ ...fixture, platform }), undefined);
    assert.deepEqual(fixture.state.isExecutableCalls, []);
    assert.equal(fixture.state.readRegistryInstallRootsCalls, 0);
    assert.deepEqual(fixture.state.readTextFileCalls, []);
  });
}
