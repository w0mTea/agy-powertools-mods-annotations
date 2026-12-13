<div align="center">
  <img src="assets/logo.svg" width="68" height="68" alt="Annotations for Powertools Logo" />
  <h1>Annotations for Powertools</h1>
  <p><strong>Antigravity 2.0 私有划词高亮与读书式批注插件（Agy Powertools 社区伴生插件）</strong></p>
  <p>在超长 AI 对话中自由划词高亮、撰写私有文字批注与整条回复书签，并通过统一管理面板跨会话检索、定位与导出读书笔记。</p>
  <p><strong>简体中文</strong> | <a href="README_EN.md">English</a></p>
</div>

> **当前状态**：架构规划与设计文档阶段（开发代号 `v0.1.0-dev`，清单中已预置目标发布版本号 `0.1.0`；`sidecars/annotations/main.mjs`、安装脚本与测试尚未实现）。**请勿在实现完成前手动将本仓库复制到 `~/.gemini/config/plugins/`**，否则因 `sidecar.json` 启用 `restart_policy: always` 会在缺失入口文件时反复重启失败。详细技术契约见 [系统架构](docs/ARCHITECTURE.md)、[数据模型与协议](docs/DATA_MODEL.md) 和 [交互规范](docs/UX_SPEC.md)。

---

## 核心特性

- **读书软件式划词与标记**
  - 支持对 **AI 正文回复**（段落、列表、表格、代码块）、**用户消息** 以及 **展开后的思考原文** 进行划词高亮（排除工具执行日志、输入框、子智能体页与翻译译文副本）。
  - 内置 **5 种浅/深色主题自适应预设高亮色**（提供常规/高对比度两档强度），每条高亮可附带私有文字批注与简单标签；同时支持不划词直接给 AI 回复或用户消息添加 **整条书签/备忘**（每条逻辑消息最多 1 个活跃书签）。
  - **禁止重叠高亮**：仅在明确提交高亮/批注动作时校验重叠（不打断普通复制）；命中单条已有高亮时直接打开其编辑浮卡，跨越多条已有高亮时展示冲突列表供选择。
- **隐私安全隔离与零 DOM 侵入渲染**
  - 基于 Chromium 原生 **CSS Custom Highlight API（`CSS.highlights`）** 仅通过 `background-color`（与渐进增强下划线）渲染高亮，不篡改 React 管理的正文文本节点。
  - **强隐私隔离**：所有携带批注正文、标签或备忘的 UI（浮动条、编辑浮卡、单条消息批注摘要浮层、快捷抽屉）均挂载在 React `#root` 之外的独立 Portal（Shadow Root + `translate="no"`），消息边缘仅显示无文本的书签/数量浮标，防止被其他插件的 DOM 文本提取（如意图预测）间接采集。
  - 默认划词弹出极简浮动条（不抢焦点、不拦 `Cmd/Ctrl+C`），亦可在设置中切为「**仅快捷键触发**」（按平台区分默认值，macOS 默认 `Ctrl+Shift+H/N/A` 避免 `Option` 死键冲突；Windows/Linux 默认 `Alt+H/N/A`）。
- **双入口统一管理面板**
  - **原生右侧插件面板（Sidecar Aux Pane）**：挂载于 Antigravity 原生右侧栏，负责常驻全局管理；即使 CDP 调试端口暂未连接（只要本地 Sidecar 正常运行），仍可离线浏览、搜索、编辑与导出历史批注。
  - **对话内快捷抽屉**：聊天区顶部提供带计数徽标的「批注」开关，随手从聊天区右缘滑出查看当前会话批注，无需切走右侧文件树或概览。
  - 支持 **当前会话 / 全部会话** 切换、多窗口目标选择、全文搜索、多维筛选、8 秒删除撤销、**跨会话跳转定位**（通过 Sidecar 状态机协调切回 `/c/<id>`、尝试展开折叠思考块、精准滚动与脉冲聚焦；多窗口/失锚/虚拟列表等边界条件详见 [UX_SPEC.md](docs/UX_SPEC.md)），以及 **CommonMark 转义 Markdown 读书笔记导出** 与 **JSON 无损备份/恢复**（默认仅备份批注，可选包含设置）。
- **本地 SQLite 事务存储与明确操作边界**
  - 运行时主存储采用 **Node 22 内置 `node:sqlite`（WAL 模式 + `BEGIN IMMEDIATE` 事务）**，防多窗口/重启写入竞态，内置版本迁移与损坏库隔离保护。
  - 明确区分 **「复制」**（仅写入系统剪贴板）与 **「引用到输入框」**（仅在你主动点击时经校验写入当前窗口主对话草稿，绝不自动发送；若无法验证编辑器状态则降级为剪贴板复制）。

---

## 规划目录结构

```text
agy-powertools-mods-annotations/
├── LICENSE                         # MIT 许可证
├── README.md                       # 简体中文说明（本文件）
├── README_EN.md                    # English documentation
├── package.json                    # ESM 配置、Node >= 22.13 声明与脚本（零运行时依赖）
├── plugin.json                     # Antigravity & Powertools 伴生插件清单
├── assets/
│   └── logo.svg                    # 插件图标
├── docs/
│   ├── ARCHITECTURE.md             # 系统架构、隐私不变量、CDP 隔离、文本投影与验证清单
│   ├── DATA_MODEL.md               # node:sqlite 表结构、Schema、流式 SSE 协议与导入导出规范
│   └── UX_SPEC.md                  # 外部 Portal 交互、视觉对比度、快捷键与降级体验规范
├── sidecars/
│   └── annotations/
│       ├── sidecar.json            # Antigravity Sidecar 与原生右侧 Aux Pane 配置
│       └── main.mjs                # Sidecar 入口进程（SQLite Store + Aux HTTP + CDP 桥接）
├── lib/
│   ├── paths.mjs                   # 跨平台路径解析（plugin_data、DevToolsActivePort、preload.js）
│   ├── store.mjs                   # node:sqlite 封装、版本迁移、事务 CRUD、乐观锁与软删除撤销
│   ├── schema.mjs                  # 统一运行时 Schema 校验器（DB / API / RPC / 导入共用）
│   ├── export-import.mjs           # CommonMark 转义 Markdown 导出 & JSON 备份/事务合并导入
│   ├── i18n.mjs                    # 中英双语词典与 Sidecar 统一语言解析
│   ├── cdp-host.mjs                # CDP 连接状态机、上下文隔离、多窗口路由与跳转状态机
│   ├── aux-server.mjs              # 127.0.0.1 HTTP 服务（Host/Origin/Token 校验 + 流式 SSE）
│   ├── shared/
│   │   ├── constants.mjs           # 预设颜色、CSS/DOM 前缀、平台默认热键与默认配置
│   │   ├── projection.mjs          # 版本化 TextProjection 文本投影与反向 DOM 段映射
│   │   ├── anchor.mjs              # 多级锚点重定位（可信度/分差）与半开区间重叠检测
│   │   └── panel-ui.js             # Aux Pane 与对话内抽屉共用的安全 DOM 面板组件
│   └── renderer/
│       ├── styles.css              # 主题自适应隔离样式表（含变量 Fallback 与 ::highlight 规则）
│       ├── composer.js             # 独立 ComposerAdapter（Lexical 安全写入与剪贴板降级）
│       └── client.js               # 页面端运行时（外部 Portal、CSS.highlights、命中测试与抽屉）
├── scripts/
│   ├── install.mjs                 # 跨平台实体复制安装器（检测 Sidecar node/agy-node 运行时）
│   └── uninstall.mjs               # 跨平台卸载器（默认保留私人笔记，--purge-data 才删除数据）
├── install.sh / install.ps1        # macOS / Linux / WSL2 / Windows 一键安装脚本
├── uninstall.sh / uninstall.ps1    # macOS / Linux / WSL2 / Windows 一键卸载脚本
└── tests/                          # node:test 单元测试套件
```

---

## 运行前提、支持矩阵与安装卸载

### 环境要求
- 已安装 **Antigravity 2.0** 桌面客户端。
- 推荐已安装并启用 **[Agy Powertools](https://github.com/WhiteBr1ck/agy-powertools)**（本插件只读发现其维护的本地调试端口，绝不修改客户端快捷方式或主动触发重启）。
- Node.js `>= 22.13`（含内置 `node:sqlite`；若未全局安装，安装脚本将检测并使用 Antigravity 内置的 `agy-node`，必要时仅调整已安装副本的 Sidecar 启动命令，**无需 `npm install`**）。

### 平台支持范围
- **macOS / Windows / Linux 本地桌面**：完整支持。
- **本地桌面打开 SSH 远端会话**：完整支持，批注仅保存于本地桌面并按独立 `scopeId` 隔离。
- **Sidecar 运行于 WSL / SSH 远端主机**：不依赖 Powertools 私有桥接，按 [ARCHITECTURE.md](docs/ARCHITECTURE.md#4-平台支持矩阵本地--ssh--wsl2) 自动降级为离线管理或提示在本地桌面安装。

### 安装与卸载（实现完成后启用）

```sh
# macOS / Linux / WSL2 安装（实体复制到 ~/.gemini/config/plugins/agy-powertools-mods-annotations/）
sh ./install.sh

# 卸载插件程序（默认安全保留你的全部私人批注与数据库）
sh ./uninstall.sh

# 如需连同本地数据库、WAL 与快照备份一并彻底清除，请显式传入 --purge-data
sh ./uninstall.sh --purge-data
```

```powershell
# Windows (PowerShell) 安装
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1

# 卸载插件程序（默认保留私人批注数据）
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1

# 彻底清除插件程序与全部本地数据
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1 -PurgeData
```

---

## 透明安全与隐私披露

本插件严格遵循 [Agy Powertools 社区伴生插件开发指南](https://github.com/WhiteBr1ck/agy-powertools/blob/main/docs/COMPANION_PLUGINS.md) 的安全与服务条款红线：

1. **本地目录访问范围**
   - **读写（仅限自身私有数据目录）**：`~/.gemini/antigravity/plugin_data/agy-powertools-mods-annotations/`（存放 `annotations.db`、SQLite `-wal`/`-shm`、`backups/` 与 `corrupt/` 隔离目录；数据库按本机操作系统当前用户权限明文存放，请妥善保护本机账号安全）。
   - **安装目录（仅安装/卸载时写入）**：`~/.gemini/config/plugins/agy-powertools-mods-annotations/`（实体复制，拒绝符号链接与目录越界；绝不写入 `agy-powertools/` 或修改 Powertools 配置）。
   - **只读读取**：
     - Antigravity 用户数据目录下的 `DevToolsActivePort`（用于发现本机 CDP 端口）；
     - Antigravity 客户端自带的 `sidecar_sdk/preload.js`（`$ANTIGRAVITY_APP_DATA_DIR/lib/node_modules/sidecar_sdk/preload.js` 或 `~/.gemini/antigravity/lib/node_modules/sidecar_sdk/preload.js`，仅用于 Aux Pane 同步宿主主题 CSS 变量，缺失时自动回退内建主题）；
     - 安装时探测本机 `node` 或 `agy-node` 运行时路径。
2. **网络访问声明**
   - **零外部网络请求**：本插件自身不连接任何远程域名，不采集遥测，不静默下载或执行远程代码。
   - **本机回环通信**：仅在 `127.0.0.1` 监听 Sidecar Aux Pane HTTP 服务（强制校验回环 `Host`、同源 `Origin` 与 `x-sidecar-token`），并主动向本机 `127.0.0.1` 的 Antigravity 调试端口发起 CDP WebSocket 连接。
3. **注册组件与 DOM / 凭据安全**
   - 仅注册 1 个本地 Sidecar（`sidecars/annotations/sidecar.json`，`agent_permissions.allows_user_interactions: false`）；不注册 MCP Server，不注册 Hooks，不修改 `app.asar` 或客户端二进制文件。
   - 前端完全使用安全 DOM API（`createElement` / `textContent`），禁止使用 `innerHTML`、`outerHTML`、`insertAdjacentHTML` 或 `eval` 拼接渲染不受信任内容；私人批注严格隔离在 React 根节点外独立 Portal 中，并纳入回归测试验证不被其他 AI 扩展间接采集。
   - 不读取、截获或存储任何 Google OAuth Token、Refresh Token 或操作系统钥匙串凭据。

---

## 开发与测试

```sh
# 单元测试命令（使用 Node.js 内置 node:test，待核心代码实现后启用）
npm test
```

## 开源许可

本项目基于 [MIT License](LICENSE) 开源，由社区独立维护。
