/**
 * 个性化（用户自定义指令）服务契约：读写 `{HOME}/.omz/AGENTS.md`。
 * 路径解析必须与 CLI adapter 一致（只认 HOME/USERPROFILE，不看 ZCODE_DESKTOP_HOME_DIR）。
 */
import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { USER_INSTRUCTIONS_MAX_BYTES, USER_INSTRUCTIONS_TOO_LARGE_ERROR_CODE } from "@zcode/shared";
import { createSettingService } from "../src/setting/settingService.js";

let dir = "";
let expectedFilePath = "";
let previousHome: string | undefined;
let previousUserProfile: string | undefined;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "zcode-user-instructions-"));
  expectedFilePath = join(dir, ".omz", "AGENTS.md");
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
});

after(async () => {
  if (previousHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = previousHome;
  }
  if (previousUserProfile === undefined) {
    delete process.env.USERPROFILE;
  } else {
    process.env.USERPROFILE = previousUserProfile;
  }
  if (dir) {
    await rm(dir, { recursive: true, force: true });
  }
});

test("文件缺失时返回空 content 与预期路径，且不创建文件", async () => {
  const service = createSettingService();
  const result = await service.getUserInstructions();
  assert.equal(result.content, "");
  assert.equal(result.filePath, expectedFilePath);
  await assert.rejects(access(expectedFilePath));
});

test("保存会创建目录与文件并写入正确内容", async () => {
  const service = createSettingService();
  const content = "始终用中文回答\n- 回答保持简洁";
  const { filePath } = await service.saveUserInstructions(content);
  assert.equal(filePath, expectedFilePath);
  assert.equal(await readFile(expectedFilePath, "utf8"), content);
  const result = await service.getUserInstructions();
  assert.deepEqual(result, { content, filePath: expectedFilePath });
});

test("POSIX 下保存文件权限固定为 0600", { skip: process.platform === "win32" }, async () => {
  const service = createSettingService();
  const { filePath } = await service.saveUserInstructions("private instructions");
  const info = await stat(filePath);
  assert.equal(info.mode & 0o777, 0o600);
});

test("多字节内容超过 100KB 上限时抛错且不写文件", async () => {
  await rm(join(dir, ".omz"), { recursive: true, force: true });
  const service = createSettingService();
  const overLimit = "汉".repeat(Math.ceil(USER_INSTRUCTIONS_MAX_BYTES / 3) + 1);
  assert.ok(Buffer.byteLength(overLimit, "utf8") > USER_INSTRUCTIONS_MAX_BYTES);

  await assert.rejects(service.saveUserInstructions(overLimit), (error: unknown) => {
    assert.equal((error as { code?: string }).code, USER_INSTRUCTIONS_TOO_LARGE_ERROR_CODE);
    return true;
  });
  await assert.rejects(access(expectedFilePath));
});

test("不 await 连续保存按顺序落盘，随后读取到最新内容", async () => {
  const service = createSettingService();
  const first = service.saveUserInstructions("a");
  const second = service.saveUserInstructions("b");
  await Promise.all([first, second]);
  assert.equal(await readFile(expectedFilePath, "utf8"), "b");
  const result = await service.getUserInstructions();
  assert.equal(result.content, "b");
});
