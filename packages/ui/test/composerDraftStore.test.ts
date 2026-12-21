import assert from "node:assert/strict";
import { test } from "node:test";

const storage = new Map<string, string>();
const fakeStorage = {
  get length() {
    return storage.size;
  },
  clear() {
    storage.clear();
  },
  getItem(key: string) {
    return storage.get(key) ?? null;
  },
  key(index: number) {
    return [...storage.keys()][index] ?? null;
  },
  removeItem(key: string) {
    storage.delete(key);
  },
  setItem(key: string, value: string) {
    storage.set(key, value);
  },
};
// 草稿存储通过 window.localStorage 读写；测试环境里把 window 指向全局对象并换成内存实现。
Object.defineProperty(globalThis, "window", { value: globalThis, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: fakeStorage, configurable: true });

const store = await import("../src/v4/composer/composerDraftStore.js");
const { persistV4ComposerDraft, readV4ComposerDraft } = store;

const WS = "D:\\Dev\\pixiv";
const SELECTION = {
  providerId: "opencode-go-chat-2",
  modelId: "deepseek-v4.1-flash",
  options: { reasoningLevel: "max" },
};
const KEY = "zcode-v4-composer-drafts:v1:D%3A%5CDev%5Cpixiv";

test("新任务根草稿正文为空时不算草稿，即使里面留着模型与模式", () => {
  storage.clear();
  // 旧版本留下的空草稿：只有空白正文、模型和模式。
  storage.set(
    KEY,
    JSON.stringify({
      version: 1,
      scopes: {
        __draft__: {
          text: "   \n",
          mode: "yolo",
          planEnabled: false,
          modelSelection: SELECTION,
          updatedAt: 1,
        },
      },
    }),
  );
  assert.equal(readV4ComposerDraft(WS, undefined, "__draft__"), null);
});

test("已有会话的空输入框仍保留模型与模式，切会话不会被刷成默认模型", () => {
  storage.clear();
  persistV4ComposerDraft(WS, undefined, "sess_existing", {
    text: "",
    mode: "yolo",
    modelSelection: SELECTION,
  });
  const draft = readV4ComposerDraft(WS, undefined, "sess_existing");
  assert.ok(draft);
  assert.equal(draft.text, "");
  assert.equal(draft.mode, "yolo");
  assert.deepEqual(draft.modelSelection, SELECTION);
});

test("有正文的草稿照常读回，模型与模式保留", () => {
  storage.clear();
  persistV4ComposerDraft(WS, undefined, "__draft__", {
    text: "还没发出去的话",
    mode: "yolo",
    modelSelection: SELECTION,
  });
  const draft = readV4ComposerDraft(WS, undefined, "__draft__");
  assert.ok(draft);
  assert.equal(draft.text, "还没发出去的话");
  assert.equal(draft.mode, "yolo");
  assert.deepEqual(draft.modelSelection, SELECTION);
});

test("只有 @ 引用没有正文时仍然是草稿", () => {
  storage.clear();
  persistV4ComposerDraft(WS, undefined, "__draft__", {
    text: "",
    mention: {
      id: "m1",
      category: "files",
      label: "a.ts",
      value: "a.ts",
      markdown: "@a.ts",
    },
  });
  const draft = readV4ComposerDraft(WS, undefined, "__draft__");
  assert.ok(draft);
  assert.equal(draft.mention?.value, "a.ts");
});
