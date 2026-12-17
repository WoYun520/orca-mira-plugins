# Muse for Orca & Mirasim (Unofficial / 非官方社区插件)

> **Disclaimer / 免责声明**：本插件为独立开发者维护的**非官方**社区插件，与 `muse.ai` 或其关联方无任何官方隶属或背书关系。 / This is an **unofficial** community plugin not affiliated with or endorsed by `muse.ai`.

双引擎（**自动 / 日常 Chrome 免重登 / 后台静默无头 Chrome**）直连 `muse.ai`，完全不触碰本机 `Muse.app`：

- **双引擎随切**：默认「自动」在日常 Chrome 已登录时零开销复用；如需关闭日常 Chrome 使用，可在面板点 **「🔐 弹窗登录 Muse」** 登录一次独立无头配置（`~/.config/orca-muse-browser/chrome-profile`），之后自动切入后台静默运行。
- **多语言界面兼容**：原生支持英文与中文 `muse.ai` 网页界面自动识别输入框与发送按钮。
- **右侧边栏直聊（`Cmd+Shift+M`）+ 主区双栏大屏（`⤢` `.musechat`）**：完整同步 Main chat 与全部历史线程、3.5 秒轻量自动同步、新建对话与流式回复。
- **对话内嵌视频、图片与 `sandbox://` 文件**：自动截取封面、点击面板内直接播放（HEVC 自动转 H.264 兼容播放）、安全后缀白名单系统打开与一键保存到 `~/Downloads/Muse` / `~/Downloads/视频`。
- **一键派发给 Orca + 内置 MCP 服务器（`muse-browser`）**：暴露 `muse_status`、`muse_list_chats`、`muse_read_chat`、`muse_ask`、`muse_read_file`（写入严格限定在 `~/Downloads/Muse` 内）。
- **回復推送到 Orca 對話**：一則 Assistant 回復完成時，在本機 spawn `orca orchestration send --to bot:Muse --chat <id> --type question`，把回復送進配置的 Orca 對話（subject 帶 `sessionId`，body 為回復原文＋`messageId`＋`ts`），Orca bot / automation 可即時反應、無需輪詢。開關與目標取自 `~/.config/orca-muse-browser/config.json` 的 `orcaNotify`（如 `{"enabled": true, "chatId": "..."}`），環境變量 `MUSE_ORCA_NOTIFY_ENABLED` / `MUSE_ORCA_NOTIFY_CHAT` 可覆蓋；未啟用或無 `chatId` 即完全停用。通知非阻塞（子進程 timeout ≤ 10 秒、失敗只記一行日誌不重試），不影響回復主流程。
- **低开销优化与安全加固（`v0.8.0`，吸收自 MIT 社区衍生版 [`ccyet/orca-grok-muse-plugins`](https://github.com/ccyet/orca-grok-muse-plugins)）**：持久 CDP 连接 + 页面内等待（单次 IPC 传输从 857 KB 降到 ~20 KB）、面板无变更同步从 21.9 KB 降到 221 B、无头浏览器空闲 10 分钟自动回收（~300 MB → 0 MB）、支持在 `~/.config/orca-muse-browser/config.json` 中配置 `dataDir` / `downloadDir` / `proxyServer` 将缓存与 profile 整体移到外置盘。
