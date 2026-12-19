# 移除移动端远程控制（Bot Channel）与文件预览自动刷新

## 1. 移动端远程控制移除

### 产品规则

- 开源版不提供服务端中转与移动端远程控制，侧栏不再出现「移动端远程控制」入口及其弹层。
- 移除 Bot Channel 整套能力：微信 / 飞书 / Lark / Telegram 机器人配置、绑定与消息推送、Bot 远端 workspace 桥接、`/api/bots/*` 回调路由。
- 自动化仍保留本地任务调度；不再支持 `botDeliveryTarget` 字段与数据库读写（数据库列作为冻结历史迁移保留，不新增迁移）。

### 状态与接口边界

- 删除 `packages/services/src/bots/**`、`packages/shared/src/bots.ts`、`IServiceAccessor.botsService`、`ServiceChannels.Bots` 与 Bot 平台事件/协议字段。
- 删除 UI 专属文件：`BotsDialog*`、`WebRemoteControlDialog`、`WorkspaceWebRemoteControlTrigger`、`botsUi`、Bot 广播副作用、`channel-icons` 及对应 i18n 键。
- 保留远程 SSH workspace、`web-remote-replayable` 普通 Web 入口、通用 relay/attachment 与自动化核心能力。
- 删除不再使用的 `@larksuiteoapi/node-sdk`、`qrcode`、`@types/qrcode` 依赖。

### 验收

- 根类型检查与代理侧 bootstrap 类型检查通过；根回归测试通过；i18n 键中英文对称。
- 启动桌面应用后侧栏与页面中不存在「移动端远程控制」「机器人管理」等入口。

## 2. 文件预览自动刷新

### 产品规则

- 右侧面板的文本/源码、图片、PDF、Office 预览会监听文件所在目录；文件被外部修改（如 agent 写文件或编辑器保存）后自动重读并更新内容。
- 同一预览来源重新读取时保留已显示内容与滚动位置，避免闪空；切换到另一个文件时按原有逻辑重置。
- 只有事件指向当前预览文件（或事件缺少具体路径）时才刷新；同目录其他文件变更不触发。
- 复用 Host 现有 `IFileWatcherService`（`watch` + `onDynamicChange`），监听文件父目录而非新增协议；PPTX 预览沿用同一套通用监听 hook。

### 验收

- `useWatchedFileReload` 判定单测：同文件刷新、同目录其他文件不刷新、无具体路径保守刷新。
- 预览组件不再只在打开时读取一次；加载 effect 依赖 `reloadGeneration` 并在变更后重新调用文件读取服务。
