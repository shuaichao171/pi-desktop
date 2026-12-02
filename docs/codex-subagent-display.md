# 子代理展示：Codex 参考与 Pi Desktop 实现

## 参考依据

对用户提供的 Codex 桌面版解包产物作静态分析，未启动 Codex 验证运行时界面。

| 取样模块（`webview/assets/async/`） | 定位点 | 观察 |
| --- | --- | --- |
| `829094.45a3083a2b.js` | `LocalConversationSubagentsPanelTab`、`bw7M`、`PTLI` | 右侧面板按 Active / Done 分组；头像、名称、状态、耗时和单行任务预览组成可点击列表；详情在同一面板内切换，并提供返回列表入口。 |
| `225284.63835849b6.js` | `subagent-activity-row`、`function aU` | 主聊天以轻量活动行记录开始、更新、中断和完成，允许查看时打开代理详情。 |
| `312348.56a643050a.js` | `openLocalConversationSubagentsPanel`、`collabAgentToolCall` | 父子线程 ID 关联 spawn / wait / sendInput 等事件与线程缓存，保留名称、任务和模型信息。 |

REA 对 `312348`、`829094` 两个模块的定向分析证据：`ev_818f4081b8e7d9b33e04d2f7fafdf6107fab08e1d31fb5dec3d6ea2d6172086e`；摘要视图：`ev_77e4e9e153f3020d3421485e850ffed7225025ebfbe9361f28494f0c9b4ce062`。其余未选中模块和动态模块关系不在该分析的覆盖范围内；行内活动模块另经人工静态阅读。

## Pi Desktop 中的设计

- 输入框上方保留子代理摘要、数量和头像，点击打开右侧面板。
- 列表分为“进行中 / 已结束”，保留各组内后端提供的稳定顺序；活动状态变化后进入对应分组。工作流子步骤保留层级。
- 点击代理进入任务、Markdown 对话记录和最终输出；返回按钮回到列表。
- 聊天中的委派记录默认收起，显示名称和简短任务；存在准确匹配的 run ID 时点击主行直接打开详情，独立箭头展开执行摘要。未知 ID 保持普通摘要，不猜测目标。
- Codex ACP 原生子代理和 Pi 插件共用 `subagent-fleet`、`subagent-inspect` 数据及控制入口。优先使用节点的任务、模型元信息，再由相同 run ID 的工具记录补充。
- 宽屏并排显示聊天与 360px 侧栏；工作区宽度不超过 820px 时改为覆盖式侧栏。
- 详情按需读取并提供刷新。Codex 已打开的详情接收同一 request ID 的后续更新；Pi 插件详情仍按需刷新。状态和耗时实时更新。
- 全部任务结束后保留入口和“已结束”分组。Pi 插件清空状态时，未确认完成的任务转为暂停；已结束的记录保留。内存历史最多 64 个根任务、512 个节点，优先保留活动节点。

## Codex 原生数据

- `CodexSubagents` 分开维护实时会话关联和可查看历史，保存父子 ID、任务、状态、对话与工具记录。历史恢复和旧版 activity 元数据不授予子会话请求权限或取消能力。
- 每个父会话最多保留 64 条子代理记录，每条最多 80 条消息及 48,000 字符的对话尾部；裁剪时显式提示。记录以自定义条目随父会话保存，状态变化立即写入，流式内容按检查点保存。
- 主对话使用稳定子会话 ID 的结构化活动行，最终回复保存在侧栏中，不再重复追加完整的父对话完成通知。
- 读取已保存的 Codex 详情不启动 ACP 进程，也不创建模型回合。Pi 的冷启动历史仍由插件提供。

## 交互边界

- 每条操作分别检查当前数据源的命令和节点能力。
- 检查子步骤时发送父 run ID 和 child ID。Pi 引导和停止只用于插件支持的根任务；Codex 只提供查看和按真实能力停止指定子代理，不显示未实现的引导入口。
- 通过 request ID 匹配详情回复，保留已接收的当前回复，忽略其他请求的迟到回复。
- 15 秒无回复后结束加载并允许刷新；执行失败保留引导输入。
- 切换会话清空当前选择和详情，旧操作完成后不影响新会话。
- ACP 外部代理按现有能力声明禁用分支切换和编辑，后端也校验这一限制，避免原生线程重放污染其他分支。
- 面板支持 Escape 关闭、焦点返回、键盘操作和减少动画偏好。

## 验证

```sh
pnpm --filter @pidesktop/ui typecheck
pnpm --filter @pidesktop/desktop build
node scripts/run-tests.mjs tests/subagent-activity.test.mjs tests/subagent-fleet-order.test.mjs tests/ui-render.test.mjs tests/transcript-find-domain.test.mjs
node tests/fixtures/model-settings/run.mjs --run --scenario=../ui-improvements/subagents.mjs
node scripts/run-tests.mjs tests/codex-subagents.test.mjs tests/acp-codex-subagents.test.mjs tests/native-subagent-service.test.mjs tests/subagent-history.test.mjs
node tests/fixtures/model-settings/run.mjs --run --scenario=../ui-improvements/native-subagents.mjs
```

界面场景使用专用无头浏览器与模拟 bridge，不调用模型，不接触用户会话。覆盖列表、对话查看、迟到回复、工作流子步骤、操作目标、实时完成、会话切换、超时恢复、缺失命令、宽屏和窄屏布局。
