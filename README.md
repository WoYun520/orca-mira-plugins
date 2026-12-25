# Orca & Mirasim Plugin Suite (`orca-mira-plugins`)

![orca-mira-plugins 6 款 AI 工作台插件合集封面](./images/cover.png)

> **一套仓库，双平台通用**：面向 [Orca](https://orca.stably.ai)（自带官方 `orca-catalog.json` v2 目录）与 [Mirasim](https://mirasim.ai)（原生空间应用 + 全局 MCP Server 一键安装）的 **6 款实用 AI 工作台插件合集**。
>
> **One monorepo, dual-platform**: **6** practical AI workbench plugins for **Orca** (ships with an official `orca-catalog.json` v2 plugin catalog) and **Mirasim** (native Space Apps + shared global MCP Servers).

> **Disclaimer / 免责声明**：本仓库内所有插件均为独立开发者维护的**非官方**社区插件，与 Google、Grok、xAI、Cursor、muse.ai、Tencent Weixin、Orca 或 Mirasim 官方及上游原作者无隶属或背书关系。 / All plugins in this repository are **unofficial** community plugins not affiliated with or endorsed by Google, Grok, xAI, Cursor, muse.ai, Tencent Weixin, Orca, Mirasim, or upstream authors.

---

## 插件一览 / Plugins Included

| 插件 / Plugin | Orca ID | 核心功能 / Highlights | Orca 支持 | Mirasim 支持 |
|---|---|---|---|---|
| **Grok Bot (Unofficial)** (`v0.7.0`) | `woyun520.grok-bot-direct` | SDK 直连（`secrets:own` 钥匙串加密存储 + HMAC 双向本地桥）+ GBA 双引擎、HTTP 长连接池、0 子进程调用、`afterSeq` 增量省 Token、SSE 实时推送、剪贴板贴图、6 工具 MCP | 侧栏 + `.grokchat` 大屏 + MCP | 原生空间应用 + 全局 MCP |
| **产物预览台** (`v0.3.0`) | `woyun520.artifact-stage` | 自动扫描项目与 AI 对话产物、打包懒加载防限流、大图 `sips` 高清快览、视频 `Blob URL` + H.264 转码、HTML Shadow DOM 安全渲染、一键发回对话改 | 侧栏 + `.artstage` 大屏 | 空间应用全能预览台（0 Token 视频/图片/HTML/MD + 系统打开） |
| **Muse 双引擎版 (Unofficial)** (`v0.8.10`) | `woyun520.muse-browser` | 自动 / 日常 Chrome（macOS 原生 Apple Events 免扩展直连 + OpenCLI v2 兼容）/ 后台静默无头 Chrome 双引擎、交互卡片与文件附件、对话秒开（`chat.history` 只读 + 本地缓存防串台）、定向派发校验本次新消息、兼容中英文新旁聊、派发到已有/新对话与远程配对 Orca / 远程终端、持久 CDP 长连接与空闲自动回收、5 工具 MCP | 侧栏 + `.musechat` 大屏 + MCP | 空间应用联动台 + 全局 MCP（5 工具） |
| **空间清理台** (`v0.2.0`) | `woyun520.disk-cleaner` | 🟢 放心清（纯缓存）/ 🟡 建议确认（本地大模型、旧安装包、沉睡 `node_modules`）/ 🔴 大文件 Top 40 三档分级；默认移入废纸篓防误删 + 硬路径保护 + 4 工具 MCP | 侧栏 + `.diskclean` 大屏 + 状态栏 + MCP | 空间应用体检台 + 全局 MCP（4 安全工具） |
| **微信 Bot (Unofficial)** (`v0.1.3`) | `woyun520.weixin-bot` | 基于腾讯 MIT 开源 iLink Bot 协议，侧栏扫码登录（`secrets:own` 加密存储）、手机微信 ↔ Orca 双向收发文字/截图/文件、一键派发或自动转交 Orca Bot + 4 工具推送 MCP | 侧栏 + `.wxchat` 大屏 + 状态栏 + MCP | 空间应用收发台 + 全局 MCP（4 推送工具） |
| **Craft Flow (Google Flow 创作台 · 非官方)** (`v0.3.8`) | `woyun520.craft-flow` | 移植自 MIT 开源项目 [`ZSeven-W/craft-flow`](https://github.com/ZSeven-W/craft-flow)（零 npm 依赖）：双引擎登录式 Google Flow（`/image` & `/video` 斜杠直出 + 两步查价确认 + 7 天找回）、本机 Apple Vision 零积分 / Gemini API 4 层真 RGBA 自动拆层与 3D 爆炸视图、Scene Builder 时间轴 `ffmpeg` 混剪、活字 SVG 海报编辑器、Workflow Plaza（12 模块 + 8 套 Pack + SHA-256 审计门）与 17 工具 MCP | 侧栏 + `.gflow` 大屏 + 状态栏 + MCP | Orca 专属（含 17 工具标准 stdio MCP） |

---

## 快速安装：Orca 版

本仓库根目录自带标准 **`orca-catalog.json`（v2）**，添加一次目录后即可按需安装任意插件，并支持 `orca plugin update` 一键更新：

```bash
# 1. 添加合集插件源（按提示用 --approve 确认一次）
orca plugin catalog add WoYun520/orca-mira-plugins

# 2. 按需安装想要的插件
orca plugin install woyun520.grok-bot-direct
orca plugin install woyun520.artifact-stage
orca plugin install woyun520.muse-browser
orca plugin install woyun520.disk-cleaner
orca plugin install woyun520.weixin-bot
orca plugin install woyun520.craft-flow
```

默认快捷键：
- **Grok Bot**：`Cmd+Shift+G`
- **Muse**：`Cmd+Shift+M`
- **产物预览台**：`Cmd+Option+A`
- **空间清理台**：`Cmd+Option+D`
- **微信 Bot (非官方)**：`Cmd+Option+W`
- **Craft Flow (Google Flow 创作台 · 非官方)**：`Cmd+Option+F`

---

## 快速安装：Mirasim（Mira）版

需要已启动 **Mirasim 桌面端** 与 **Node.js `>= 20`**。

### 一句话安装全部 4 款（空间应用 + 全局 MCP）

```bash
curl -fsSL https://raw.githubusercontent.com/WoYun520/orca-mira-plugins/main/mirasim/install.sh | bash
```

### 按需只装指定插件

```bash
# 只装 产物预览台 + 空间清理台
curl -fsSL https://raw.githubusercontent.com/WoYun520/orca-mira-plugins/main/mirasim/install.sh | bash -s -- --only artifact-stage,disk-cleaner

# 只装 Grok Bot 并立即复用本机凭证登录
curl -fsSL https://raw.githubusercontent.com/WoYun520/orca-mira-plugins/main/mirasim/install.sh | bash -s -- --only grok-bot --login --import-existing
```

> **说明**：Mirasim 空间应用运行在隔离沙箱中：
> - **Grok Bot** 在 Mirasim 侧栏里通过云端 API 直连运行完整交互 UI；
> - **产物预览台 / Muse / 空间清理台** 由 `install.sh` 自动托管轻量零 Token 本地桥接守护进程（`mirasim/local-bridge.mjs`），在右侧面板点按钮直连本机引擎（含视频分片播、封面缩略图、对话产物自动收录、磁盘扫描），**0 Token、免消耗平台大模型额度、秒级同步回传**；同时注册全局 MCP Server 方便在任意对话里调用。

---

## 目录结构 / Repository Layout

```text
orca-mira-plugins/
├── orca-catalog.json             # Orca Catalog v2 清单（支持子目录独立安装与更新）
├── mirasim/
│   ├── install.sh                # Mirasim 统一一键安装脚本（支持 --only）
│   ├── local-bridge.mjs          # 产物预览台 / Muse / 空间清理台零 Token 本地直连桥接
│   └── artifact-scanner.mjs      # 对话与本机视频/图片/HTML/MD 产物扫描器
└── plugins/
    ├── grok-bot/                 # Grok Bot（Orca + Mirasim + MCP）
    ├── artifact-stage/           # 产物预览台（Orca + Mirasim）
    ├── muse-browser/             # Muse 双引擎联动版（Orca + Mirasim + MCP）
    ├── disk-cleaner/             # 空间清理台（Orca + Mirasim + MCP）
    ├── weixin-bot/               # 微信 Bot 非官方社区版（Orca + Mirasim + MCP）
    └── craft-flow/               # Craft Flow Google Flow 创作台非官方移植版（Orca + 17 工具 MCP）
```

---

## 本地校验与测试 / Local Verification

```bash
# 校验全部 6 款 Orca 插件清单与单测
for p in grok-bot artifact-stage muse-browser disk-cleaner weixin-bot craft-flow; do
  (cd "plugins/$p" && orca plugin test && orca plugin validate .)
done

# 校验根目录 Orca Catalog 清单
orca plugin validate orca-catalog.json
```

## 致谢与开源许可 / License & Acknowledgements

MIT — see [LICENSE](./LICENSE).

- **`craft-flow` (`v0.3.8`) 移植自开源项目 [`ZSeven-W/craft-flow`](https://github.com/ZSeven-W/craft-flow)（MIT 协议）**，衷心致谢原作者 **Fini Yang（[@FiniYang](https://github.com/ZSeven-W)）**；完整上游 MIT 版权声明保留于 [`plugins/craft-flow/LICENSE`](./plugins/craft-flow/LICENSE)，原版与 Orca 移植版增强清单见 [`plugins/craft-flow/README.md`](./plugins/craft-flow/README.md)。
- `muse-browser` (`v0.8.8`) 的交互卡片、对话秒开、防串台与已有对话/远程 Orca 派发由社区贡献者 [@Exile008](https://github.com/Exile008)（PR #9）贡献，Windows 单测兼容性修复由 [@hellmusic2021](https://github.com/hellmusic2021)（PR #8）贡献。
- `grok-bot` (`v0.7.0`) 与 `muse-browser` (`v0.8.0`) 的低开销性能优化与安全加固代码吸收自社区 MIT 衍生版 [`ccyet/orca-grok-muse-plugins`](https://github.com/ccyet/orca-grok-muse-plugins)（致谢 [@ccyet](https://github.com/ccyet)）。
- `grok-bot` 内嵌 SDK 来自 [`RongleCat/grok-bot-sdk`](https://github.com/RongleCat/grok-bot-sdk)（MIT）。
