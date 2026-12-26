# Pi Desktop

**把 AI 对话、项目文件与开发工具放进同一个桌面工作台。**

基于 [Pi coding agent](https://github.com/earendil-works/pi) SDK，支持 Windows、macOS 和 Linux。界面参考 ZCode，Agent、模型、工具、扩展与会话文件由 Pi 管理。本项目独立开发，保留 Pi 原有的工具执行与审批逻辑。

[下载安装](https://github.com/shuaichao171/pi-desktop/releases/latest) · [使用指南](docs/USAGE.md) · [本地开发](#本地开发) · [文档导航](#文档导航)

## 功能概览

| 模块 | 能力 |
| --- | --- |
| **对话与上下文** | 流式回答、思考与工具时间线、会话分支、侧问；文件与历史对话引用、图片和文字 PDF 附件、草稿恢复与消息队列 |
| **模型与连接** | 多供应商与模型管理、思考强度选择、模型导入与推理测试、用量查询、系统代理与 MCP 服务 |
| **项目与会话** | 多项目管理、置顶与归档、全局搜索、会话内查找，以及 Windows `pai` 独立聊天窗口 |
| **文件与 Git** | 文件树与搜索、Markdown／图片／PDF／Office 预览、按轮变更审查、提交图、检查点、工作树、推送与草稿 PR |
| **终端与任务** | 单条命令面板、交互式 PTY 终端、后台命令与完成后自动续跑、本地定时自动化 |
| **插件与数据** | Pi 扩展、技能与提示词管理；社区包发现、会话管理、供应商云备份与错误诊断导出 |
| **桌面体验** | 中英文界面、深浅主题与自定义配色、可调侧栏、任务完成通知、Token 与耗时统计 |

## 快速开始

1. 从 [Releases](https://github.com/shuaichao171/pi-desktop/releases/latest) 下载对应平台的安装包。
2. 打开「设置 → 模型管理」，配置供应商与模型；已有 Pi CLI 用户可沿用 `~/.pi` 中的模型和凭据。
3. 添加项目文件夹，或直接新建对话，在输入框选择模型后开始使用。

| 平台 | 安装与更新 |
| --- | --- |
| Windows 10/11 | 日常使用推荐 **Setup**，支持软件内更新；Portable 每次启动需解压，新版本需手动替换 |
| macOS | DMG / ZIP；正式安装包仅在发布流程具备完整签名与公证凭据时提供 |
| Linux | AppImage / DEB（x64）；AppImage 支持软件内更新，DEB 通过系统包管理器更新 |

新对话默认在 `~/PiDesktopWorkspace` 下创建独立文件夹，可在「设置 → 常规」修改保存位置；项目内的新对话使用该项目目录。打开含 `.pi` 或 `.agents` 资源的项目时会询问信任，不信任则不加载其设置、技能与扩展。

Windows 默认开启「设置 → 常规 → 系统 → 复制文件附带路径文本」。Pi 运行时（包括隐藏到托盘），复制文件会同时附带完整路径文本，多文件每行一个路径，并保留原有文件复制和剪切数据。切换开关立即生效；关闭后停止后续增强，已附带的文本会保留到下次复制。来源已有文本时保持原文；同时支持文字与文件的目标应用仍可能优先粘贴文件。

> 本地自动化需要应用保持打开、电脑保持唤醒。插件使用 Pi 的包格式，Codex／ZCode 插件格式不直接兼容。

模型配置、网页供应商导入、自定义指令与多窗口用法见[使用指南](docs/USAGE.md)。

## 本地开发

需要 **Node.js ≥ 22.19**、**pnpm 11.11.0** 及对应平台的构建环境。首次安装会下载 Electron 运行时。

```bash
pnpm install --frozen-lockfile
pnpm dev
```

| 命令 | 用途 |
| --- | --- |
| `pnpm typecheck` | 类型检查 |
| `pnpm test` | 自动化测试 |
| `pnpm test:replay` | 在临时会话中离线回放分支引用、移动端重试、跨项目切换和大工具输出的按需读取 |
| `pnpm build` | 生产构建 |
| `pnpm dev -- --multi` | 打开额外测试窗口（[共享数据说明](docs/USAGE.md#多窗口测试)） |

### 项目结构

```text
packages/
  agent/    Pi SDK 会话运行环境、事件与附件适配
  shared/   主进程、preload 与 UI 共用的类型和通道契约
  desktop/  Electron 窗口、后台进程、工作台服务与打包
  ui/       React 界面、状态管理与双语文案
apps/mobile/ 手机远控客户端
```

React UI 通过受限的 `window.piDesktop` 桥接访问 Electron 主进程；Pi SDK 运行在独立的 utility process 中，避免阻塞窗口。渲染进程不直接访问 Node 或 `ipcRenderer`。ESM preload 兼容性要求关闭窗口 sandbox，仍启用 `contextIsolation` 并校验 IPC 与工作台路径。

Pi SDK 使用精确版本与锁文件管理，升级与自定义引擎说明见[与 Pi 上游同步](docs/PI_SYNC.md)。

## 构建与发布

Windows 双击 `build.cmd`，即可安装依赖、校验 SDK、运行类型检查与测试，并生成安装版和便携版。

| 命令 | 产物 |
| --- | --- |
| `pnpm pack:dir` | Windows 免安装目录 `release/win-unpacked/` |
| `pnpm dist:win` | Windows Setup + Portable |
| `pnpm dist:mac` | macOS DMG + ZIP（当前机器架构） |
| `pnpm dist:linux` | Linux AppImage + DEB（x64，在 Linux 上运行） |

默认输出到 `release/`。Windows 本地调试可运行 `debug.cmd`，产物位于 `release-debug/`。

维护者可用 `release.cmd --dry-run` 只读预览发布计划。正式运行 `release.cmd` 会递增补丁版本、校验、提交并发布；需要在 `main` 分支、`origin` 指向本仓库，并已通过 GitHub CLI 登录。

> **发布范围是整个当前工作区**：脚本通过 `git add -A` 纳入所有未忽略的新增、修改和删除。签名配置、失败续跑与手动发布步骤见[发布指南](docs/RELEASE.md)。

## 文档导航

| 主题 | 文档 |
| --- | --- |
| 使用与窗口 | [使用指南](docs/USAGE.md) · [`pai` 独立聊天窗口](docs/PAI.md) |
| 对话交互 | [过程与计时](docs/specs/CONVERSATION_PROCESS.md) · [会话分支](docs/specs/CONVERSATION_TREE.md) · [排队指令](docs/specs/COMPOSER_QUEUE.md) · [侧问](docs/specs/SIDE_QUESTION.md) |
| 文件与搜索 | [变更审查](docs/specs/CONVERSATION_FILE_CHANGES.md) · [会话内查找](docs/specs/FIND_IN_TRANSCRIPT.md) · [文件预览](docs/workbench-reading-and-office.md) |
| 模型与扩展 | [模型管理](docs/specs/MODEL_MANAGEMENT.md) · [MCP](docs/specs/MCP_MANAGEMENT.md) · [插件](docs/PLUGINS.md) · [自动化](docs/AUTOMATIONS.md) |
| 数据与维护 | [数据恢复与搜索](docs/specs/DATA_RECOVERY_SEARCH.md) · [Pi 上游同步](docs/PI_SYNC.md) · [发布与更新](docs/RELEASE.md) |
| 手机远控 | [移动端开发](apps/mobile/README.md) · [地址同步服务部署](deploy/directory/README.md) · [保留的 WSS 中继](deploy/relay/README.md) · [旧版 WebRTC 部署](deploy/webrtc/README.md) |

## 许可证

采用与 Pi 相同的 [MIT 许可证](LICENSE)，并保留 Pi 的版权声明。
