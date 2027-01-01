---
date: 2027-01-01
agile_trace: true
---

# settings-personalization 实现规格（SPEC）

## 方案摘要

唯一事实源是文件 `~/.omz/AGENTS.md`。服务层负责校验、排队与原子写入；UI 侧由一个**模块级**自动保存控制器持有草稿与在途状态，分区卸载后仍能完成最后一次保存与失败回滚。

## 状态所有者与事件顺序

```text
用户输入 ─▶ draft（控制器，同步更新） ─▶ 未超限？ ─▶ 防抖 600ms / 最长 2s ─▶ flush
                                                     │
                                              saveUserInstructions(draft)
                                                │            │
                                             成功 │            │ 失败
                                     baseline=已保存 │      toast + draft=baseline
                                     若有尾随草稿再存 │      取消防抖与尾随
失焦 / 卸载 ─▶ flush（dirty 且未超限）
加载 ─▶ getUserInstructions ─▶ ready：baseline=文件（文件未变则保留草稿）
                          └─▶ error：不建基线，显示重试

失效边界：generation 绑定 settingService 实例；loadRequestId 让保存开始后的在途读取失效。
```

## 变更点清单

- `packages/shared/src/userInstructions.ts`（新增）及 `index.ts` 导出；`test-ids.ts` 两个 testid。
- `packages/services/src/paths.ts`：`resolveAgentUserInstructionsHomeDir`、`getAgentUserInstructionsFilePath`。
- `packages/services/src/setting/setting.ts`：接口两个方法。
- `packages/services/src/setting/settingService.ts`：实例级 FIFO 写队列；写入 `withFileLock` + `atomicWritePrivateTextFile`（0600）；读取先等写队列，ENOENT 视为空；按 UTF-8 字节数校验上限。路径每次调用解析。
- `packages/ui/src/settings/personalizationAutosave.ts`（新增）：与 React 无关的状态机。
- `packages/ui/src/settings/PersonalizationSection.tsx`（新增）。
- `packages/ui/src/settings/settingsPageConfig.ts`、`packages/ui/src/lib/settingsNavigation.ts`、`packages/ui/src/SettingsPage.tsx`：注册与渲染，传 `localHostServices.settingService`。
- `packages/ui/src/i18n/locales/{zh-CN,en-US}.ts`：`settings.personalization.*` 九个 key。
- 根 `package.json`：用例登记。

## 测试策略

### 测试用例

- `packages/services/test/personalizationUserInstructions.test.ts`（`test:personalization`）。
- `packages/ui/test/personalizationAutosave.test.ts`（`test:personalization`，13 例）。
- `node scripts/check-i18n-parity.mjs`。

## 风险与回滚方案

- 写入失败回滚会丢弃用户刚输入的内容（以 toast 提示）；超限不回滚。
- 与设置同步服务（`copyClaudeAgentsFileToZcodeAgentsFile`，无锁 `copyFile`）写同一文件存在并发交错风险，仅首次引导迁移时出现，未处理。
- 外部 E2E 若依赖 `window.__zcodeModelTrajectoryStoreE2E`，需设置 `VITE_ZCODE_E2E_STORE_BRIDGE=1` 后重新构建。
- 回滚：revert `2a092a20`、`7ecbfab0`。
