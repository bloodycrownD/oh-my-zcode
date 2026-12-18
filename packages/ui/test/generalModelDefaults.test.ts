import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelSelectionView } from "@zcode/services";
import {
  AUTO_SESSION_MODEL_VALUE,
  buildDefaultModelSelection,
  INHERIT_WORKFLOW_MODEL_VALUE,
  selectionToPickerValue,
} from "../src/settings/generalModelDefaults.js";

const view = {
  providers: [
    {
      providerId: "provider-a",
      models: [
        {
          modelId: "model-a",
          config: { optionSpecs: { reasoningLevel: { values: ["low", "high"] } } },
        },
      ],
    },
  ],
} as unknown as Pick<ModelSelectionView, "providers">;

test("默认模型值编码与哨兵常量保持稳定", () => {
  assert.equal(
    selectionToPickerValue({ providerId: "provider-a", modelId: "model-a" }),
    "custom:provider-a:model-a",
  );
  assert.equal(AUTO_SESSION_MODEL_VALUE, "default-session:auto");
  assert.equal(INHERIT_WORKFLOW_MODEL_VALUE, "default-workflow:inherit");
});

test("选择模型时补齐最高思考档，支持显式档位覆盖", () => {
  assert.deepEqual(buildDefaultModelSelection("custom:provider-a:model-a", view), {
    providerId: "provider-a",
    modelId: "model-a",
    options: { reasoningLevel: "high" },
  });
  assert.deepEqual(buildDefaultModelSelection("provider-a/model-a$low", view), {
    providerId: "provider-a",
    modelId: "model-a",
    options: { reasoningLevel: "low" },
  });
});

test("模型不存在时返回 undefined", () => {
  assert.equal(buildDefaultModelSelection("custom:provider-a:missing", view), undefined);
  assert.equal(buildDefaultModelSelection("other-provider/model-a", view), undefined);
});
