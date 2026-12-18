import type { ModelSelection } from "@zcode/shared";
import type { ModelSelectionView } from "@zcode/services";
import { encodeCustomModelValue } from "../lib/zcodeCustomModelValue.js";
import { parseModelPickerValue } from "../lib/zcodeSessionProjection.js";

export const AUTO_SESSION_MODEL_VALUE = "default-session:auto";
export const INHERIT_WORKFLOW_MODEL_VALUE = "default-workflow:inherit";

export function selectionToPickerValue(selection: ModelSelection): string {
  return encodeCustomModelValue(selection.providerId, selection.modelId);
}

/** 把设置页模型选择器的 value 解析成可执行选择；档位按 Registry 默认规则取最高档。 */
export function buildDefaultModelSelection(
  value: string,
  view: Pick<ModelSelectionView, "providers">,
): ModelSelection | undefined {
  const parsed = parseModelPickerValue(value);
  const provider = view.providers.find((candidate) => candidate.providerId === parsed.providerId);
  const model = provider?.models.find((candidate) => candidate.modelId === parsed.modelId);
  const levels = model?.config.optionSpecs.reasoningLevel.values ?? [];
  const requested = parsed.options?.reasoningLevel;
  const reasoningLevel =
    requested !== undefined && levels.includes(requested) ? requested : levels.at(-1);
  if (!model || reasoningLevel === undefined) return undefined;
  return {
    providerId: parsed.providerId,
    modelId: parsed.modelId,
    options: { reasoningLevel },
  };
}
