// T-N5（notice）：状态面板模型里的会话便签——原文透传、空白视为无、计入 hasContent。
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

// 被测模块经 `@/lib/planToolCall.js` 别名导入（packages/ui/tsconfig.json 的
// paths），而仓库根 `test:v4-perf` 直接以 `tsx --test` 运行且根目录没有
// tsconfig.json，别名不生效。这里在导入被测模块前挂同步 resolve 钩子把 `@/`
// 落到真实文件——与 core scripts 里 registerHooks 兜底 dist 同一范式。
// 别名写的是 `.js` 后缀（NodeNext 规范），真实文件是 `.ts`，故按候选依次探测。
const UI_SRC_ROOT = fileURLToPath(new URL("../src/", import.meta.url));
function resolveAlias(specifier: string): string | undefined {
  const relative = specifier.slice("@/".length);
  for (const candidate of [
    `${UI_SRC_ROOT}${relative}`,
    `${UI_SRC_ROOT}${relative.replace(/\.js$/, ".ts")}`,
    `${UI_SRC_ROOT}${relative.replace(/\.js$/, ".tsx")}`,
  ]) {
    if (existsSync(candidate)) return pathToFileURL(candidate).href;
  }
  return undefined;
}
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const url = resolveAlias(specifier);
      if (url) return { shortCircuit: true, url };
    }
    return nextResolve(specifier, context);
  },
});
