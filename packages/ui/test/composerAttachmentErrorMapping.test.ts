/**
 * 附件错误映射源码形状守卫：图片超限/缺内容必须映射到 locale 可读文案，
 * 不能掉进 error.message 把内部错误码（oversized-inline-image-attachment）展示给用户。
 *
 * 运行形态：node_modules/.bin/tsx --test packages/ui/test/composerAttachmentErrorMapping.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const hookSource = readFileSync(
  join(here, "..", "src", "v4", "composer", "useComposerAttachments.ts"),
  "utf8",
);
const zhLocaleSource = readFileSync(join(here, "..", "src", "i18n", "locales", "zh-CN.ts"), "utf8");
const enLocaleSource = readFileSync(join(here, "..", "src", "i18n", "locales", "en-US.ts"), "utf8");

function readLocaleEntry(source: string, key: string): string | undefined {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`"${escapedKey}":\\s*"([^"]*)"`, "u").exec(source)?.[1];
}

test("useComposerAttachments 导入图片错误类并格式化为可读文案", () => {
  const attachmentImport = /import\s*\{[\s\S]*?\}\s*from\s*"@\/lib\/chatAttachments\.js";/u.exec(
    hookSource,
  )?.[0];
  assert.ok(attachmentImport, "应存在 @/lib/chatAttachments.js 的具名导入");
  assert.match(attachmentImport, /\bOversizedInlineImageAttachmentError\b/u);
  assert.match(attachmentImport, /\bMissingInlineImageContentError\b/u);

  const mappingStart = hookSource.indexOf("const message =");
  const mappingEnd = hookSource.indexOf("const transient =", mappingStart);
  assert.ok(mappingStart >= 0 && mappingEnd > mappingStart, "应能定位错误映射分支");
  const mapping = hookSource.slice(mappingStart, mappingEnd);

  assert.match(
    mapping,
    /error instanceof OversizedInlineImageAttachmentError\s*\?\s*intl\.formatMessage\(\s*\{\s*id: "chat\.attachments\.oversizedInlineImage"\s*\},\s*\{[\s\S]*?filename: error\.filename,[\s\S]*?size: formatAttachmentSize\(error\.sizeBytes\),[\s\S]*?maxSize: formatAttachmentSize\(error\.maxSizeBytes\),/u,
    "图片超限错误必须映射到 chat.attachments.oversizedInlineImage 并带 filename/size/maxSize",
  );
  assert.match(
    mapping,
    /error instanceof MissingInlineImageContentError\s*\?\s*intl\.formatMessage\(\s*\{\s*id: "chat\.attachments\.missingInlineImageContent"\s*\},\s*\{[\s\S]*?filename: error\.filename,?\s*\},/u,
    "图片缺内容错误必须映射到 chat.attachments.missingInlineImageContent 并带 filename",
  );

  const oversizedImageIndex = mapping.indexOf("OversizedInlineImageAttachmentError");
  const missingImageIndex = mapping.indexOf("MissingInlineImageContentError");
  const videoIndex = mapping.indexOf("OversizedInlineVideoAttachmentError");
  assert.ok(oversizedImageIndex >= 0 && missingImageIndex >= 0 && videoIndex >= 0);
  assert.ok(oversizedImageIndex < videoIndex, "图片超限分支应在 video 分支之前");
  assert.ok(missingImageIndex < videoIndex, "图片缺内容分支应在 video 分支之前");
});

test("中英文 locale 均包含图片错误文案与对应占位符", () => {
  for (const [localeName, source] of [
    ["zh-CN", zhLocaleSource],
    ["en-US", enLocaleSource],
  ] as const) {
    const oversized = readLocaleEntry(source, "chat.attachments.oversizedInlineImage");
    assert.ok(oversized, `${localeName} 缺少 chat.attachments.oversizedInlineImage`);
    for (const placeholder of ["{filename}", "{size}", "{maxSize}"]) {
      assert.ok(
        oversized.includes(placeholder),
        `${localeName} chat.attachments.oversizedInlineImage 缺少占位符 ${placeholder}`,
      );
    }

    const missing = readLocaleEntry(source, "chat.attachments.missingInlineImageContent");
    assert.ok(missing, `${localeName} 缺少 chat.attachments.missingInlineImageContent`);
    assert.ok(
      missing.includes("{filename}"),
      `${localeName} chat.attachments.missingInlineImageContent 缺少占位符 {filename}`,
    );
  }
});
