# 会话内查找（Find in Transcript）

借鉴 Claude Desktop 的 find_in_page（参考 `reference/claude-desktop-reverse/CONVERSATION-UI.md`：会话内查找 + 折叠内容的 `data-find-omitted` sr-only 占位）：在当前会话转录内查找并逐个定位命中，折叠/省略的内容同样可查。与顶部全局搜索（`indexedSearch`）互不相干——全局搜索跨会话找文件与历史，本功能只在**当前会话的已加载转录窗口**内检索。

## 入口与交互

- `Ctrl+F`（快捷键 `findInTranscript`，见 `packages/ui/src/shortcuts/bindings.ts`）打开**内联**查找栏（`TranscriptFind`，非模态，仓库惯例不开模态框）；再次 `Ctrl+F` 重新聚焦并全选已有查找栏（`focusRequest` 递增计数）。
- 输入即搜：实时显示「当前第 n / 共 m」（`chat.find.count`）。`Enter` 下一个、`Shift+Enter` 上一个，循环切换（`stepFindIndex` 的环形步进，空结果与陈旧索引钳制到首个命中）；工具栏按钮同效。
- `Esc` 关闭：焦点在查找输入框内时由输入框处理；焦点在查找栏与可编辑区域（输入框 composer、设置字段等）之外时由全局 keydown 兜底关闭，不干扰 composer 自身的 Esc 语义（取消召回 / 停止生成）。关闭后焦点回到 composer。
- 命中定位：跳转（虚拟化时先 `scrollToIndex`）到所属行并高亮——当前命中 `is-search-match`（实线描边 + CSS Custom Highlight `pd-find-current`），普通命中 `is-find-match`（虚线描边 + `pd-find-all`）。消息正文内命中用 `::highlight` 精确到词；轮次级命中（工具标题）高亮落在轮次摘要行。
- 查找栏可切换「对话」「工具输出」和「变更」。默认查找对话，存在已记录的变更时才显示「变更」按钮。
- 未加载的更早历史不在域内：查找栏显示「仅搜索已加载的 N 条消息」并提供「加载更早内容」按钮（分页加载后命中自动并入）。
- 会话切换 / 重置清空查找状态（`ChatView` 内以 `[cwd, sessionId, sessionPath]` 为键的 effect，语义同 store 的 `sideQuestionTarget` 清理）。

## 对话范围

域 = 当前会话**已加载转录窗口**内、按时间线顺序（`buildConversationTimeline`）枚举的：

1. **用户 / 助手 / 系统消息文本**（`findOccurrences` / `searchableMessageText`：助手消息按渲染管线做 GFM→HAST 归一化，使「可见文本」而非 Markdown 源码参与匹配）。
2. **工具活动标题**（`toolFindText`：工具种类名 + 标题行——命令 / 原始 title / 涉及文件列表，子代理另含 agent 名与任务；各部分以换行分隔，短语不会跨部分拼接出假命中）。

匹配规则：大小写不敏感（Unicode case folding，`giu`）、**纯子串**（查询按正则元字符转义，不支持正则语法）。

「对话」不计助手思考文本、插件临时通知和工具返回的正文。需要查找文件差异时切换到「变更」。

## 工具输出范围

按 `Ctrl+F` 选择「工具输出」，输入报错片段或命令结果中的文字。快捷查找只覆盖已加载的 `UiToolActivity.detail`。普通结果最多传递前 48,000 个字符，已精简的结果传递首尾预览。查找栏会提示是否有输出被截断。快捷查找不会发起额外的文件读取。点击「加载更早内容」后，较早轮次中已保留的输出也会纳入查找。

「搜索全部日志」会把关键词传给「会话记录与恢复」。Agent 只查询当前会话选中分支的工具结果，按记录分页，每页最多 40 条，每条仅显示首个命中摘要。打开记录可查找下一处，正文按约 32 Ki 字符分页。运行中的内置 Shell 可登记 Pi 临时日志，其他纯文本工具通过结果钩子保存大文本。读取历史时只使用本机日志目录和记录编号，忽略历史中写入的外部路径。缺少日志时保留原有片段并提示范围。

选中命中项时，界面会展开对应轮次和具体工具，定位到高亮文字。长输出中超出 12,000 字符预览的部分也能定位。用 `Enter` 和 `Shift+Enter` 可以逐处查看同一条输出里的多个命中。退出查找后恢复原先的折叠选择。

`createToolOutputIndex` 按工具记录缓存命中数。流式更新不重复匹配未变的输出，只为当前命中计算精确字符位置。通过工具调用 ID 和出现次序记住位置，避免加载更早的历史后跳到其他工具。

## 折叠内容与占位机制（data-find-omitted）

折叠 / 省略现状（实现时核实）：

- **轮次过程折叠**（`ConversationTurn`）：整轮结束后工具活动 + 过程消息（含思考）折叠进 `ActivityDisclosure`；从未展开过的轮次内容**完全不在 DOM**，展开过的内容仍在 DOM 但 `inert` + `aria-hidden`。
- **长用户消息折叠**（`UserMessageText`）：`maxHeight` 裁剪，文本仍在 DOM；命中时 `forceExpanded` 自动展开。
- **系统通知**（`SystemMessageItem`）：`<details>`，正文在 DOM；命中自动 `open`。
- **思考折叠**（`ThinkingActivity`）、**工具输出折叠**（`ToolActivityItem`）：`ActivityDisclosure` 保持挂载但折叠。

占位机制（对应 Claude 的 `data-find-omitted` sr-only 占位）：

- 折叠轮次（`hasProcess && !expanded`）渲染 sr-only 占位（`omittedFindText`：工具标题行 + 过程消息文本，按序拼接，总量封顶 `OMITTED_FIND_TEXT_LIMIT`=4000 字符加省略号；封顶只影响占位文本的屏读体量，**不影响命中**——匹配枚举是数据驱动的，不依赖 DOM）。
- 占位带 `user-select:none`：视觉隐藏的文本默认会进入选区序列化（实测 Electron 中跨折叠轮次选中复制会带出占位文本），加它后复制对话不含占位，屏幕阅读器仍可读。
- 占位对屏幕阅读器友好：折叠期间过程内容不在可访问树（未挂载或 `aria-hidden`），占位是其唯一可读表示，前置本地化标签 `chat.find.omittedLabel`（「已折叠的工具与过程消息：」）；轮次展开后占位随之消失，避免重复朗读。
- 命中折叠内容（工具标题 / 折叠的过程消息）时：定位到所属轮次（`data-turn-id` 行 + `entryContainsRow` 虚拟化解析），`searchExpands` 检测到命中后自动展开该轮，用户即可看到原文。
- 匹配枚举（`transcriptFindMatches`）与 UI 状态（当前命中、命中集合）完全由数据模型驱动：消息命中按消息 id 定位（`findMatchSet`），工具标题命中按轮次 id 定位（`findTurnIds`）。

## 实现位置

| 关注点 | 位置 |
| --- | --- |
| 纯逻辑：域枚举 / 工具标题 / 环形步进 / 占位文本 | `packages/ui/src/transcriptFind.ts` |
| 消息文本归一化与匹配 | `packages/ui/src/conversationState.ts`（`findOccurrences` / `searchableMessageText`） |
| 查找栏 UI（计数、步进、加载更早、切换范围） | `packages/ui/src/components/TranscriptFind.tsx` |
| 工具输出展开与高亮 | `packages/ui/src/components/ToolActivity.tsx` |
| 接线（Ctrl+F / Esc、跳转、高亮、会话切换重置、轨道标记） | `packages/ui/src/components/ChatView.tsx` |
| 轮次折叠 / 占位渲染 / 自动展开 | `packages/ui/src/components/ConversationTurn.tsx` |
| DOM 高亮（CSS Custom Highlight API） | `packages/ui/src/transcriptSearch.ts` |
| 行级样式（`is-search-match` / `is-find-match` / `.pd-find-omitted`） | `packages/ui/src/components/conversationTurn.css`、`transcript.css`、`conversationEnhancements.css` |
| 快捷键 | `packages/ui/src/shortcuts/bindings.ts`（`findInTranscript`，Ctrl+F） |
| 测试 | `tests/transcript-find-domain.test.mjs`（纯逻辑 + 接线约定）、`tests/transcript-find.test.mjs`（查找栏 SSR）、`tests/conversation-state.test.mjs`（消息文本匹配） |

## 限制与已知问题

- 工具未留下完整记录、日志已清理或从其他机器导入时，超出已保存范围的内容无法找回。
- 工具标题命中在轮次级高亮（摘要行描边），不做工具行内逐词 `::highlight`（标题位于 `<button>` 内，与消息正文的涂色管线不同）。
- 子代理任务（`subagent.task`）命中存在「双重折叠」：轮次会自动展开，但任务文本位于子代理活动项自身的内层折叠里，需用户再展开一次才能看到原文（与 Claude 桌面版行为一致的内层披露语义，非缺陷；后续可把查询下传至 `SubagentActivityItem` 命中默认展开）。
- 虚拟化窗口外的命中依赖 `scrollToIndex` 挂载后定位（与消息跳转同路径）；`webContents.findInPage`（Electron 原生）未使用，避免与自绘高亮冲突。
- 变更范围（diff 检索）不在本文档范围。
