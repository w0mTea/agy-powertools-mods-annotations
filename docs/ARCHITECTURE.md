# 系统架构设计（Architecture）

本文档描述 `agy-powertools-mods-annotations` 的系统架构、安全与隐私隔离不变量、进程拓扑、CDP 多客户端安全接入机制、零 DOM 侵入高亮渲染方案、版本化文本投影与锚点算法、多窗口状态同步及编码前验证标准。

---

## 1. 核心架构不变量与设计约束

1. **隐私隔离最高不变量（P0 铁律）**：
   - **任何包含用户批注正文、标签、私人备忘或摘要的 DOM 节点，绝不得成为原生消息（`agent-response` / `user-input-step`）、思考块、工具区或输入框的后代。**
   - 原因：`agy-powertools` 的意图预测等功能（`lib/native-beta-ai.js`）在 SSH 或回退路径下会遍历原生消息 DOM 子树采集文本并发送给外部 AI 模型。将私人内容严格隔离在 React 根节点之外的独立 Portal（带 Shadow Root 与 `translate="no"`），才能同时满足零外泄隐私承诺与 React 渲染安全。
2. **与 `agy-powertools` 和平共存**：独立实体复制安装于 `~/.gemini/config/plugins/agy-powertools-mods-annotations/`（非符号链接），绝不修改 `agy-powertools/`、其配置或客户端 `app.asar`，绝不读写 `__agyPowertools` / `__agyNativeAdapter` / `__agyScopeHooks` 等 Powertools 内部全局状态，也绝不主动重启宿主客户端。
3. **严格本地私有存储**：运行时数据仅保存在 `~/.gemini/antigravity/plugin_data/agy-powertools-mods-annotations/annotations.db`（Node 22 内置 `node:sqlite`，WAL 模式），零外部网络请求，绝不写入 Antigravity 会话数据库或自动向模型透传任何内容。
4. **零外部运行时依赖**：仅依赖 Node.js `>= 22.13` 内置模块（含 `node:sqlite`，兼容 Antigravity 内置 `agy-node`），用户无需执行 `npm install`。
5. **合规安全红线**：严格遵守 `agy-powertools/docs/COMPANION_PLUGINS.md`，全链路使用安全 DOM API（`createElement` / `textContent`），绝不使用 `innerHTML` / `outerHTML` / `insertAdjacentHTML` / `eval` 拼接渲染不受信任内容；绝不触碰任何 OAuth / Refresh Token 或系统钥匙串凭据。

---

## 2. 系统拓扑与数据流

插件由单个轻量 Node.js Sidecar 进程驱动，同时承载**SQLite 事务存储（单一事实源）**、**原生右侧 Aux Pane HTTP 服务**以及**多客户端安全 CDP 桥接**：

```mermaid
flowchart LR
  subgraph Storage["本地私有存储 (~/.gemini/antigravity/plugin_data/agy-powertools-mods-annotations/)"]
    DB["annotations.db\n(node:sqlite WAL + 事务)"]
    Snap["backups/*.db\n(迁移/导入前只读验证快照)"]
  end

  subgraph Sidecar["Node.js Sidecar (sidecars/annotations/main.mjs)"]
    Store["lib/store.mjs\nSQLite 事务 + 修订号 + 冲突校验"]
    ExpImp["lib/export-import.mjs\nMarkdown 转义导出 / JSON 备份恢复"]
    AuxSrv["lib/aux-server.mjs\n127.0.0.1 HTTP + 认证流式 SSE\n(x-sidecar-token + Host/Origin 校验)"]
    CdpHost["lib/cdp-host.mjs\n只读发现 DevToolsActivePort\n多窗口上下文与跳转状态机"]
  end

  subgraph Client["Antigravity Electron 渲染进程（支持多窗口）"]
    AuxPane["原生右侧插件面板\n(SIDECAR_UI_ENTRYPOINT_AUX_PANE)\n复用 shared/panel-ui.js"]
    Portal["React 根节点外独立 Portal\n([data-ptmod-annotations-root] + Shadow Root)\n浮动条 / 浮卡 / 无文本角标 / 快捷抽屉 / 脉冲层"]
    ChatDOM["Antigravity 对话 DOM\n(严格只读扫描 + CSS.highlights)"]
  end

  Store <--> DB
  Store --> Snap
  Store <--> ExpImp
  AuxSrv <--> Store
  CdpHost <--> Store
  AuxSrv <-->|"带 revision 的事件流 / 窗口路由指令"| CdpHost
  AuxPane <-->|"认证 fetch + 流式 /events"| AuxSrv
  CdpHost <-->|"可信上下文校验后的 __ptmodAnnotationsHost"| Portal
  Portal -.->|"CSS.highlights / Range 测算（零文本篡改）"| ChatDOM
```

### 关键架构决策

- **SQLite 单一事实源 + 单调修订号**：所有批注与设置的读写经由 `store.mjs` 在 SQLite `BEGIN IMMEDIATE` 事务内执行，通过 WAL 与 `busy_timeout` 天然防止多进程/重启竞态丢失更新，并维护全局单调 `revision` 与条目级 `itemVersion`。
- **共享面板 UI（`lib/shared/panel-ui.js`）**：原生右侧 Aux Pane 与对话内快捷抽屉复用同一套纯安全 DOM 面板组件，仅注入不同的传输适配器（Aux 走认证 `fetch`；抽屉走受限 CDP RPC）。
- **窗口级路由（Per-Window Context）**：Sidecar 维护多窗口表 `windows: Map<windowId, WindowContext>`，绝不使用单一全局 `activeConversationId`，避免多开窗口时将私人批注写入错误会话。

---

## 3. 目录结构与模块职责

| 路径 | 职责说明 |
| :--- | :--- |
| `plugin.json` | Antigravity 与 Powertools 伴生插件清单（符合 `^agy-powertools-mods-[a-z0-9][a-z0-9-]{0,47}$`） |
| `sidecars/annotations/sidecar.json` | Antigravity Sidecar 启动配置与 `SIDECAR_UI_ENTRYPOINT_AUX_PANE` 声明 |
| `sidecars/annotations/main.mjs` | Sidecar 进程入口：初始化 SQLite Store、Aux HTTP 服务与 CDP 生命周期管理，处理优雅退出 |
| `lib/paths.mjs` | 跨平台路径解析（`plugin_data` 目录、`DevToolsActivePort`、`sidecar_sdk/preload.js`） |
| `lib/store.mjs` | `node:sqlite` 封装：建表、版本迁移、完整性校验、CRUD、乐观并发、软删除撤销与重叠事务校验 |
| `lib/schema.mjs` | 统一运行时校验器（DB 迁移、HTTP API、CDP RPC 与 JSON 导入共享同一校验规则） |
| `lib/export-import.mjs` | CommonMark 转义 Markdown 导出、JSON 无损备份导出与 `merge` / `replace` 事务导入 |
| `lib/i18n.mjs` | `zh-CN` / `en` 双语词典与 Sidecar 统一语言解析（`resolvedLanguage`） |
| `lib/cdp-host.mjs` | CDP 发现与连接状态机、主 frame / 上下文隔离验证、多窗口上下文表、跳转任务状态机与受限 RPC 分发 |
| `lib/aux-server.mjs` | `127.0.0.1` HTTP 服务：`Host`/`Origin`/`x-sidecar-token` 校验、空壳首页、`/preload.js`、API 与流式 SSE |
| `lib/shared/constants.mjs` | 5 种预设色、`.ptmod-annotations-*` / `data-ptmod-annotations-*` 前缀、平台默认快捷键与默认配置 |
| `lib/shared/projection.mjs` | 版本化 `TextProjection`（v1）纯函数：DOM/树到 UTF-16 文本投影、反向 `TextSegment` 映射与搜索归一化 |
| `lib/shared/anchor.mjs` | 多级锚点重定位（含可信度阈值与最小分差）、半开区间 `[start, end)` 重叠检测与冲突列表生成 |
| `lib/shared/panel-ui.js` | 双入口共用的安全 DOM 管理面板组件（含窗口选择器、冲突提示、撤销 Toast、导入导出） |
| `lib/renderer/styles.css` | 主题自适应隔离样式表（含全部宿主 CSS 变量 fallback 与 `::highlight(...)` 规则） |
| `lib/renderer/composer.js` | 独立 `ComposerAdapter`：安全检测主对话 Lexical 编辑器，验证写入或明确降级为剪贴板复制 |
| `lib/renderer/client.js` | 页面端运行时：4 级 DOM 生命周期、`CSS.highlights`、跨节点命中测试、Portal UI、划词条、浮卡与抽屉 |
| `scripts/install.mjs` / `uninstall.mjs` | 跨平台实体复制安装器（检测 Sidecar `node`/`agy-node` 可执行路径）与默认保留数据的卸载器（`--purge-data` 显式清理） |
| `tests/*.test.mjs` | 基于 Node.js 内置 `node:test` 的单元测试 |

---

## 4. 平台支持矩阵（本地 / SSH / WSL2）

本插件不依赖 `agy-powertools` 的私有桥接进程，明确区分运行边界并按 `scopeId` 隔离不同环境的会话数据：

| 运行场景 | 支持级别 | 数据存储与定位行为 |
| :--- | :--- | :--- |
| macOS / Windows / Linux 本地桌面 | **完整支持** | 存储于本机 `plugin_data`，`scopeId = "local"`，完整启用划词、书签、抽屉与 Aux Pane |
| 本地桌面连接 SSH 远端窗口 | **支持（本地隔离存储）** | 批注仍保存在**本地桌面** `plugin_data`，按远端主机标识分配独立 `scopeId`（如 `ssh:<hostHash>`），绝不把私人笔记写到远端服务器 |
| 本地 Windows 桌面打开 WSL 会话 | **支持（本地渲染）** | 本地桌面 renderer 正常操作，明确记录对应 `scopeId` |
| Sidecar 进程运行于 WSL 内部 | **受限降级** | 若无法直连 Windows 宿主回环调试端口，不强行依赖 Powertools 私有桥接；Aux Pane 进入离线管理模式并给出提示 |
| Sidecar 进程运行于 SSH 远端主机 | **默认禁用本地 CDP** | 检测到远端 SSH 宿主环境时禁用 CDP 挂载，并在 Aux Pane 明确提示当前数据目录位于远端且建议在本地桌面安装 |

---

## 5. CDP 生命周期与可信上下文隔离

### 5.1 连接状态机与端口发现

`DevToolsActivePort` 由宿主调试服务初始化写入（通常由 `agy-powertools` 负责带参数启动）。本插件只读发现并维护独立 WebSocket 与请求序号：

```text
DISCOVERING → PROBING → ATTACHING → READY
     ↑            ↓          ↓        ↓
     └─────── RETRY / DISCONNECTED ───┘
```

- **端口探活校验**：读取端口文件后仅连接已校验的 `127.0.0.1` / `[::1]` 回环地址，禁用 HTTP 重定向，校验 `/json/list` 返回的 target 属于 Antigravity 回环 Hub 页面；处理端口文件未生成、旧端口被占用、宿主重启换端口与 renderer 重建。
- **单 target 串行挂载**：每个 `targetId` 同一时刻只允许一个 `ATTACHING` 流程；保存 `Page.addScriptToEvaluateOnNewDocument` 返回的 `identifier`，卸载或版本升级时主动调用 `Page.removeScriptToEvaluateOnNewDocument` 与 `Runtime.removeBinding`，释放全部页面监听与自身高亮组。
- **离线优雅降级**：CDP 不可用时，不尝试重启 Antigravity；原生右侧 Aux Pane 保持可用，清晰区分「CDP 未连接（可离线浏览/搜索/编辑/导出历史批注）」与「Sidecar 服务不可用」。

### 5.2 CDP 允许方法白名单与上下文隔离（P0-02）

- **允许的 CDP 方法**：`Page.enable`、`Page.getFrameTree`、`Page.addScriptToEvaluateOnNewDocument`、`Page.removeScriptToEvaluateOnNewDocument`、`Page.createIsolatedWorld`、`Runtime.enable`、`Runtime.addBinding`、`Runtime.removeBinding`、`Runtime.evaluate`、`Runtime.callFunctionOn`。
- **明确禁止**：`Debugger.enable`、`Debugger.setBreakpoint` 及任何修改客户端源码/拦截账号凭据的命令。
- **上下文校验链**：
  1. 在调用 `Runtime.enable` **之前**注册 `Runtime.executionContextCreated`、`Runtime.executionContextDestroyed`、`Runtime.executionContextsCleared` 与 `Page.frameNavigated` 监听器。
  2. 通过 `Page.getFrameTree` 锁定主 frame ID，优先在独立命名的 CDP Isolated World 中绑定与注入（编码前先实机验证 isolated world 下 `CSS.highlights`、DOM 选中与事件访问兼容性；若需回退至默认世界，则严格限制于 `auxData.isDefault === true`、精确主 frame ID 与回环 Origin）。
  3. Host 维护经过验证的 `(targetId, frameId, executionContextId, generation)` 四元组；导航、上下文销毁或 renderer 重建时立即吊销旧上下文权限。
  4. 校验每条 `Runtime.bindingCalled` 事件来源的 `executionContextId`、载荷大小上限、方法白名单与请求频率。
  5. **最小权限拆分**：全量 JSON 备份导出、覆盖/合并导入等高权限操作仅限受认证的 Aux Pane HTTP 接口执行，页面端 RPC 仅开放当前窗口所需的阅读、批注 CRUD 与跳转/引用确认能力。
  6. **严禁字符串拼接执行**：Host 向页面推送消息时，不把用户输入直接拼接到 JS 表达式模板中，统一通过 `Runtime.callFunctionOn` 传参或受控的 JSON 序列化载荷传递给固定接收器。

---

## 6. 零 DOM 侵入渲染、命中测试与 React 生命周期

### 6.1 独立外部 Portal 架构（落实 P0-01）

- 在 `document.documentElement` 或 `document.body` 末级挂载唯一根节点 `[data-ptmod-annotations-root]`（完全位于 React `#root` 之外），内部创建 **Shadow Root** 并标记 `translate="no"` 与 `data-ptmod-annotations-ignore="true"`。
- 划词浮动条、点击编辑浮卡、消息边缘的无文本书签/计数浮标、点击展开的「本条消息批注摘要浮层」、快捷抽屉以及跳转脉冲几何覆盖层**全部渲染在该外部 Portal 内**，通过消息元素的 `getBoundingClientRect()` 与滚动容器监听同步位置。
- **绝不向 `[data-testid="agent-response"]`、`[data-testid="user-input-step"]` 或思考块内部追加任何携带文本的子节点**。

### 6.2 CSS Custom Highlight API 实际能力边界（P1-04）

严格仅依赖浏览器规范可靠支持的 `::highlight(...)` 属性：
- **核心常驻视觉**：仅使用 `background-color`（不覆盖 `color`，避免破坏代码块语法高亮）；带批注高亮将 `text-decoration-line: underline; text-decoration-style: dotted;` 作为渐进增强，降级时通过外部 Portal 计数角标表达。
- **禁止依赖的属性**：不对 `::highlight(...)` 声明 `border`、`border-radius`、`box-shadow`、`padding`、`transform` 或关键帧 `animation`/`transition`。
- **跳转脉冲动效**：在外部 Portal 内针对目标 Range 的文本矩形渲染 `pointer-events: none` 的临时几何覆盖层执行短暂脉冲（遵循 `prefers-reduced-motion` 自动降级为静态强调框）；或使用显式较高 `Highlight.priority` 的临时高亮组短暂闪烁后移除。
- **安全清理**：卸载或重绘时只逐个调用 `CSS.highlights.delete(ownName)`，**严禁调用 `CSS.highlights.clear()`** 以免误伤其他扩展或宿主高亮。
- **不支持降级**：若当前运行时缺失 `CSS.highlights`，仍完整保留书签、面板管理、滚动定位与外部 Portal 聚焦框。

### 6.3 跨节点命中测试与精准滚动（P1-05）

- **命中测试**：
  1. 优先能力检测 `CSS.highlights.highlightsFromPoint(x, y)`（Chrome 140+ 可用），结合维护的 `Map<AbstractRange, annotationId>` 精确命中。
  2. 回退路径优先 `document.caretPositionFromPoint(x, y)`，再回退非标准 `document.caretRangeFromPoint(x, y)`，将命中 DOM 节点与偏移映射回 `TextProjection` 坐标，再用半开区间 `[start, end)` 与对应字符的局部文本矩形二次校验（防止跨表格单元格空白区或相邻区间边界误判）。
  3. 交互优先级：原生链接 `<a>` / 按钮 / 代码复制控件 / 拖动划选 > 高亮点击浮卡；`pointermove` 使用 `requestAnimationFrame` 节流并仅扫描当前可见消息。
- **精准滚动定位**：`Range` 不存在 `scrollIntoView()` 方法。定位时先对目标消息 `Element` 调用滚动（使虚拟列表渲染完整内容），再读取目标 `Range` 的首行可见矩形相对实际滚动容器的坐标差，微调滚动容器 `scrollTop` 至视口居中位置。

### 6.4 React 重绘与虚拟列表四级生命周期（P1-06）

建立 `document → conversation → message → projection` 四级显式生命周期：
- 用 `WeakMap<Element, MessageRuntime>` 绑定原生消息元素与当前逻辑身份；当虚拟列表回收 DOM 节点并复用到另一条消息时，自动检测身份变化并立即释放旧 `Range`、`Highlight` 条目与观察器。
- 结合 `IntersectionObserver` 仅对视口附近可见消息维护几何定位与高亮矩形；通过 `ResizeObserver` 与滚动容器监听使几何坐标缓存失效；`MutationObserver` 忽略 `[data-ptmod-annotations-root]`，仅对发生实质变更的单条消息增量重算 `TextProjection`。

---

## 7. 版本化文本投影、锚点定位与防重叠协议

### 7.1 可批注容器与互斥归属（P1-08）

- **当前会话 ID**：`location.pathname.match(/^\/c\/([^/]+)/)?.[1]`
- **对话视图根**：`[data-testid="conversation-view"]`
- **三类可批注区域（严格互斥，禁止父子重复归属）**：
  1. **AI 正文（`agent`）**：`[data-testid="agent-response"]` 内的正文区域（`[data-markdown-root]` / `[data-testid="planner-response-text"]`），显式排除其内部嵌套的思考块与工具区。
  2. **用户消息（`user`）**：`[data-testid="user-input-step"]` 内的 `[data-testid="user-message-bubble"]`（回退节点正文）。
  3. **展开后的思考原文（`thinking`）**：`[data-testid="thinking-collapsible-trigger"]` 对应的已展开**原文**内容区（首版不对 `agy-powertools` 译文副本建立锚点；若用户开启「仅显示译文」替换模式，跳转时提示先切回原文后定位）。
- **严格排除清单**：
  - 原生非正文：`[data-testid="tool-group-collapsible"]`、`[data-testid="worked-for-collapsible"]`、`[data-testid="cascade-system-message-toolbar"]`、`[data-testid="agent-input-box"]`、`[aria-label="Message input"]`、`[data-testid="subagent-tab-conversation"]`、`[data-testid="side-question-tab-conversation"]`
  - Powertools 与扩展节点：`[data-agy-powertools-root]`、`[data-agy-ext-root]`、`[data-agy-translate-root]`、`[data-agy-translate-hidden]`、`[data-agy-editor-slot]`
  - 本插件节点：`[data-ptmod-annotations-root]`

### 7.2 唯一版本化文本投影 `TextProjection`（P0-05）

DOM 文本与存储偏移之间必须通过唯一纯函数 `buildTextProjection(rootEl)`（`version: 1`）建立可逆映射：

```ts
interface TextSegment {
  node: Text              // 实际 DOM 文本节点（人工分隔符时为 null）
  nodeStart: number       // 在 node.data 中的 UTF-16 起始偏移
  nodeEnd: number         // 在 node.data 中的 UTF-16 结束偏移（半开）
  projStart: number       // 在 projection.text 中的 UTF-16 起始偏移
  projEnd: number         // 在 projection.text 中的 UTF-16 结束偏移（半开）
  inPreformatted: boolean // 是否位于 pre/code 内
}

interface TextProjection {
  version: 1
  text: string            // 统一规范化换行后的 UTF-16 文本流
  segments: TextSegment[]
  fingerprint: string     // SHA-256(text).slice(0, 16)
}
```

| DOM 节点 / 结构 | 投影规则 |
| :--- | :--- |
| 坐标与区间 | 统一使用 **UTF-16 code unit** 与 **半开区间 `[start, end)`** |
| 普通 inline 元素 | 直接拼接其文本节点 |
| 块级边界（`p`、`li`、`h1`–`h6`、`blockquote`） | 相邻块之间插入单个规则化 `\n`（不写入 DOM，记录虚拟分隔段） |
| `<br>` | 插入单个 `\n` |
| 表格 `td` / `th` 与 `tr` | 同行单元格间插入 `\t`，行间插入 `\n` |
| 代码块 `pre` / `code` | 原样保留缩进、换行与连续空格，标记 `inPreformatted: true` |
| 排除节点、不可见图标、SVG、翻译副本 | 整棵子树跳过，绝不进入投影 |
| 模糊搜索归一化 | 作为独立派生字符串生成，并附带 `normIndex -> projIndex` 反向映射表 |

**创建不变量**（前端构造与服务端校验必须同时满足）：
```js
startOffset >= 0
startOffset < endOffset
endOffset <= projection.text.length
projection.text.slice(startOffset, endOffset) === quote
```

### 7.3 稳定消息定位与多级锚点重定位（P1-08 / P1-09）

每条消息采集 `MessageLocator`：包含 `scopeId`、`conversationId`、`role`、可选稳定字段（`turnId`、`stepIndex`、`blockIndex`、`parentMessageKey`，仅在可靠存在时记录）、作为搜索提示的 `messageIndex`、`messageFingerprint` 与 `projectionVersion`。

重定位严格限定在同一 `(scopeId, conversationId, role)` 内，按以下层级执行并维护显式运行时状态（**绝不因自动重定位不可逆地覆盖原始锚点**）：

1. **L1 精确锚定**：优先匹配稳定消息身份或 `messageFingerprint`，验证 `projection.text.slice(start, end) === quote` 且上下文一致（禁止仅凭 `messageIndex` 自动确认短文本）。
2. **L2 上下文加权匹配**：在目标消息内搜索全部 `quote` 候选，按 `prefix`/`suffix` 匹配度与偏移距离打分，必须同时满足**最低置信度阈值**及**第一与第二候选最小分差**（短文本与常见代码片段要求更高上下文权重）。
3. **L3 受限回退匹配**：对非 `inPreformatted` 区域允许空白归一化搜索；**代码块（`pre/code`）严禁破坏缩进语义的空白归一化**。
4. **6 种明确锚点状态**：
   - `anchored`：已稳定锚定并渲染
   - `pending`：消息尚未进入虚拟列表或仍在加载（UI **不**误报为「原文已变化」）
   - `hidden`：位于已折叠思考块或译文替换模式中（点击跳转时引导展开/切回原文）
   - `ambiguous`：存在多个近似候选，提供候选定位或手动重锚，防止错锚误导
   - `orphaned`：原文已删除或大幅改写无法匹配（完整保留摘录与批注）
   - `conflict`：恢复/导入后与另一高亮发生区间交集（双方完整保留并高亮冲突状态，绝不静默删数据）

### 7.4 统一防重叠与流式锁定（P1-11 / P1-12）

- **防重叠判定**：仅对 `kind === 'highlight'` 的非空半开区间 `[start, end)` 执行（`bookmark` 不参与文字重叠检测）；相邻区间 `[0, 5)` 与 `[5, 10)` 允许共存。
- **触发时机与多命中**：正常划词复制绝不拦截；仅在用户明确执行高亮/批注动作时进行重叠检测。命中 1 条已有高亮时打开该高亮编辑浮卡；跨越多条已有高亮（如 `[3, 10)` 同时交集 `[0, 5)` 与 `[8, 12)`）时展示冲突候选列表供用户选择。服务端在 SQLite 事务内执行权威校验并返回 `409 OVERLAP` 及冲突 ID 列表。
- **分层流式检测**：综合宿主运行状态 / `data-streaming` 属性 + `MutationObserver`（`childList` + `characterData` + 关键属性，排除本插件 Portal）+ 稳定防抖 + 提交前二次校验投影指纹；**统一约束划词条、快捷键、书签与 RPC 创建路径**。

---

## 8. 跨会话跳转状态机与「引用到输入框」适配

### 8.1 Sidecar 托管的跨会话跳转状态机（P1-14）

由于导航回退到 `location.assign('/c/...')` 会清空页面 JS 内存，跳转状态必须由 Sidecar 持久化在内存任务表中，而非仅存页面变量：

```text
requested → navigating → waiting-for-view → resolving-anchor → scrolling → completed | failed | cancelled
```

- 每个任务携带 `operationId`、`targetWindowId`、`scopeId`、`conversationId`、`annotationId` 与 `expiresAt`（默认 12 秒）。
- 目标窗口导航时优先使用经探测的 SPA 路由或侧栏会话链接，必要时回退 `location.assign`；页面重载并完成上下文鉴权后主动向 Sidecar 领取尚未过期的 `pendingJump` 继续完成展开思考块、锚定、滚动与脉冲提示。
- 用户主动切换会话或发起新跳转时立即将旧任务置为 `cancelled`，禁止迟到回调抢回界面。

### 8.2 独立 `ComposerAdapter`（P1-07）

Antigravity 输入框基于 Lexical（以内部 `EditorState` 为事实源，直接修改 `contenteditable.textContent` 无法可靠同步状态），且本插件不访问 Powertools 私有对象。因此定义独立 `ComposerAdapter`：

- 返回结构化结果：`inserted | editor-unavailable | wrong-conversation | draft-changed | composing | unsupported`。
- 写入前校验：命中当前目标窗口的主对话编辑器、非 IME 组合输入、非历史消息原位编辑模式、非子智能体输入框，且窗口与会话 ID 与请求一致。
- 采用安全事务向光标处插入或草稿末尾追加（绝不覆盖现有草稿、Mention 或附件，绝不模拟 Enter/发送），并校验写入后状态；若当前客户端版本无法验证安全写入，立即明确降级为「已复制引用到剪贴板，请手动粘贴」。

---

## 9. 编码前 P0/P1 技术验收清单

在进入完整 UI 编码前，优先通过以下原型与测试验证：

| 优先级 | 验证项目 | 验证方式 | 最低通过标准 |
| :--- | :--- | :--- | :--- |
| P0 | 隐私隔离 | 实机 + 自动化 | 打开批注摘要/浮卡/抽屉后，Powertools 意图预测、思考翻译与原生复制中均不含任何批注金丝雀字符串 |
| P0 | CDP 上下文隔离 | 单元测试 + 实机 | 非主 frame、过期上下文与错误窗口无法调用敏感 RPC 或获取私人状态 |
| P0 | Aux 认证与流式 SSE | 单元测试 + 实机 | 真实 Aux Pane 中带 `x-sidecar-token` 的请求、流式 `/events`、断线重连与 401 停连均正常 |
| P0 | 多窗口精准路由 | 实机 | 双窗口并行打开不同会话，引用与跳转严格落入预期窗口，无跨窗串写 |
| P0 | `TextProjection` 往返 | `node:test` + 实机 | 跨段落、列表、表格、代码块、Emoji 选区投影与 DOM Range 往返一致，重叠判定无误差 |
| P0 | SQLite 并发与恢复 | `node:test` | 多连接并发写入、高版本只读拦截、损坏库隔离与快照恢复均不丢失既有数据 |
| P1 | Powertools 共存 | 实机 | 开启紧凑排版、思考翻译、原位编辑后，高亮锚定与原生交互均正常 |
| P1 | CSS Highlight & 滚动 | 实机 | 跨节点命中、长代码块横向滚动与虚拟列表反复上下滚动无错位、无内存/Range 泄漏 |
| P1 | Lexical 写入与降级 | 实机 | 「引用到输入框」保留草稿与 Mention、不触发发送；不可验证时平滑降级剪贴板 |
| P1 | 导入导出完整性 | `node:test` | 导出 JSON 可完整回导，非法 `replace` 整批回滚，Markdown 特殊字符与代码围栏转义安全 |
| P1 | 平台与热键兼容 | 实机 + 单测 | macOS `Ctrl+Shift+*` 不触发死键/特殊字符，Windows 路径与卸载默认保数据校验通过 |
