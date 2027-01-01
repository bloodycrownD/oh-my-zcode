/**
 * 插件目录后台自动刷新隔离测试：background 操作不得抢占/清空/覆盖前台操作
 * （如「添加来源」）共享的 operationId 与 error；前台操作行为保持不变。
 *
 * 运行形态：npx tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/pluginManagementBackgroundRefresh.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { IPluginManagementService } from "@zcode/services";
import type { PluginManagementState } from "../src/store/pluginManagementStore.js";
import { runWorkspaceOperation } from "../src/store/pluginManagementStoreLoading.js";

// 后台失败路径会打 warn 日志；测试里关闭 renderer 日志避免污染输出。
(
  globalThis as typeof globalThis & { __ZCODE_RENDERER_DISABLE_LOGGING__?: boolean }
).__ZCODE_RENDERER_DISABLE_LOGGING__ = true;

const here = dirname(fileURLToPath(import.meta.url));
const pluginStorePageSource = readFileSync(
  join(here, "..", "src", "settings", "PluginStorePage.tsx"),
  "utf8",
);

interface TestStore {
  state: PluginManagementState;
  set: (partial: Partial<PluginManagementState>) => void;
  get: () => PluginManagementState;
}

function createStore(initial: Partial<PluginManagementState> = {}): TestStore {
  const state = {
    workspacePath: "D:\\Dev\\workspace",
    workspaceIdentity: null,
    configScope: null,
    plugins: [],
    marketplaces: [],
    marketplaceAvailabilityKnown: true,
    availablePlugins: [],
    installedPlugins: [],
    restorableBuiltins: [],
    diagnostics: [],
    loading: false,
    error: null,
    lastFailedPluginId: null,
    togglingPluginId: null,
    operationId: null,
    operationVersion: 0,
    describeCache: {},
    ...initial,
  } as unknown as PluginManagementState;
  return {
    state,
    set: (partial) => {
      Object.assign(state, partial);
    },
    get: () => state,
  };
}

function createPluginService(): IPluginManagementService {
  return {
    listPlugins: async () => ({ plugins: [], diagnostics: [] }),
    getPluginsOverview: async () => ({
      marketplaces: [],
      availablePlugins: [],
      installedPlugins: [],
      restorableBuiltins: [],
      diagnostics: [],
    }),
  } as unknown as IPluginManagementService;
}

test("background 操作成功时不清空、不覆盖前台 operationId 与 error", async () => {
  const store = createStore({
    operationId: "marketplace:add:x",
    operationVersion: 7,
    error: "add failed",
  });
  const result = await runWorkspaceOperation(
    store.set,
    store.get,
    createPluginService(),
    "marketplace:update:__all__",
    async () => {},
    { background: true },
  );
  assert.equal(result, true);
  assert.equal(store.state.operationId, "marketplace:add:x");
  assert.equal(store.state.operationVersion, 7);
  assert.equal(store.state.error, "add failed");
});

test("background 操作失败时只记日志，不改共享 error 且返回 false", async () => {
  const store = createStore({
    operationId: "marketplace:add:x",
    operationVersion: 2,
    error: "add failed",
  });
  const result = await runWorkspaceOperation(
    store.set,
    store.get,
    createPluginService(),
    "marketplace:update:__all__",
    async () => {
      throw new Error("network failed");
    },
    { background: true },
  );
  assert.equal(result, false);
  assert.equal(store.state.operationId, "marketplace:add:x");
  assert.equal(store.state.operationVersion, 2);
  assert.equal(store.state.error, "add failed");
});

test("前台操作仍设置 operationId、失败写 error，并在 finally 清理 operationId", async () => {
  const store = createStore({
    operationId: null,
    operationVersion: 5,
    error: "old error",
    lastFailedPluginId: "plugin-1",
  });
  let observedOperationId: string | null = null;
  let observedError: string | null | undefined = "unset";
  const result = await runWorkspaceOperation(
    store.set,
    store.get,
    createPluginService(),
    "marketplace:add:y",
    async () => {
      observedOperationId = store.get().operationId;
      observedError = store.get().error;
      throw new Error("foreground failed");
    },
  );
  assert.equal(result, false);
  assert.equal(observedOperationId, "marketplace:add:y");
  assert.equal(observedError, null);
  assert.equal(store.state.operationId, null);
  assert.equal(store.state.operationVersion, 6);
  assert.equal(store.state.error, "foreground failed");
  assert.equal(store.state.lastFailedPluginId, null);
});

test("PluginStorePage 自动刷新传 background: true，手动更新保持前台语义", () => {
  assert.match(
    pluginStorePageSource,
    /claimMarketplaceAutoRefresh\(ZCODE_OFFICIAL_PLUGIN_MARKETPLACE_ID, official\.lastUpdated\)[\s\S]*?void updateMarketplace\(ZCODE_OFFICIAL_PLUGIN_MARKETPLACE_ID, pluginManagementService, \{\s*background: true,?\s*\}\);/u,
    "自动刷新必须传 { background: true }，避免与前台添加来源操作争抢共享状态",
  );
  assert.match(
    pluginStorePageSource,
    /await updateMarketplace\(null, pluginManagementService\);/u,
    "顶栏手动刷新不得改为 background",
  );
  assert.match(
    pluginStorePageSource,
    /void updateMarketplace\(marketplace, pluginManagementService\)/u,
    "来源对话框手动更新不得改为 background",
  );
});
