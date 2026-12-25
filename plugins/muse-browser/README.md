# Muse for Orca & Mirasim (Unofficial / 非官方社区插件)

> **Disclaimer / 免责声明**：本插件为独立开发者维护的**非官方**社区插件，与 `muse.ai` 或其关联方无任何官方隶属或背书关系。 / This is an **unofficial** community plugin not affiliated with or endorsed by `muse.ai`.

双引擎（**自动 / 日常 Chrome 免重登 / 后台静默无头 Chrome**）直连 `muse.ai`，完全不触碰本机 `Muse.app`：

- **双引擎随切**：默认「自动」在日常 Chrome 已登录时零开销复用；如需关闭日常 Chrome 使用，可在面板点 **「🔐 弹窗登录 Muse」** 登录一次独立无头配置（`~/.config/orca-muse-browser/chrome-profile`），之后自动切入后台静默运行。
- **多语言界面兼容**：原生支持英文与中文 `muse.ai` 网页界面自动识别输入框与发送按钮。
- **右侧边栏直聊（`Cmd+Shift+M`）+ 主区双栏大屏（`⤢` `.musechat`）**：完整同步 Main chat 与全部历史线程、3.5 秒轻量自动同步、新建对话与流式回复。
- **对话内嵌视频、图片与 `sandbox://` 文件**：自动截取封面、点击面板内直接播放（HEVC 自动转 H.264 兼容播放）、安全后缀白名单系统打开与一键保存到 `~/Downloads/Muse` / `~/Downloads/视频`。
- **一键派发给 Orca + 内置 MCP 服务器（`muse-browser`）**：暴露 `muse_status`、`muse_list_chats`、`muse_read_chat`、`muse_ask`、`muse_read_file`（写入严格限定在 `~/Downloads/Muse` 内）。
- **低开销优化与安全加固（`v0.8.0`，吸收自 MIT 社区衍生版 [`ccyet/orca-grok-muse-plugins`](https://github.com/ccyet/orca-grok-muse-plugins)）**：持久 CDP 连接 + 页面内等待（单次 IPC 传输从 857 KB 降到 ~20 KB）、面板无变更同步从 21.9 KB 降到 221 B、无头浏览器空闲 10 分钟自动回收（~300 MB → 0 MB）、支持在 `~/.config/orca-muse-browser/config.json` 中配置 `dataDir` / `downloadDir` / `proxyServer` 将缓存与 profile 整体移到外置盘。
- **交互卡片与文件附件、对话秒开与全路径派发（`v0.8.2`–`v0.8.8`，致谢 [@Exile008](https://github.com/Exile008) & [@hellmusic2021](https://github.com/hellmusic2021)）**：
  - **交互卡片与文件附件**：自动解析 Muse 选项卡片（支持面板一键点选回复）与文件展示卡片（附件预览/保存、`sandbox://` 图片/视频内嵌展示），MCP `muse_read_chat` / `muse_ask` 同步返回 `attachments` 与 `choices`，纯附件回复不再误报超时。
  - **对话秒开与缓存治理**：历史记录直走 `muse.ai` 只读 `chat.history` 接口、不再跳转后台页面；后台温和预取最近 20 个对话（并发 2）、本地缓存上限 40 个会话（`<dataDir>/history-cache.json`），登出或切换引擎时立即清盘；同时修复新建对话按钮定位与多对话切换串台。
  - **派发到已有对话 / 新对话 / 远程配对 Orca 与远程终端**：「派发给 Orca」菜单支持直发已有活跃 Agent 对话（`orca agent send`）、新开对话（默认 `antigravity`，记住手动切换的 Agent），并自动发现已配对远程 Orca 服务器的工作区与终端（`orca agent launch/send --environment`、`orca terminal send --environment`）；超长本地派发自动走 `0o600` 原子写防符号链接落盘到 `<Downloads>/Muse/dispatch/`。
  - **跨平台单测兼容**：全套单测在 macOS 与 Windows 均绿灯通过。
- **日常 Chrome 原生免扩展直连与 OpenCLI v2 兼容（`v0.8.10`）**：
  - **macOS 原生 Apple Events (JXA) 直连**：日常 Chrome 模式在 macOS 上默认通过 Chrome 官方「允许来自 Apple 事件的 JavaScript」直接复用已登录 `muse.ai` 标签页（支持同步与异步 Promise、后台开页不抢焦点、关页自动重找），不再受 OpenCLI Chrome 扩展与 CLI 协议版本错配影响。
  - **OpenCLI 自动回退与 v2 session 兼容**：当 macOS 未开启 Apple Events JS（或处于 Windows / Linux）时自动回退至 OpenCLI，并在扩展要求命名会话（`Browser session is required`）时自动切换 `opencli browser <session> ...` 语法；若检测到 CLI v1 与扩展 v2 版本不匹配，直接给出明确升级指引。

### 0.8.10 / Issue #10

- 定向发送优先使用页面内会话切换，发送前核验目标路径；发送后必须观察到基线以外、正文匹配的新用户消息及其后的新助手回复。
- DOM 兜底同样按新用户消息的位置和全部已有消息 ID 筛选，超时或页面切换明确失败；流式未结束不返回成功。
- 新建旁聊统一使用语义选择器及中英文标签，排除仅用于折叠分组的「旁聊」按钮，并拒绝向已有会话或 Main chat 误发。
