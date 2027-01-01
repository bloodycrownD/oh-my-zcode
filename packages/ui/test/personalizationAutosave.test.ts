/**
 * 个性化设置自动保存状态机与分区渲染回归。
 * 运行：pnpm --dir packages/ui run test:personalization
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { USER_INSTRUCTIONS_MAX_BYTES } from "@zcode/shared";
import {
  countUserInstructionsBytes,
  createPersonalizationAutosave,
  formatUserInstructionsKb,
  type PersonalizationSettingServiceLike,
} from "../src/settings/personalizationAutosave.js";
import { PersonalizationSection } from "@/settings/PersonalizationSection.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createService(initialContent = ""): PersonalizationSettingServiceLike & {
  saves: string[];
} {
  const saves: string[] = [];
  return {
    saves,
    async getUserInstructions() {
      return { content: initialContent, filePath: "/tmp/.omz/AGENTS.md" };
    },
    async saveUserInstructions(content) {
      saves.push(content);
      return { filePath: "/tmp/.omz/AGENTS.md" };
    },
  };
}

test("防抖到期前不保存，到期后只保存一次且为最新草稿", async () => {
  const service = createService();
  const controller = createPersonalizationAutosave({ debounceMs: 40, maxWaitMs: 1000 });
  await controller.load(service);
  assert.equal(controller.getState().readState, "ready");

  controller.setDraft("a");
  controller.setDraft("ab");
  await delay(10);
  assert.deepEqual(service.saves, []);

  await delay(70);
  assert.deepEqual(service.saves, ["ab"]);
  const state = controller.getState();
  assert.equal(state.baseline, "ab");
  assert.equal(state.draft, "ab");
  assert.equal(state.saving, false);
});

test("持续输入时最长等待仍会触发保存最新草稿", async () => {
  const service = createService();
  const controller = createPersonalizationAutosave({ debounceMs: 40, maxWaitMs: 100 });
  await controller.load(service);

  controller.setDraft("a");
  await delay(30);
  controller.setDraft("ab");
  await delay(30);
  controller.setDraft("abc");
  await delay(80);
  assert.equal(service.saves.at(-1), "abc");
});

test("在途保存期间的输入产生一次尾随保存，且只保存最新草稿", async () => {
  const firstDeferred = createDeferred<{ filePath: string }>();
  const secondDeferred = createDeferred<{ filePath: string }>();
  const saves: string[] = [];
  let call = 0;
  const service: PersonalizationSettingServiceLike = {
    async getUserInstructions() {
      return { content: "base", filePath: "/tmp/.omz/AGENTS.md" };
    },
    saveUserInstructions(content) {
      saves.push(content);
      call += 1;
      return call === 1 ? firstDeferred.promise : secondDeferred.promise;
    },
  };
  const controller = createPersonalizationAutosave({ debounceMs: 1000, maxWaitMs: 2000 });
  await controller.load(service);

  controller.setDraft("first");
  const flushPromise = controller.flush();
  assert.deepEqual(saves, ["first"]);
  assert.equal(controller.getState().saving, true);

  controller.setDraft("second");
  controller.setDraft("third");
  firstDeferred.resolve({ filePath: "/tmp/.omz/AGENTS.md" });
  await delay(0);
  assert.deepEqual(saves, ["first", "third"]);

  secondDeferred.resolve({ filePath: "/tmp/.omz/AGENTS.md" });
  await flushPromise;
  assert.deepEqual(saves, ["first", "third"]);
  const state = controller.getState();
  assert.equal(state.baseline, "third");
  assert.equal(state.draft, "third");
  assert.equal(state.saving, false);
});

test("保存失败回滚到 baseline 并取消待发保存", async () => {
  const saves: string[] = [];
  const errors: unknown[] = [];
  const service: PersonalizationSettingServiceLike = {
    async getUserInstructions() {
      return { content: "base", filePath: "/tmp/.omz/AGENTS.md" };
    },
    async saveUserInstructions(content) {
      saves.push(content);
      throw new Error("write failed");
    },
  };
  const controller = createPersonalizationAutosave({
    debounceMs: 25,
    maxWaitMs: 100,
    onSaveError: (error) => errors.push(error),
  });
  await controller.load(service);

  controller.setDraft("changed");
  await controller.flush();
  const state = controller.getState();
  assert.equal(state.baseline, "base");
  assert.equal(state.draft, "base");
  assert.equal(state.saving, false);
  assert.equal(errors.length, 1);

  await delay(80);
  assert.deepEqual(saves, ["changed"]);
});

test("读取失败不建立空基线，且不调度保存", async () => {
  let saveCount = 0;
  const errors: unknown[] = [];
  const service: PersonalizationSettingServiceLike = {
    async getUserInstructions() {
      throw new Error("read failed");
    },
    async saveUserInstructions() {
      saveCount += 1;
      return { filePath: "/tmp/.omz/AGENTS.md" };
    },
  };
  const controller = createPersonalizationAutosave({
    debounceMs: 20,
    maxWaitMs: 50,
    onLoadError: (error) => errors.push(error),
  });
  await controller.load(service);
  assert.equal(controller.getState().readState, "error");
  assert.equal(controller.getState().baseline, "");
  assert.equal(errors.length, 1);

  await controller.flush();
  controller.setDraft("should not save");
  await delay(70);
  assert.equal(saveCount, 0);
  assert.equal(controller.getState().readState, "error");
});

test("超过上限不调度保存也不回滚草稿", async () => {
  const service = createService();
  const controller = createPersonalizationAutosave({ debounceMs: 20, maxWaitMs: 50 });
  await controller.load(service);

  const overLimit = "汉".repeat(Math.ceil(USER_INSTRUCTIONS_MAX_BYTES / 3) + 1);
  assert.ok(countUserInstructionsBytes(overLimit) > USER_INSTRUCTIONS_MAX_BYTES);
  controller.setDraft(overLimit);
  await delay(70);
  assert.deepEqual(service.saves, []);
  assert.equal(controller.getState().draft, overLimit);
  assert.equal(controller.getState().baseline, "");

  await controller.flush();
  assert.deepEqual(service.saves, []);
});

test("字节数按 UTF-8 计算（多字节字符）", async () => {
  assert.equal(countUserInstructionsBytes("abc"), 3);
  assert.equal(countUserInstructionsBytes("汉"), 3);
  assert.equal(countUserInstructionsBytes("é"), 2);
  assert.equal(formatUserInstructionsKb(USER_INSTRUCTIONS_MAX_BYTES), "100 KB");
  assert.equal(formatUserInstructionsKb(1), "1 KB");

  const service = createService();
  const controller = createPersonalizationAutosave({ maxBytes: 4, debounceMs: 20, maxWaitMs: 50 });
  await controller.load(service);
  controller.setDraft("汉汉");
  await delay(70);
  assert.deepEqual(service.saves, []);
});

test("切换 service 实例后旧读取回调失效并重置状态", async () => {
  const oldDeferred = createDeferred<{ content: string; filePath: string }>();
  const oldService: PersonalizationSettingServiceLike = {
    getUserInstructions: () => oldDeferred.promise,
    async saveUserInstructions() {
      return { filePath: "/old/AGENTS.md" };
    },
  };
  const newService = createService("from-new");
  const controller = createPersonalizationAutosave({ debounceMs: 20, maxWaitMs: 50 });

  const oldLoad = controller.load(oldService);
  assert.equal(controller.getState().readState, "loading");
  await controller.load(newService);
  const generationAfterSwitch = controller.getState().generation;
  assert.equal(controller.getState().draft, "from-new");

  oldDeferred.resolve({ content: "from-old", filePath: "/old/AGENTS.md" });
  await oldLoad;
  const state = controller.getState();
  assert.equal(state.boundService, newService);
  assert.equal(state.generation, generationAfterSwitch);
  assert.equal(state.baseline, "from-new");
  assert.equal(state.draft, "from-new");
  assert.equal(state.readState, "ready");
});

test("切换 service 实例后旧保存回调不生效", async () => {
  const saveDeferred = createDeferred<{ filePath: string }>();
  const errors: unknown[] = [];
  const oldService: PersonalizationSettingServiceLike = {
    async getUserInstructions() {
      return { content: "old-base", filePath: "/old/AGENTS.md" };
    },
    saveUserInstructions: () => saveDeferred.promise,
  };
  const newService = createService("new-base");
  const controller = createPersonalizationAutosave({
    debounceMs: 1000,
    maxWaitMs: 2000,
    onSaveError: (error) => errors.push(error),
  });

  await controller.load(oldService);
  controller.setDraft("old-draft");
  const oldSave = controller.flush();
  await controller.load(newService);
  saveDeferred.reject(new Error("old write failed"));
  await oldSave;

  const state = controller.getState();
  assert.equal(state.boundService, newService);
  assert.equal(state.baseline, "new-base");
  assert.equal(state.draft, "new-base");
  assert.equal(errors.length, 0);
});

test("重新加载时文件仍等于基线则保留草稿，否则文件优先", async () => {
  let content = "base";
  const service: PersonalizationSettingServiceLike = {
    async getUserInstructions() {
      return { content, filePath: "/tmp/.omz/AGENTS.md" };
    },
    async saveUserInstructions() {
      return { filePath: "/tmp/.omz/AGENTS.md" };
    },
  };
  const controller = createPersonalizationAutosave({ maxBytes: 4, debounceMs: 20, maxWaitMs: 50 });
  await controller.load(service);
  controller.setDraft("汉汉");
  await controller.load(service);
  assert.equal(controller.getState().draft, "汉汉");
  assert.equal(controller.getState().baseline, "base");

  content = "external";
  await controller.load(service);
  assert.equal(controller.getState().draft, "external");
  assert.equal(controller.getState().baseline, "external");
});

test("flush 立即保存脏草稿且不重复保存干净草稿", async () => {
  const service = createService();
  const controller = createPersonalizationAutosave({ debounceMs: 5000, maxWaitMs: 10000 });
  await controller.load(service);

  await controller.flush();
  assert.deepEqual(service.saves, []);

  controller.setDraft("immediate");
  await controller.flush();
  assert.deepEqual(service.saves, ["immediate"]);
  assert.equal(controller.getState().baseline, "immediate");
  assert.equal(controller.getState().draft, "immediate");
});

function renderPersonalizationSection(isDesktop: boolean): string {
  const service: PersonalizationSettingServiceLike = {
    async getUserInstructions() {
      return { content: "", filePath: "/tmp/.omz/AGENTS.md" };
    },
    async saveUserInstructions() {
      return { filePath: "/tmp/.omz/AGENTS.md" };
    },
  };
  return renderToStaticMarkup(
    createElement(ZCodeIntlProvider, {
      initialLocale: "zh-CN",
      children: createElement(PersonalizationSection, { settingService: service, isDesktop }),
    }),
  );
}

test("SSR：isDesktop=false 只展示本地桌面端提示", () => {
  const html = renderPersonalizationSection(false);
  assert.ok(html.includes("个性化指令仅支持在本地桌面端设置"));
  assert.equal(html.includes("settings-personalization-editor"), false);
});

test("SSR：isDesktop=true 渲染编辑器 testid", () => {
  const html = renderPersonalizationSection(true);
  assert.ok(html.includes('data-testid="settings-personalization-editor"'));
  assert.ok(html.includes("添加自定义指令来个性化 Agent 的回复"));
});
