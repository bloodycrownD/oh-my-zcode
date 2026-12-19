import assert from "node:assert/strict";
import { test } from "node:test";
import { shouldReloadWatchedFileForEvent } from "../src/hooks/useWatchedFileReload.js";

test("父目录事件里的 changedPath 指向当前预览文件时刷新", () => {
  assert.equal(
    shouldReloadWatchedFileForEvent(
      { dirPath: "D:\\Dev\\demo", changedPath: "D:\\Dev\\demo\\src\\app.ts" },
      "d:/dev/demo/src/app.ts",
    ),
    true,
  );
});

test("同目录其他文件变化时不刷新当前预览", () => {
  assert.equal(
    shouldReloadWatchedFileForEvent(
      { dirPath: "D:\\Dev\\demo", changedPath: "D:\\Dev\\demo\\src\\other.ts" },
      "D:\\Dev\\demo\\src\\app.ts",
    ),
    false,
  );
});

test("只有目录事件、没有具体路径时保守刷新", () => {
  assert.equal(
    shouldReloadWatchedFileForEvent({ dirPath: "/workspace/src" }, "/workspace/src/app.ts"),
    true,
  );
});
