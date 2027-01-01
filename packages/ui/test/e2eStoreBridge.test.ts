/**
 * E2E store 桥门禁测试：只有 WDIO 显式打开 VITE_ZCODE_E2E_STORE_BRIDGE=1 且存在 window 时
 * 才暴露模型轨迹 store 桥，生产环境不得无条件把可变全局 store 挂到 window。
 *
 * 运行形态：node_modules/.bin/tsx --test packages/ui/test/e2eStoreBridge.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { shouldExposeE2EStoreBridge } from "../src/lib/e2eStoreBridge.js";

const here = dirname(fileURLToPath(import.meta.url));
const modelTrajectoryStoreSource = readFileSync(
  join(here, "..", "src", "store", "modelTrajectoryStore.ts"),
  "utf8",
);

const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");

function restoreWindow(): void {
  if (originalWindowDescriptor) {
    Object.defineProperty(globalThis, "window", originalWindowDescriptor);
    return;
  }
  delete (globalThis as { window?: unknown }).window;
}

test("无 window 时即使 env 为 1 也不暴露 E2E store 桥", () => {
  delete (globalThis as { window?: unknown }).window;
  try {
    assert.equal(typeof window, "undefined");
    assert.equal(shouldExposeE2EStoreBridge({ VITE_ZCODE_E2E_STORE_BRIDGE: "1" }), false);
  } finally {
    restoreWindow();
  }
});

test("有 window 时 env 为 1 才暴露，env 缺失或为 0 时不暴露", () => {
  try {
    Object.defineProperty(globalThis, "window", { value: globalThis, configurable: true });
    assert.equal(shouldExposeE2EStoreBridge({ VITE_ZCODE_E2E_STORE_BRIDGE: "1" }), true);
    assert.equal(shouldExposeE2EStoreBridge({}), false);
    assert.equal(shouldExposeE2EStoreBridge({ VITE_ZCODE_E2E_STORE_BRIDGE: "0" }), false);
  } finally {
    restoreWindow();
  }
});

test("modelTrajectoryStore 使用 shouldExposeE2EStoreBridge 门禁且不再裸挂 window", () => {
  assert.match(
    modelTrajectoryStoreSource,
    /import\s*\{\s*shouldExposeE2EStoreBridge\s*\}\s*from\s*"@\/lib\/e2eStoreBridge\.js";/u,
    "必须从 @/lib/e2eStoreBridge.js 导入门禁函数",
  );
  assert.match(
    modelTrajectoryStoreSource,
    /if \(shouldExposeE2EStoreBridge\(\)\) \{\s*window\.__zcodeModelTrajectoryStoreE2E = useModelTrajectoryStore;\s*\}/u,
    "必须经门禁判断后才挂载 __zcodeModelTrajectoryStoreE2E",
  );
  assert.doesNotMatch(
    modelTrajectoryStoreSource,
    /typeof window !== "undefined"/u,
    "不得再用裸 window 判断无条件暴露全局 store",
  );
  assert.match(
    modelTrajectoryStoreSource,
    /declare global \{\s*interface Window \{\s*__zcodeModelTrajectoryStoreE2E\?: typeof useModelTrajectoryStore;/u,
    "保留 declare global 类型声明",
  );
});
