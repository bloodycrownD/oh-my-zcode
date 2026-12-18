/**
 * T-R5：存量设置里的旧原生「应用记忆」开关（memoryEnabled=true）在设置加载时
 * 无条件归零并回写，避免已退场的开关继续送到运行时。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createSettingService } from "../src/setting/settingService.js";

let dir = "";
let settingsFile = "";
let previousHome: string | undefined;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "zcode-legacy-memory-retire-"));
  previousHome = process.env.ZCODE_DESKTOP_HOME_DIR;
  process.env.ZCODE_DESKTOP_HOME_DIR = dir;
  settingsFile = join(dir, ".omz", "v2", "setting.json");
  await mkdir(join(dir, ".omz", "v2"), { recursive: true });
  await writeFile(
    settingsFile,
    JSON.stringify({
      memoryEnabled: true,
      closeToTrayOnWindowsMigrationInitialized: true,
      messageStreamShowReasoningMigrationInitialized: true,
    }),
  );
});

after(async () => {
  if (previousHome === undefined) {
    delete process.env.ZCODE_DESKTOP_HOME_DIR;
  } else {
    process.env.ZCODE_DESKTOP_HOME_DIR = previousHome;
  }
  if (dir) await rm(dir, { recursive: true, force: true });
});

test("设置加载时把存量 memoryEnabled=true 归零并回写", async () => {
  const settings = await createSettingService().get();
  assert.equal(settings.memoryEnabled, false, "返回给调用方的设置必须已归零");
  const raw = JSON.parse(await readFile(settingsFile, "utf-8")) as {
    memoryEnabled?: unknown;
  };
  assert.equal(raw.memoryEnabled, false, "归零结果必须回写 setting.json");
});
