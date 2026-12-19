import assert from "node:assert/strict";
import test from "node:test";
import type { ModelSelection } from "@zcode/shared";
import type { ModelSelectionView } from "@zcode/services";
import {
  resolveNewTaskDraftModelSelection,
  resolveSessionDraftModelSelection,
} from "@/v4/composer/newTaskDraft.js";
import { resolveWorkflowLaunchSubagentModel } from "@/components/workflow-timeline/subagent-model-label.js";

const DEFAULT: ModelSelection = { providerId: "zhipu", modelId: "glm-5.4" };
const RECENT: ModelSelection = { providerId: "opencode", modelId: "deepseek" };

const MODEL = {
  modelId: "glm-5.4",
  config: { optionSpecs: { reasoningLevel: { values: ["max"] } } },
};
const OTHER = {
  modelId: "deepseek",
  config: { optionSpecs: { reasoningLevel: { values: ["high"] } } },
};

function view(configuredDefault?: ModelSelection): ModelSelectionView {
  return {
    revision: 1,
    providers: [
      { providerId: "zhipu", models: [MODEL] },
      { providerId: "opencode", models: [OTHER] },
    ],
    ...(configuredDefault ? { configuredDefaultSelection: configuredDefault } : {}),
  } as unknown as ModelSelectionView;
}

test("配置了默认会话模型时，新任务用它而不是本工作区上次用过的模型", () => {
  assert.deepEqual(resolveNewTaskDraftModelSelection(view(DEFAULT), RECENT), DEFAULT);
  assert.equal(
    resolveNewTaskDraftModelSelection(
      view({ ...DEFAULT, options: { reasoningLevel: "max" } }),
      RECENT,
    )?.options?.reasoningLevel,
    "max",
  );
});

test("默认会话模型的模型已不在清单里时，退回上次用过的模型", () => {
  const gone: ModelSelection = { providerId: "opencode", modelId: "removed" };
  assert.equal(resolveNewTaskDraftModelSelection(view(gone), RECENT), RECENT);
});

test("都没设置时为空", () => {
  assert.equal(resolveNewTaskDraftModelSelection(view(), undefined), undefined);
});

test("新建工作流不带 subagent_model 时，确认窗说默认工作流模型", () => {
  assert.equal(
    resolveWorkflowLaunchSubagentModel({
      amend: false,
      configuredWorkflowDefault: {
        providerId: "opencode",
        modelId: "deepseek",
        options: { reasoningLevel: "max" },
      },
    }),
    "opencode/deepseek$max",
  );
});

test("显式 subagent_model 优先；修订与未配置时不猜", () => {
  const configuredWorkflowDefault = { ...DEFAULT, options: { reasoningLevel: "max" as const } };
  assert.equal(
    resolveWorkflowLaunchSubagentModel({
      explicit: "zhipu/glm-5.3",
      amend: false,
      configuredWorkflowDefault,
    }),
    "zhipu/glm-5.3",
  );
  assert.equal(
    resolveWorkflowLaunchSubagentModel({ amend: true, configuredWorkflowDefault }),
    undefined,
  );
  assert.equal(resolveWorkflowLaunchSubagentModel({ amend: false }), undefined);
});

const SESSION_SELECTION: ModelSelection = {
  providerId: "p",
  modelId: "m",
  options: { reasoningLevel: "max" },
};

test("已有会话：草稿没有思考档位时采用会话保存的选择", () => {
  assert.deepEqual(
    resolveSessionDraftModelSelection(
      { modelSelection: { providerId: "p", modelId: "m" } },
      SESSION_SELECTION,
    ),
    SESSION_SELECTION,
  );
  assert.deepEqual(resolveSessionDraftModelSelection({}, SESSION_SELECTION), SESSION_SELECTION);
});

test("已有会话：草稿已有档位时不动，会话没有档位时也不采用", () => {
  const own: ModelSelection = {
    providerId: "p",
    modelId: "other",
    options: { reasoningLevel: "low" },
  };
  assert.equal(
    resolveSessionDraftModelSelection({ modelSelection: own }, SESSION_SELECTION),
    undefined,
  );
  assert.equal(resolveSessionDraftModelSelection({}, { providerId: "p", modelId: "m" }), undefined);
  assert.equal(resolveSessionDraftModelSelection({}, undefined), undefined);
});
