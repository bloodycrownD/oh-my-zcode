import type { ModelSelectionView } from "@zcode/services";
import { readComposerRecent, resolveDraftInitialModelSelection } from "@/lib/composerRecent.js";
import type { ModelSelection } from "@zcode/shared";
import {
  persistV4ComposerDraft,
  readV4ComposerDraft,
  V4_DRAFT_SCOPE_ROOT,
  type V4ComposerDraft,
} from "@/v4/composer/composerDraftStore.js";

/**
 * 新任务的初始模型。设置页配置的「默认会话模型」优先于本工作区上次用过的模型：
 * 用户显式设了默认值，新任务却不照它来，这个设置就等于不存在。
 * 默认值与 Recent 一样经 View 校验（模型已删、档位失效时不选它），没配或校验不过才轮到 Recent。
 */
export function resolveNewTaskDraftModelSelection(
  view: ModelSelectionView,
  recent: ModelSelection | undefined,
): ModelSelection | undefined {
  const preferred = resolveDraftInitialModelSelection(view, null).selection;
  if (view.configuredDefaultSelection !== undefined) {
    const configured = resolveDraftInitialModelSelection(view, view.configuredDefaultSelection);
    if (configured.selection) return configured.selection;
  }
  return recent ?? preferred ?? undefined;
}

/** 普通新任务与首次分享导入共用初始化；模型取值见 resolveNewTaskDraftModelSelection。 */
export function initializeNewTaskDraft(
  draft: V4ComposerDraft,
  workspacePath: string,
  workspaceIdentity: string | undefined,
  view: ModelSelectionView,
): V4ComposerDraft {
  const recent = readComposerRecent(workspacePath, workspaceIdentity);
  return {
    ...draft,
    initializeFromNewTask: undefined,
    mode: recent?.mode === "plan" ? "build" : (recent?.mode ?? "build"),
    planEnabled: false,
    modelSelection: resolveNewTaskDraftModelSelection(view, recent?.modelSelection),
  };
}

/** 在激活首次导入的 Session 前调用；不依赖模型可执行，也不把原新任务正文带入分享。 */
export function seedImportedSessionDraft(result: {
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId: string;
  reused: boolean;
}): void {
  const { workspacePath, workspaceIdentity, sessionId, reused } = result;
  if (reused || readV4ComposerDraft(workspacePath, workspaceIdentity, sessionId)) return;
  const root = readV4ComposerDraft(workspacePath, workspaceIdentity, V4_DRAFT_SCOPE_ROOT);
  // 导入已创建真实 Session，旧初始化把空 snapshot 当成确定选择，跳过了新任务规则。
  // 显式标记首次导入来源，而非按“会话没模型”猜测；Root 的明确空选择也必须保留。
  persistV4ComposerDraft(
    workspacePath,
    workspaceIdentity,
    sessionId,
    root?.mode
      ? {
          text: "",
          mode: root.mode,
          planEnabled: root.planEnabled ?? false,
          modelSelection: root.modelSelection,
        }
      : { text: "", initializeFromNewTask: true },
  );
}
