/**
 * 个性化（用户自定义指令）自动保存状态机。
 *
 * 为什么自动保存：omz 设置页其余表单项都是即时生效（没有「保存/取消」按钮），
 * 个性化作为同一设置页里的编辑区保持一致的交互心智；保存失败时 toast 并回滚到
 * 上次成功态，避免给用户「已保存」的假象。与上游显式保存版不同，本控制器不提供取消动作。
 *
 * 为什么状态放在模块级 controller：分区切走时组件会卸载，草稿与在途保存不能随组件销毁；
 * 重新进入分区时若文件内容仍等于 baseline 且草稿有未保存修改则保留草稿，否则文件优先。
 *
 * 双层失效边界（借鉴上游 PersonalizationSection）：
 * - generation 绑定 settingService 实例身份：换实例（重连/切换 Host）整体重置，
 *   旧实例的在途读取/保存回调一律失效；
 * - loadRequestId 标记每次读取与保存提交：迟到的旧读取不得覆盖已保存的新基线与草稿。
 */
import { USER_INSTRUCTIONS_MAX_BYTES } from "@zcode/shared";

export const PERSONALIZATION_AUTOSAVE_DEBOUNCE_MS = 600;
export const PERSONALIZATION_AUTOSAVE_MAX_WAIT_MS = 2000;

export function countUserInstructionsBytes(content: string): number {
  return new TextEncoder().encode(content).length;
}

export function formatUserInstructionsKb(bytes: number): string {
  return `${Math.ceil(bytes / 1024)} KB`;
}

export interface PersonalizationSettingServiceLike {
  getUserInstructions(): Promise<{ content: string; filePath: string }>;
  saveUserInstructions(content: string): Promise<{ filePath: string }>;
}

export type PersonalizationReadState = "loading" | "ready" | "error";

export interface PersonalizationAutosaveState {
  generation: number;
  loadRequestId: number;
  boundService: object | null;
  readState: PersonalizationReadState;
  baseline: string;
  draft: string;
  saving: boolean;
  filePath: string | null;
}

export interface PersonalizationAutosaveOptions {
  debounceMs?: number;
  maxWaitMs?: number;
  maxBytes?: number;
  onLoadError?: (error: unknown) => void;
  onSaveError?: (error: unknown) => void;
}

export interface PersonalizationAutosaveController {
  getState(): PersonalizationAutosaveState;
  subscribe(listener: () => void): () => void;
  load(service: PersonalizationSettingServiceLike): Promise<void>;
  retry(): Promise<void>;
  setDraft(content: string): void;
  flush(): Promise<void>;
}

export function createPersonalizationAutosave(
  options: PersonalizationAutosaveOptions = {},
): PersonalizationAutosaveController {
  const debounceMs = options.debounceMs ?? PERSONALIZATION_AUTOSAVE_DEBOUNCE_MS;
  const maxWaitMs = options.maxWaitMs ?? PERSONALIZATION_AUTOSAVE_MAX_WAIT_MS;
  const maxBytes = options.maxBytes ?? USER_INSTRUCTIONS_MAX_BYTES;
  const listeners = new Set<() => void>();

  let state: PersonalizationAutosaveState = {
    generation: 0,
    loadRequestId: 0,
    boundService: null,
    readState: "loading",
    baseline: "",
    draft: "",
    saving: false,
    filePath: null,
  };

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  let trailingDraft: string | null = null;
  let inFlightContent: string | null = null;
  let inFlightSave: Promise<void> | null = null;

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const update = (patch: Partial<PersonalizationAutosaveState>) => {
    state = { ...state, ...patch };
    emit();
  };

  const cancelScheduledSave = () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (maxWaitTimer !== null) {
      clearTimeout(maxWaitTimer);
      maxWaitTimer = null;
    }
  };

  const startSave = (initialContent: string): Promise<void> => {
    const service = state.boundService as PersonalizationSettingServiceLike | null;
    const generation = state.generation;
    if (!service) return Promise.resolve();
    trailingDraft = null;
    inFlightContent = initialContent;
    // 保存开始时递增读取请求版本：在途读取的旧快照不得覆盖本轮保存的基线。
    update({ saving: true, loadRequestId: state.loadRequestId + 1 });

    let content = initialContent;
    let lastSavedBaseline = state.baseline;
    const run = async (): Promise<void> => {
      while (true) {
        try {
          await service.saveUserInstructions(content);
        } catch (error) {
          if (state.generation !== generation) return;
          // 保存失败：取消待发的防抖/尾随保存，回滚草稿到上次成功态基线，再通知外层 toast。
          cancelScheduledSave();
          trailingDraft = null;
          inFlightContent = null;
          update({ saving: false, draft: lastSavedBaseline });
          options.onSaveError?.(error);
          return;
        }
        if (state.generation !== generation) return;
        lastSavedBaseline = content;
        const next = trailingDraft;
        trailingDraft = null;
        if (
          next !== null &&
          next !== content &&
          countUserInstructionsBytes(next) <= maxBytes &&
          state.readState === "ready"
        ) {
          // 同一时间只允许一个在途保存：当前保存完成后再保存最新尾随草稿。
          content = next;
          inFlightContent = next;
          update({ baseline: lastSavedBaseline, loadRequestId: state.loadRequestId + 1 });
          continue;
        }
        inFlightContent = null;
        update({ baseline: lastSavedBaseline, saving: false });
        return;
      }
    };

    let tracked: Promise<void>;
    tracked = run().finally(() => {
      if (inFlightSave === tracked) inFlightSave = null;
    });
    inFlightSave = tracked;
    return tracked;
  };

  const flush = async (): Promise<void> => {
    cancelScheduledSave();
    if (state.readState !== "ready") return;
    if (countUserInstructionsBytes(state.draft) > maxBytes) return;
    if (state.saving) {
      if (inFlightContent !== null && state.draft !== inFlightContent) {
        trailingDraft = state.draft;
      }
      if (inFlightSave) await inFlightSave;
      return;
    }
    if (state.draft === state.baseline) return;
    await startSave(state.draft);
  };

  const scheduleSave = () => {
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void flush();
    }, debounceMs);
    // 持续输入会不断重置防抖计时，最长等待保证草稿最终仍会落盘。
    if (maxWaitTimer === null) {
      maxWaitTimer = setTimeout(() => {
        maxWaitTimer = null;
        void flush();
      }, maxWaitMs);
    }
  };

  const setDraft = (content: string) => {
    if (state.readState !== "ready") return;
    if (countUserInstructionsBytes(content) > maxBytes) {
      // 超限：不保存、不回滚（保留草稿让用户删减），并取消尚未触发的保存。
      cancelScheduledSave();
      trailingDraft = null;
      update({ draft: content });
      return;
    }
    if (state.saving) {
      // 在途保存期间的新输入记为尾随草稿，当前保存完成后再保存最新草稿。
      trailingDraft = content !== inFlightContent ? content : null;
      update({ draft: content });
      return;
    }
    if (content === state.baseline) {
      cancelScheduledSave();
      trailingDraft = null;
      update({ draft: content });
      return;
    }
    scheduleSave();
    update({ draft: content });
  };

  const load = async (service: PersonalizationSettingServiceLike): Promise<void> => {
    const serviceChanged = state.boundService !== service;
    cancelScheduledSave();
    if (serviceChanged) {
      // generation 绑定服务实例身份：换实例整体重置，旧实例的在途回调因 generation 不匹配失效。
      state = {
        generation: state.generation + 1,
        loadRequestId: state.loadRequestId + 1,
        boundService: service,
        readState: "loading",
        baseline: "",
        draft: "",
        saving: false,
        filePath: null,
      };
      trailingDraft = null;
      inFlightContent = null;
      inFlightSave = null;
    } else {
      // 同一实例重新进入/重试：保留草稿与基线，读取成功前禁用编辑。
      state = {
        ...state,
        readState: "loading",
        loadRequestId: state.loadRequestId + 1,
      };
    }
    emit();
    const generation = state.generation;
    const requestId = state.loadRequestId;
    try {
      const result = await service.getUserInstructions();
      if (state.generation !== generation || state.loadRequestId !== requestId) return;
      // 文件未被外部改过（仍等于基线）且草稿有待保存修改时续用草稿；
      // 文件已变化（外部/其他设备写入）时文件优先。
      const resumeDraft = state.draft !== state.baseline && result.content === state.baseline;
      update({
        readState: "ready",
        filePath: result.filePath,
        baseline: result.content,
        draft: resumeDraft ? state.draft : result.content,
      });
    } catch (error) {
      if (state.generation !== generation || state.loadRequestId !== requestId) return;
      // 读取失败不能当空文件建立基线：保持 error 态禁用编辑并提供重试，否则用户输入无法安全保存。
      update({ readState: "error", saving: false });
      options.onLoadError?.(error);
    }
  };

  const retry = async (): Promise<void> => {
    const service = state.boundService as PersonalizationSettingServiceLike | null;
    if (!service) return;
    await load(service);
  };

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    load,
    retry,
    setDraft,
    flush,
  };
}
