import { useEffect, useSyncExternalStore } from "react";
import type { ISettingService } from "@zcode/services";
import { USER_INSTRUCTIONS_MAX_BYTES } from "@zcode/shared";
import {
  TID_SETTINGS_PERSONALIZATION_EDITOR,
  TID_SETTINGS_PERSONALIZATION_SIZE_HINT,
} from "@zcode/shared/test-ids";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl, type IntlInstance } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsFormTextarea } from "@/settings/SettingsFormTextarea.js";
import {
  countUserInstructionsBytes,
  createPersonalizationAutosave,
  formatUserInstructionsKb,
} from "@/settings/personalizationAutosave.js";

type PersonalizationSettingService = Pick<
  ISettingService,
  "getUserInstructions" | "saveUserInstructions"
>;

let latestIntl: IntlInstance | null = null;

// 状态放在模块级 controller（不随分区卸载销毁）：保存失败可能发生在组件已卸载后的
// 卸载冲刷阶段，toast 仍需要拿到最近一次渲染时的 intl 实例。
const personalizationAutosave = createPersonalizationAutosave({
  onLoadError: (error) => {
    logger.warn("[PersonalizationSection] 读取个性化指令失败", {
      error: error instanceof Error ? error.message : String(error),
    });
  },
  onSaveError: (error) => {
    logger.warn("[PersonalizationSection] 保存个性化指令失败", {
      error: error instanceof Error ? error.message : String(error),
    });
    const message = latestIntl?.formatMessage({ id: "settings.personalization.saveFailed" });
    if (message) {
      toast(message);
    }
  },
});

/**
 * 个性化（用户自定义指令）设置分区。
 * 唯一事实源是 `~/.omz/AGENTS.md`（CLI 读取的用户级默认指令，注入所有后续会话）。
 * 与上游不同（omz 设置页统一自动保存，不保留「保存/取消」按钮）：草稿变化后防抖自动保存，
 * 失败时 toast 并回滚到上次成功态；超限时不保存也不回滚，让用户删减。
 * 仅桌面本地入口渲染编辑器（Web 端只给本地桌面端指引，不发起任何读写）。
 */
export function PersonalizationSection({
  settingService,
  isDesktop = false,
}: {
  settingService: PersonalizationSettingService;
  /** 仅桌面本地入口可编辑：手机远控的 base services 可能归属远程 Source
   *（remoteWorkspaceServiceCollection 把远程 Source 的 settingService 注册进该
   * workspace 的服务集合，文件路径不是跨机器身份），编辑会写错机器。 */
  isDesktop?: boolean;
}) {
  // Web 远控不发起任何个性化读写，只给本地桌面端指引（同 WorkspaceFileSearchSection
  // 的无 workspace 分层先例：提前返回，不挂服务解析 hook 链）。
  if (!isDesktop) {
    return <LocalOnlyPersonalizationHint />;
  }
  return <DesktopPersonalizationEditor settingService={settingService} />;
}

function LocalOnlyPersonalizationHint() {
  const { intl } = useZCodeIntl();
  return (
    <p className="text-ui-base leading-6 text-foreground-subtle">
      {intl.formatMessage({ id: "settings.personalization.localOnly" })}
    </p>
  );
}

function DesktopPersonalizationEditor({
  settingService,
}: {
  settingService: PersonalizationSettingService;
}) {
  const { intl } = useZCodeIntl();
  latestIntl = intl;
  const state = useSyncExternalStore(
    personalizationAutosave.subscribe,
    personalizationAutosave.getState,
    personalizationAutosave.getState,
  );

  useEffect(() => {
    void personalizationAutosave.load(settingService);
    return () => {
      // 自动保存没有显式保存按钮：离开分区/组件卸载时立即冲刷脏草稿（仅 dirty、未超限由 controller 判定）。
      void personalizationAutosave.flush();
    };
  }, [settingService]);

  const { readState, draft } = state;
  const draftBytes = countUserInstructionsBytes(draft);
  const overLimit = draftBytes > USER_INSTRUCTIONS_MAX_BYTES;

  return (
    // 编辑器直接铺在页面背景上（同参照界面）；指令是自然语言，不用等宽字体。
    <div className="space-y-4">
      <p className="text-ui-base text-foreground-subtle">
        {intl.formatMessage({ id: "settings.personalization.description" })}
      </p>
      {readState === "error" ? (
        <div className="space-y-2">
          <p className="text-ui-base text-foreground-subtle">
            {intl.formatMessage({ id: "settings.personalization.loadFailed" })}
          </p>
          <Button variant="outline" size="sm" onClick={() => void personalizationAutosave.retry()}>
            {intl.formatMessage({ id: "common.retry" })}
          </Button>
        </div>
      ) : null}
      {/* 基础 Textarea 的 border-input 在浅色主题是白色（白底上不可见），改用
          SettingsFormTextarea 的 border-input-border：各主题下都是清晰的灰色框线。
          读取成功前禁用：没有基线就无法判定脏态；保存中不 disabled，允许继续输入（记为尾随草稿）。 */}
      <SettingsFormTextarea
        value={draft}
        onChange={(event) => personalizationAutosave.setDraft(event.target.value)}
        onBlur={() => void personalizationAutosave.flush()}
        spellCheck={false}
        disabled={readState !== "ready"}
        className="min-h-64 w-full text-ui-base"
        placeholder={intl.formatMessage({ id: "settings.personalization.placeholder" })}
        aria-label={intl.formatMessage({ id: "settings.personalization.editorLabel" })}
        data-testid={TID_SETTINGS_PERSONALIZATION_EDITOR}
      />
      <div className="flex items-start justify-between gap-3">
        {overLimit ? (
          <p
            className="text-ui-base text-destructive"
            data-testid={TID_SETTINGS_PERSONALIZATION_SIZE_HINT}
          >
            {intl.formatMessage({ id: "settings.personalization.sizeOverLimit" })}
          </p>
        ) : (
          <span />
        )}
        <span
          className={`text-ui-sm shrink-0 ${overLimit ? "text-destructive" : "text-foreground-subtlest"}`}
        >
          {intl.formatMessage(
            { id: "settings.personalization.sizeCount" },
            {
              used: formatUserInstructionsKb(draftBytes),
              limit: formatUserInstructionsKb(USER_INSTRUCTIONS_MAX_BYTES),
            },
          )}
        </span>
      </div>
    </div>
  );
}
