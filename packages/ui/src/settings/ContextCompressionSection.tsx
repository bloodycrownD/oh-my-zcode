import { useEffect, useState, type FocusEvent } from "react";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import {
  CONTEXT_COMPRESSION_RANGES,
  contextCompressionFromForm,
  contextCompressionToForm,
  thresholdToTokens,
  type ContextCompressionField,
  type ContextCompressionForm,
} from "@/settings/contextCompressionForm.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

export function ContextCompressionSection({
  contextWindowTokens,
}: {
  contextWindowTokens: number | null;
}) {
  const { intl } = useZCodeIntl();
  const { settings, update } = useSettings();
  const [draft, setDraft] = useState<ContextCompressionForm>(() =>
    contextCompressionToForm(settings?.contextCompression),
  );
  const [invalidField, setInvalidField] = useState<ContextCompressionField | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(contextCompressionToForm(settings?.contextCompression));
  }, [settings?.contextCompression]);

  const save = async (next: ContextCompressionForm) => {
    setDraft(next);
    const result = contextCompressionFromForm(next, contextWindowTokens);
    if ("invalidField" in result) {
      setInvalidField(result.invalidField);
      return;
    }
    setInvalidField(null);
    setSaving(true);
    try {
      await update({ contextCompression: result.config });
    } catch (error) {
      logger.warn("[settings] 更新上下文压缩设置失败", { error: String(error) });
      toast(intl.formatMessage({ id: "settings.contextCompression.saveError" }));
    } finally {
      setSaving(false);
    }
  };

  const t = (id: string) => intl.formatMessage({ id });
  const equivalent = (threshold: ContextCompressionForm["compressThreshold"]) => {
    const value = Number(threshold.value);
    if (!Number.isFinite(value)) return "";
    return t("settings.contextCompression.equivalentTokens").replace(
      "{tokens}",
      thresholdToTokens({ value, unit: threshold.unit }, contextWindowTokens).toLocaleString(),
    );
  };

  const thresholdRow = (
    field: "compressThreshold" | "baselineThreshold",
    labelId: string,
    descriptionId: string,
  ) => {
    const threshold = draft[field];
    const range = CONTEXT_COMPRESSION_RANGES[threshold.unit];
    return (
      <SettingsRow
        controlLayout="wide"
        label={t(labelId)}
        description={
          <>
            <span>{`${t(descriptionId)} ${equivalent(threshold)}`}</span>
            {invalidField === field ? (
              <div className="mt-1 text-ui-sm text-danger">
                {t("settings.contextCompression.invalid")}
              </div>
            ) : null}
          </>
        }
        control={
          <div className="flex items-center gap-2">
            <Input
              type="number"
              min={range.min}
              max={range.max}
              value={threshold.value}
              disabled={saving || !settings}
              aria-label={t(labelId)}
              className="w-24"
              onChange={(event) =>
                setDraft({ ...draft, [field]: { ...threshold, value: event.target.value } })
              }
              onBlur={(event: FocusEvent<HTMLInputElement>) =>
                void save({ ...draft, [field]: { ...threshold, value: event.target.value } })
              }
            />
            <Select
              value={threshold.unit}
              disabled={saving || !settings}
              onValueChange={(unit) =>
                save({ ...draft, [field]: { ...threshold, unit: unit as "percent" | "tokens" } })
              }
            >
              <SelectTrigger className="w-36" aria-label={t(labelId)}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="percent">
                  {t("settings.contextCompression.unit.percent")}
                </SelectItem>
                <SelectItem value="tokens">
                  {t("settings.contextCompression.unit.tokens")}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>
        }
      />
    );
  };

  const intRow = (
    field: "protectedMessages" | "fieldCapChars" | "idleMinutes" | "agentSummaryAggregateTokens",
    labelId: string,
    descriptionId: string,
  ) => {
    const range = CONTEXT_COMPRESSION_RANGES[field];
    return (
      <SettingsRow
        label={t(labelId)}
        description={t(descriptionId)}
        detail={
          invalidField === field ? (
            <div className="mt-1 text-ui-sm text-danger">
              {t("settings.contextCompression.invalid")}
            </div>
          ) : undefined
        }
        control={
          <Input
            type="number"
            min={range.min}
            max={range.max}
            value={draft[field]}
            disabled={saving || !settings}
            aria-label={t(labelId)}
            onChange={(event) => setDraft({ ...draft, [field]: event.target.value })}
            onBlur={(event) => save({ ...draft, [field]: event.target.value })}
          />
        }
      />
    );
  };

  return (
    <div className="space-y-4">
      <SettingsGroupCard>
        <SettingsRow
          label={t("settings.contextCompression.enabled")}
          description={t("settings.contextCompression.enabledDescription")}
          control={
            <Switch
              checked={draft.enabled}
              disabled={saving || !settings}
              onCheckedChange={(enabled) => void save({ ...draft, enabled })}
            />
          }
        />
        {thresholdRow(
          "compressThreshold",
          "settings.contextCompression.compressThreshold",
          "settings.contextCompression.compressThresholdDescription",
        )}
        {thresholdRow(
          "baselineThreshold",
          "settings.contextCompression.baselineThreshold",
          "settings.contextCompression.baselineThresholdDescription",
        )}
        {intRow(
          "protectedMessages",
          "settings.contextCompression.protectedMessages",
          "settings.contextCompression.protectedMessagesDescription",
        )}
        {intRow(
          "fieldCapChars",
          "settings.contextCompression.fieldCapChars",
          "settings.contextCompression.fieldCapCharsDescription",
        )}
        {intRow(
          "idleMinutes",
          "settings.contextCompression.idleMinutes",
          "settings.contextCompression.idleMinutesDescription",
        )}
        <SettingsRow
          label={t("settings.contextCompression.agentSummaryEnabled")}
          description={t("settings.contextCompression.agentSummaryEnabledDescription")}
          control={
            <Switch
              checked={draft.agentSummaryEnabled}
              disabled={saving || !settings}
              onCheckedChange={(agentSummaryEnabled) =>
                void save({ ...draft, agentSummaryEnabled })
              }
            />
          }
        />
        {intRow(
          "agentSummaryAggregateTokens",
          "settings.contextCompression.agentSummaryAggregateTokens",
          "settings.contextCompression.agentSummaryAggregateTokensDescription",
        )}
      </SettingsGroupCard>
      <p className="px-4 text-ui-sm leading-6 text-foreground-subtle">
        {t("settings.contextCompression.appliesToNewSessions")}
      </p>
    </div>
  );
}
