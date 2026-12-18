import { useCallback, useMemo, useState } from "react";
import { ZCODE_AGENT_PROVIDER, type ModelSelection } from "@zcode/shared";
import { ModelConfigSelect, type ModelSelectGroup } from "@/ModelConfigSelect.js";
import { toast } from "@/components/ui/toast.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  buildRegistryModelSelectGroups,
  resolveModelDisplayName,
} from "@/lib/modelSelectionGroups.js";
import {
  AUTO_SESSION_MODEL_VALUE,
  buildDefaultModelSelection,
  INHERIT_WORKFLOW_MODEL_VALUE,
  selectionToPickerValue,
} from "@/settings/generalModelDefaults.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

const NEVER_LOCKED = () => false;

function DefaultModelRow({
  label,
  description,
  value,
  triggerLabel,
  footerLabel,
  footerValue,
  modelGroups,
  pending,
  disabled,
  triggerTestId,
  onValueChange,
}: {
  label: string;
  description: string;
  value: string;
  triggerLabel: string;
  footerLabel: string;
  footerValue: string;
  modelGroups: readonly ModelSelectGroup[];
  pending: boolean;
  disabled: boolean;
  triggerTestId: string;
  onValueChange: (value: string | undefined) => Promise<void>;
}) {
  const { intl } = useZCodeIntl();
  const footerActions = useMemo(
    () => [
      {
        key: `${triggerTestId}:reset`,
        label: footerLabel,
        selected: value === footerValue,
        onSelect: () => void onValueChange(undefined),
      },
    ],
    [footerLabel, footerValue, onValueChange, triggerTestId, value],
  );

  return (
    <SettingsRow
      label={label}
      description={description}
      control={
        <span
          data-testid={triggerTestId}
          data-model-current-value={value}
          className="inline-flex min-w-0"
        >
          <ModelConfigSelect
            modelGroups={modelGroups}
            normalizedValue={value}
            triggerLabel={triggerLabel}
            showManageModelsAction={false}
            lockReasonMessage=""
            isItemLocked={NEVER_LOCKED}
            onValueChange={(nextValue) => void onValueChange(nextValue)}
            footerActions={footerActions}
            manageModelsLabel={intl.formatMessage({ id: "chat.toolbar.model.manageModels" })}
            contentSide="bottom"
            contentAlign="end"
            focusSelectorOnClose={null}
            labelVisibilityClassName="inline-flex min-w-0"
            triggerClassName="h-8 w-[192px] min-w-0 justify-between rounded-lg border border-input-border bg-input px-3 py-1.5 text-foreground hover:border-input-border-hover hover:bg-input focus-visible:border-input-border-focused focus-visible:bg-input-focused"
            triggerLabelClassName="inline-flex min-w-0 truncate text-left"
            triggerTestId={`${triggerTestId}-button`}
            disabled={disabled || pending}
            pending={pending}
          />
        </span>
      }
    />
  );
}

/**
 * 常规设置里的模型默认值：
 * - 默认会话模型写入 Personal Provider Config 的 defaultModelSelection（与新建任务偏好同源）；
 * - 默认工作流模型写入同一文件的 defaultWorkflowModelSelection，供新建/已有会话里的 workflow run 读取。
 */
export function GeneralModelDefaultsSection() {
  const { intl } = useZCodeIntl();
  const services = useBaseWorkspaceServices();
  const modelSelectionRead = useModelSelectionServiceView(services.modelSelectionService);
  const view = modelSelectionRead.state.status === "ready" ? modelSelectionRead.state.view : null;
  const [pending, setPending] = useState<"session" | "workflow" | null>(null);

  const modelGroups = useMemo(() => {
    if (!view) return [];
    return buildRegistryModelSelectGroups(ZCODE_AGENT_PROVIDER, view, {
      startPlanBadgeLabel: intl.formatMessage({
        id: "settings.modelProvider.connectionMode.startPlanBadge",
      }),
      apiKeyLabel: intl.formatMessage({ id: "settings.modelProvider.apiKey" }),
      codingPlanLabel: intl.formatMessage({
        id: "settings.modelProvider.connectionMode.codingPlan",
      }),
    });
  }, [intl, view]);

  const configuredSession = view?.configuredDefaultSelection;
  const configuredWorkflow = view?.configuredWorkflowDefaultSelection;

  const sessionValue = configuredSession
    ? selectionToPickerValue(configuredSession)
    : AUTO_SESSION_MODEL_VALUE;
  const workflowValue = configuredWorkflow
    ? selectionToPickerValue(configuredWorkflow)
    : INHERIT_WORKFLOW_MODEL_VALUE;

  const resolveDisplayLabel = useCallback(
    (selection: ModelSelection | undefined, fallback: string): string => {
      if (!selection) return fallback;
      const pickerValue = selectionToPickerValue(selection);
      return (
        resolveModelDisplayName(modelGroups, pickerValue) ??
        `${selection.providerId}/${selection.modelId}`
      );
    },
    [modelGroups],
  );

  const saveSelection = useCallback(
    async (kind: "session" | "workflow", nextValue: string | undefined) => {
      if (!view || pending !== null) return;
      let selection: ModelSelection | undefined;
      if (nextValue !== undefined) {
        selection = buildDefaultModelSelection(nextValue, view);
        if (!selection) {
          toast(intl.formatMessage({ id: "settings.defaultModelUnavailable" }));
          return;
        }
      }
      setPending(kind);
      try {
        if (kind === "session") {
          await services.modelSelectionService.saveConfiguredDefault(selection);
        } else {
          await services.modelSelectionService.saveConfiguredWorkflowDefault(selection);
        }
        modelSelectionRead.reload();
      } catch (error) {
        toast(
          `${intl.formatMessage({ id: "settings.defaultModelSaveFailed" })} ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      } finally {
        setPending(null);
      }
    },
    [intl, modelGroups, modelSelectionRead, pending, services.modelSelectionService, view],
  );

  const disabled = modelSelectionRead.state.status !== "ready" || pending !== null;

  return (
    <SettingsGroupCard>
      <DefaultModelRow
        label={intl.formatMessage({ id: "settings.defaultSessionModel" })}
        description={intl.formatMessage({ id: "settings.defaultSessionModelDescription" })}
        value={sessionValue}
        triggerLabel={resolveDisplayLabel(
          configuredSession,
          intl.formatMessage({ id: "settings.defaultSessionModelAuto" }),
        )}
        footerLabel={intl.formatMessage({ id: "settings.defaultSessionModelAuto" })}
        footerValue={AUTO_SESSION_MODEL_VALUE}
        modelGroups={modelGroups}
        pending={pending === "session"}
        disabled={disabled}
        triggerTestId="settings-default-session-model-trigger"
        onValueChange={(nextValue) =>
          saveSelection("session", nextValue === AUTO_SESSION_MODEL_VALUE ? undefined : nextValue)
        }
      />
      <DefaultModelRow
        label={intl.formatMessage({ id: "settings.defaultWorkflowModel" })}
        description={intl.formatMessage({
          id: "settings.defaultWorkflowModelDescription",
        })}
        value={workflowValue}
        triggerLabel={resolveDisplayLabel(
          configuredWorkflow,
          intl.formatMessage({ id: "settings.defaultWorkflowModelInherit" }),
        )}
        footerLabel={intl.formatMessage({ id: "settings.defaultWorkflowModelInherit" })}
        footerValue={INHERIT_WORKFLOW_MODEL_VALUE}
        modelGroups={modelGroups}
        pending={pending === "workflow"}
        disabled={disabled}
        triggerTestId="settings-default-workflow-model-trigger"
        onValueChange={(nextValue) =>
          saveSelection(
            "workflow",
            nextValue === INHERIT_WORKFLOW_MODEL_VALUE ? undefined : nextValue,
          )
        }
      />
    </SettingsGroupCard>
  );
}
