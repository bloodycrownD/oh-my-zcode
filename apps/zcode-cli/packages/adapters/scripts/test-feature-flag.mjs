#!/usr/bin/env node
/**
 * `features.compact` 开关回归（上游压缩语义，T-A4）。
 *
 * 上游把 `features.compact` 作为压缩子系统的开关，默认开启：
 *   - contracts 注册 ConfigKey.FeatureCompact / ConfigValue / RuntimeConfig / 默认值
 *   - adapters 的 ZCodeConfigFileSchema 接受该键，ConfigStore.merge() 透传，
 *     getAll() 缺省回落 true，getDefaultValue() 可查默认值
 *   - 显式 false 覆盖默认开启，且能被后续 merge 保留
 *
 * Runs on `node:test` (no vitest/jest in this repo), importing the compiled
 * `dist/` — run `pnpm --filter @zcode/adapters build` first.
 *
 * Several workspace packages (`@zcode/shared`, `@zcode/model-option-map`, ...)
 * publish raw TypeScript as their entry points, so plain `node` cannot load
 * them: internal `.js` specifiers do not remap to `.ts`, and strip-only mode
 * rejects parameter properties. Each ships a compiled `dist/` with the same
 * layout, so the resolve hook below redirects them there — keeping the test
 * dependency-free, with no experimental loader flags and no stubbed code.
 *
 * Exits 0 when every test passes, 1 otherwise.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const TS_SOURCE_PACKAGES = new Set(["@zcode/shared", "@zcode/model-option-map"]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    const packageName = TS_SOURCE_PACKAGES.has(specifier)
      ? specifier
      : TS_SOURCE_PACKAGES.has(`${specifier.split("/").slice(0, 2).join("/")}`)
        ? `${specifier.split("/").slice(0, 2).join("/")}`
        : null;
    if (packageName !== null) {
      const distRoot = `${REPO_ROOT}packages/${packageName.slice("@zcode/".length)}/dist/`;
      const subpath = specifier === packageName ? "index" : specifier.slice(packageName.length + 1);
      for (const candidate of [`${distRoot}${subpath}.js`, `${distRoot}${subpath}/index.js`]) {
        if (existsSync(candidate))
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
      throw new Error(`no compiled dist for "${specifier}" — build ${packageName} first`);
    }
    return nextResolve(specifier, context);
  },
});

// Dynamic imports: the resolve hook above must be registered before the
// adapters config barrel (and its `@zcode/shared` chain) is evaluated.
const { ConfigKey, ConfigScope, DefaultRuntimeConfig } = await import("@zcode/contracts");
const { createConfigPort } = await import("../dist/config/index.js");
const { ZCodeConfigFileSchema, parseConfigFileToRuntimePatchWithDiagnostics } =
  await import("../dist/config/schema.js");

// Printed from the exit handler, not `after()`: the node:test `after` hook runs
// before the runner has assigned the exit code, so it would always report PASS.
process.on("exit", (code) => {
  const passed = code === 0;
  console.log("");
  console.log(
    passed
      ? "TEST PASS — features.compact upstream semantics"
      : `TEST FAIL — features.compact upstream semantics (exit code ${code})`,
  );
});

// ── T-M10 / T-A4: `features.compact` works per upstream semantics ──────────
test("T-A4: ConfigKey + DefaultRuntimeConfig register features.compact (default on)", () => {
  assert.equal(ConfigKey.FeatureCompact, "features.compact");
  assert.equal("compact" in DefaultRuntimeConfig.features, true);
  assert.equal(DefaultRuntimeConfig.features.compact, true);
});

test("T-A4: config.json with features.compact parses and reaches the runtime config", () => {
  const fileConfig = {
    features: { compact: true, rewind: false },
  };
  assert.equal(ZCodeConfigFileSchema.safeParse(fileConfig).success, true);
  const parsed = ZCodeConfigFileSchema.parse(fileConfig);
  assert.equal(parsed.features?.compact, true, "compact key must survive parsing");

  const { config, diagnostics } = parseConfigFileToRuntimePatchWithDiagnostics(fileConfig);
  assert.deepEqual(diagnostics, []);
  assert.equal(config.features?.compact, true);

  const port = createConfigPort();
  port.merge(config, ConfigScope.System);
  const features = port.getAll().features;
  assert.equal(features.compact, true, "compact key must reach the runtime config");
  // Neighbouring live flags in the same file are unaffected.
  assert.equal(features.rewind, false);
});

test("T-A4: getAll() defaults features.compact to true and explicit false overrides it", () => {
  // `createConfigPort({})` leaves the store empty, so getAll() takes the literal fallback.
  assert.equal(createConfigPort({}).getAll().features.compact, true);
  assert.equal(createConfigPort().getAll().features.compact, true);
  assert.equal(createConfigPort().get(ConfigKey.FeatureCompact), true);
  assert.equal(createConfigPort().has(ConfigKey.FeatureCompact), true);

  const port = createConfigPort();
  port.merge({ features: { compact: false } }, ConfigScope.User);
  assert.equal(port.getAll().features.compact, false);
  assert.equal(port.get(ConfigKey.FeatureCompact), false);
});

test("T-A4: explicit compact:false survives a merge that omits the key", () => {
  const config = createConfigPort({ features: { compact: false } });
  config.merge({ features: { rewind: true } }, ConfigScope.Project);
  assert.equal(config.getAll().features.compact, false);
  config.merge({ features: { compact: true } }, ConfigScope.Cli);
  assert.equal(config.getAll().features.compact, true);
});

test("T-A4: end-to-end config file compact:false reaches getAll()", () => {
  const { config } = parseConfigFileToRuntimePatchWithDiagnostics({
    features: { compact: false },
  });
  const port = createConfigPort();
  port.merge(config, ConfigScope.System);
  assert.equal(port.getAll().features.compact, false);
});
