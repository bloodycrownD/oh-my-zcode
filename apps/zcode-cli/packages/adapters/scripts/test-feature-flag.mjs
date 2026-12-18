#!/usr/bin/env node
/**
 * 退役 feature flag 的兼容回归：旧用户配置文件里的 `features.compact` 键必须
 * 能继续通过校验并被静默剥离，不能把整份配置变成加载错误。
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
      ? "TEST PASS — retired feature flag tolerance (features.compact)"
      : `TEST FAIL — retired feature flag tolerance (exit code ${code})`,
  );
});

// ── T-M10 (step 26): the retired `features.compact` key must be survivable ──
// A user upgrading from an older build still has `features.compact` in their
// config.json. Removing the key from the schema must not turn that file into a
// load error: the strict object simply drops the unknown key, and the rest of
// the file (including the neighbouring live flags) still lands.
test("T-M10: config.json with the retired features.compact key loads and is stripped", () => {
  const fileConfig = {
    features: { compact: true, rewind: false },
  };
  assert.equal(ZCodeConfigFileSchema.safeParse(fileConfig).success, true);
  const parsed = ZCodeConfigFileSchema.parse(fileConfig);
  assert.equal("compact" in parsed.features, false, "retired key must not survive parsing");

  const { config, diagnostics } = parseConfigFileToRuntimePatchWithDiagnostics(fileConfig);
  assert.deepEqual(diagnostics, []);
  assert.equal("compact" in config.features, false);

  const port = createConfigPort();
  port.merge(config, ConfigScope.System);
  const features = port.getAll().features;
  assert.equal("compact" in features, false, "retired key must not reach the runtime config");
  // Neighbouring live flags in the same file are unaffected.
  assert.equal(features.rewind, false);
});

test("T-M10: the retired features.compact key is absent from every config surface", () => {
  assert.equal("FeatureCompact" in ConfigKey, false);
  assert.equal("compact" in DefaultRuntimeConfig.features, false);
  assert.equal("compact" in createConfigPort().getAll().features, false);
});
