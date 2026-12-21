# 数据模型、持久化与接口协议（Data Model & Protocol）

本文档定义 `agy-powertools-mods-annotations` 的 `node:sqlite` 本地持久化设计、版本迁移与损坏恢复协议、核心 Schema（含可辨识联合锚点与窗口上下文）、统一通信包络、认证流式 SSE 协议以及导入导出规范。

---

## 1. 本地持久化目录布局与 SQLite 事务策略

所有用户数据严格隔离存放在 Antigravity 标准插件数据目录下，绝不写入 `agy-powertools` 目录或 Antigravity 原生会话库：

```text
~/.gemini/antigravity/plugin_data/agy-powertools-mods-annotations/
├── annotations.db              # 主数据库（Node 22 内置 node:sqlite，WAL 模式）
├── annotations.db-wal          # SQLite WAL 日志（运行时由 SQLite 管理）
├── annotations.db-shm          # SQLite 共享内存索引（运行时由 SQLite 管理）
├── backups/                    # 迁移或覆盖导入前经校验的只读快照（VACUUM INTO）
│   └── pre-import-20261213-180000.db
└── corrupt/                    # 启动检测到损坏时隔离的异常副本（绝不自动删除或清空）
```

### 1.1 SQLite 运行时配置（解决 P0-06 多进程与崩溃安全）

运行时统一使用 Node.js 22.13+ 内置 `node:sqlite`（`DatabaseSync`），启动初始化执行：

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
PRAGMA temp_store = MEMORY;
```

- **事务并发安全**：所有写操作包裹在 `BEGIN IMMEDIATE ... COMMIT` 事务内，由 SQLite 引擎原生协调多实例、重启过渡与并发读写，杜绝双进程读旧写新导致的丢失更新。
- **启动完整性与版本迁移协议（P1-13B）**：
  1. 读取 `PRAGMA quick_check(1)`；若失败，将损坏库隔离移动到 `corrupt/`，优先展示只读恢复引导与最近可用快照，**绝不静默初始化空库覆盖用户数据**。
  2. 检查 `PRAGMA user_version`（当前版本为 `1`）：
     - `< 1`：空库执行建表；已有旧版本先通过 `VACUUM INTO` 生成已校验快照，再按版本逐步迁移并在同一事务内校验提交。
     - `=== 1`：正常读写打开。
     - `> 1`（未知更高版本，例如插件降级）：强制以 **只读安全模式（`STORAGE_READ_ONLY`）** 打开，仅允许浏览与导出，**严禁覆盖或降级破坏高版本数据库**。
- **安全快照备份**：仅对通过 `PRAGMA quick_check(1)` 的数据库执行 `VACUUM INTO` 生成快照（先写临时路径并校验后再 `rename` 到 `backups/`），并按最近 N 份滚动保留，绝不让损坏库覆盖最后一份完好备份。

### 1.2 SQLite 核心表结构（`user_version = 1`）

```sql
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- 预置键：'revision' (单调递增非负整数，初始 '0')、'plugin_version'

CREATE TABLE IF NOT EXISTS conversations (
  scope_id        TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  title           TEXT NOT NULL DEFAULT '',
  last_seen_at    TEXT NOT NULL,
  PRIMARY KEY (scope_id, conversation_id)
);

CREATE TABLE IF NOT EXISTS annotations (
  id                   TEXT PRIMARY KEY,
  scope_id             TEXT NOT NULL,
  conversation_id      TEXT NOT NULL,
  kind                 TEXT NOT NULL CHECK (kind IN ('highlight', 'bookmark')),
  color                TEXT NOT NULL CHECK (color IN ('amber', 'emerald', 'sky', 'rose', 'violet')),
  note                 TEXT NOT NULL DEFAULT '',
  tags_json            TEXT NOT NULL DEFAULT '[]',
  anchor_type          TEXT NOT NULL CHECK (anchor_type IN ('text', 'message')),
  anchor_role          TEXT NOT NULL CHECK (anchor_role IN ('agent', 'user', 'thinking')),
  message_key          TEXT NOT NULL,
  message_index        INTEGER NOT NULL CHECK (message_index >= 0),
  message_fingerprint  TEXT NOT NULL,
  projection_version   INTEGER NOT NULL CHECK (projection_version >= 1),
  start_offset         INTEGER, -- 仅 highlight 非空，半开区间起点 >= 0
  end_offset           INTEGER, -- 仅 highlight 非空，严格 > start_offset
  anchor_json          TEXT NOT NULL,
  item_version         INTEGER NOT NULL DEFAULT 1 CHECK (item_version >= 1),
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  deleted_at           TEXT,    -- 非空表示处于 8 秒可撤销软删除期
  FOREIGN KEY (scope_id, conversation_id)
    REFERENCES conversations (scope_id, conversation_id)
    ON DELETE CASCADE,
  CHECK (
    (kind = 'highlight' AND anchor_type = 'text' AND start_offset IS NOT NULL AND end_offset IS NOT NULL AND start_offset >= 0 AND end_offset > start_offset)
    OR
    (kind = 'bookmark' AND anchor_type = 'message' AND start_offset IS NULL AND end_offset IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_annotations_scope_conv
  ON annotations (scope_id, conversation_id, deleted_at, message_index, start_offset);

CREATE INDEX IF NOT EXISTS idx_annotations_updated
  ON annotations (deleted_at, updated_at DESC);

-- 每条逻辑消息最多允许 1 个活跃书签（软删除后可新建，恢复时校验冲突）
CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_active_bookmark
  ON annotations (scope_id, conversation_id, message_key)
  WHERE kind = 'bookmark' AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS settings (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  payload_json TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

-- 短期请求幂等键表（防止重连后重复创建同一批注，定时清理过期记录）
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key          TEXT PRIMARY KEY,
  result_json  TEXT NOT NULL,
  created_at   TEXT NOT NULL
);
```

---

## 2. 核心逻辑 Schema（v1）

以下结构同时用于运行时校验器（`lib/schema.mjs`）、HTTP / RPC 传输与 JSON 无损备份，所有字段均经严格校验（拒绝未知顶层危险字段与非法类型）。

### 2.1 消息定位器与可辨识联合锚点（解决 P0-05 / P1-08 / P1-10）

```ts
type ColorId = 'amber' | 'emerald' | 'sky' | 'rose' | 'violet';
type RoleId = 'agent' | 'user' | 'thinking';
type AnchorRuntimeState = 'anchored' | 'pending' | 'hidden' | 'ambiguous' | 'orphaned' | 'conflict';

interface MessageLocator {
  scopeId: string;            // 默认 'local'；远端窗口如 'ssh:<16hex>'
  conversationId: string;     // 匹配 /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/
  role: RoleId;
  messageKey: string;         // 稳定归属键（优先 turnId/stepIndex/blockIndex，否则 role + fingerprint）
  turnId?: string;            // 可选，仅在宿主可靠提供时记录
  stepIndex?: number;         // 可选，非负安全整数
  blockIndex?: number;        // 可选，同一回复内多个思考块的顺序号
  parentMessageKey?: string;  // 可选，思考块归属的父级回复键
  messageIndex: number;       // 同一角色内的出现序号，用于辅助定位
  conversationIndex?: number; // 用户消息和 AI 回复共用的页面序号，思考块沿用所属回复的序号，仅用于排序
  messageFingerprint: string; // 16 位小写十六进制 SHA-256(projection.text)
  projectionVersion: 1;       // 对应 lib/shared/projection.mjs 文本投影版本
}

type Anchor =
  | {
      type: 'text';
      message: MessageLocator;
      quote: string;          // 1..8000 UTF-16 code units，必须等于 projection.text.slice(startOffset, endOffset)
      prefix: string;         // 0..48 字符
      suffix: string;         // 0..48 字符
      startOffset: number;    // >= 0（UTF-16 半开区间起点）
      endOffset: number;      // > startOffset，且 endOffset - startOffset === quote.length
    }
  | {
      type: 'message';
      message: MessageLocator;
      excerpt: string;        // 0..240 字符的消息开头摘要
    };
```

### 2.2 完整条目示例（已核对 UTF-16 半开偏移长度）

```json
{
  "schemaVersion": 1,
  "revision": 12,
  "exportedAt": "2026-12-13T10:00:00.000Z",
  "pluginVersion": "0.1.3",
  "scope": "all",
  "includeSettings": false,
  "conversations": [
    {
      "scopeId": "local",
      "conversationId": "fc22c0f6-f427-49d8-89fb-fdbc722608fa",
      "title": "重构鉴权与缓存层方案讨论",
      "lastSeenAt": "2026-12-13T10:00:00.000Z"
    }
  ],
  "items": [
    {
      "id": "ann_01jfa8x9c2k7m3p5q8r1s4t6v9",
      "scopeId": "local",
      "conversationId": "fc22c0f6-f427-49d8-89fb-fdbc722608fa",
      "kind": "highlight",
      "color": "amber",
      "note": "这里用 WAL 事务与版本校验很关键，记得补并发单元测试。",
      "tags": ["架构", "待办"],
      "anchor": {
        "type": "text",
        "message": {
          "scopeId": "local",
          "conversationId": "fc22c0f6-f427-49d8-89fb-fdbc722608fa",
          "role": "agent",
          "messageKey": "agent:9c3a7e12b4d8f01a",
          "messageIndex": 4,
          "messageFingerprint": "9c3a7e12b4d8f01a",
          "projectionVersion": 1
        },
        "quote": "写入前先落盘临时文件，再通过 rename 原子覆盖主文件",
        "prefix": "为防止写入中断导致数据损坏，",
        "suffix": "，同时保留只读验证快照。",
        "startOffset": 182,
        "endOffset": 211
      },
      "itemVersion": 2,
      "createdAt": "2026-12-13T09:52:10.120Z",
      "updatedAt": "2026-12-13T09:55:03.410Z"
    },
    {
      "id": "ann_01jfa91b4n8p2q6w9e3r5t7y1u",
      "scopeId": "local",
      "conversationId": "fc22c0f6-f427-49d8-89fb-fdbc722608fa",
      "kind": "bookmark",
      "color": "sky",
      "note": "整套迁移步骤的最终结论汇总，上线前再复核一次。",
      "tags": ["结论"],
      "anchor": {
        "type": "message",
        "message": {
          "scopeId": "local",
          "conversationId": "fc22c0f6-f427-49d8-89fb-fdbc722608fa",
          "role": "agent",
          "messageKey": "agent:41be08f5a7c2d93e",
          "messageIndex": 7,
          "messageFingerprint": "41be08f5a7c2d93e",
          "projectionVersion": 1
        },
        "excerpt": "迁移检查清单：1. 备份旧配置 2. 校验权限 3. 灰度验证..."
      },
      "itemVersion": 1,
      "createdAt": "2026-12-13T09:58:44.000Z",
      "updatedAt": "2026-12-13T09:58:44.000Z"
    }
  ]
}
```

> 校验说明：示例中 `quote.length === 29`，按半开区间 `[182, 211)` 满足 `211 - 182 === 29`。

### 2.3 字段边界校验表（`lib/schema.mjs`）

| 字段 | 约束规则 |
| :--- | :--- |
| `id` | 匹配 `/^ann_[a-zA-Z0-9_-]{8,56}$/` |
| `scopeId` | 匹配 `/^(local\|ssh:[a-f0-9]{8,32}\|wsl:[a-zA-Z0-9_-]{1,32})$/` |
| `conversationId` | 匹配 `/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/` |
| `title` | 去除控制字符，长度 `0..256` |
| `note` | 纯文本，长度 `0..16000` |
| `tags` | 最多 `12` 个，自动 trim、忽略空串并大小写敏感去重；单标签 `1..32` 字符，禁用换行符 |
| `anchor.quote` | 仅 `highlight`：`1..8000` UTF-16 code units，且严格满足 `endOffset - startOffset === quote.length` |
| `anchor.excerpt` | 仅 `bookmark`：`0..240` 字符 |
| `anchor.role` | `highlight` 允许 `agent \| user \| thinking`；`bookmark` 首版允许 `agent \| user`（整条回复级备忘） |
| `createdAt` / `updatedAt` | 严格合法 ISO 8601 UTC 字符串；导入时允许存在小幅时钟偏差但不以远期未来时间压制本地版本 |
| `itemVersion` / `revision` | 正/非负安全整数（`Number.isSafeInteger`） |
| 单库软上限 | 默认上限 `100,000` 条活跃批注，超出返回 `LIMIT_EXCEEDED` 防止内存滥用 |

### 2.4 窗口上下文模型（解决 P0-04）

Sidecar 在内存中按窗口维护，绝不落盘为单一全局 `activeConversationId`：

```ts
interface WindowContext {
  windowId: string;
  targetId: string;
  generation: number;
  scopeId: string;
  conversationId: string | null;
  conversationTitle: string;
  focused: boolean;
  visible: boolean;
  lastSeenAt: number;
}
```

---

## 3. 设置 Schema（存入 SQLite `settings` 表）

```json
{
  "schemaVersion": 1,
  "language": "auto",
  "triggerMode": "selection",
  "sortBy": "createdAt",
  "sortDirection": "desc",
  "defaultColor": "amber",
  "highlightIntensity": "normal",
  "highContrast": false,
  "showSummaryPillsByDefault": true,
  "hotkeys": {
    "highlight": "Ctrl+Shift+H",
    "annotate": "Ctrl+Shift+N",
    "toggleDrawer": "Ctrl+Shift+A"
  }
}
```

- `sortBy` 可选 `createdAt`（添加时间）或 `conversation`（对话顺序）。`sortDirection` 可选 `asc`（正序）或 `desc`（倒序）。两个管理面板共享这两项设置。
- **平台默认热键（P2-01）**：
  - **macOS**：默认 `Ctrl+Shift+H` / `Ctrl+Shift+N` / `Ctrl+Shift+A`（避免 `Option+N/H/A` 触发 ABC 布局的死键/特殊拉丁字符）。
  - **Windows / Linux**：默认 `Alt+H` / `Alt+N` / `Alt+A`。
  - 任意热键可设为 `null`（显式禁用该快捷键）；PATCH 更新采用按字段显式合并，嵌套 `hotkeys` 对象支持局部更新单键。
- **全局设置 vs 窗口瞬态状态（C13）**：`showSummaryPillsByDefault` 为持久化全局偏好（控制消息旁是否常显轻量计数浮标）；单条消息是否正展开「批注摘要浮层」属于窗口内瞬态 UI 状态，不写入设置表。

---

## 4. 统一通信协议与安全鉴权

### 4.1 统一请求/响应包络（解决 P1-14）

HTTP API 与 CDP RPC 共享一致的语义错误码、修订号与乐观并发模型：

```ts
interface ProtocolEnvelope<T = unknown> {
  protocolVersion: 1;
  requestId: string;
  idempotencyKey?: string;      // 创建类请求防重连重复写入
  expectedRevision?: number;    // 可选，全局写前校验
  expectedItemVersion?: number; // 更新/删除单条时用于乐观锁校验
  params: T;
}

interface ProtocolResponse<T = unknown> {
  requestId: string;
  ok: boolean;
  revision: number;
  resolvedLanguage?: 'zh-CN' | 'en';
  result?: T;
  error?: {
    code:
      | 'UNAUTHORIZED'
      | 'FORBIDDEN'
      | 'VALIDATION_ERROR'
      | 'REVISION_CONFLICT'
      | 'OVERLAP'
      | 'BOOKMARK_EXISTS'
      | 'NOT_FOUND'
      | 'WINDOW_MISMATCH'
      | 'STORAGE_READ_ONLY'
      | 'PAYLOAD_TOO_LARGE'
      | 'RATE_LIMITED'
      | 'INTERNAL_ERROR';
    message: string;
    retryable: boolean;
    details?: Record<string, unknown>; // 如 OVERLAP 返回 { conflictingIds: string[] }
  };
}
```

### 4.2 Sidecar Aux Pane HTTP API（解决 P0-03 / P1-03）

监听地址严格限定 `127.0.0.1:$ANTIGRAVITY_SIDECAR_WEB_PORT`（端口非法时拒绝启动；`ANTIGRAVITY_SIDECAR_UI_TOKEN` 缺失或为空时拒绝提供全部 `/api/*` 与 `/events` 私人接口）。

- **鉴权与来源校验**：
  - 仅允许回环 `Host`（`127.0.0.1:<port>` / `localhost:<port>`）。
  - 同源 `GET` 允许无 `Origin` 头；若携带 `Origin` 则必须严格等于当前 Aux 服务自身 Origin；所有写操作与 `/events` 拒绝 `Origin: null` 与跨源请求，**禁止宽泛 CORS 放行**。
  - 全部 `/api/*` 与 `/events` 请求强制校验 `x-sidecar-token` Header：**先比较 UTF-8 `Buffer.byteLength` 相等再调用 `crypto.timingSafeEqual`**，防止抛出长度不匹配异常。
  - `GET /` 仅返回**不含任何私人数据的静态空壳 HTML**；若宿主在入口 URL 携带初始 token，前端脚本读取到内存后立即通过 `history.replaceState` 从地址栏剥离，后续所有请求与流式 `/events` 均只放在 `x-sidecar-token` Header 中，不出现在 URL 日志中。
  - 所有响应统一附加 `Cache-Control: no-store`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff` 及经宿主兼容验证的严格 CSP。
- **认证流式 SSE（`/events`，P0-03）**：
  - 客户端**不使用**原生 `EventSource`，改用带 `x-sidecar-token` Header 的流式 `fetch('/events', { headers: { Accept: 'text/event-stream', 'x-sidecar-token': token }, signal, cache: 'no-store' })` 配合 `response.body.pipeThrough(new TextDecoderStream())` 解析。
  - 协议支持跨 chunk UTF-8 字符拼接、CRLF/LF 分帧、多行 `data:`、每 25 秒心跳评论帧（`: ping`）、事件 `id` 与全局 `revision`、指数退避重连及断线后按 `revision` 缺口拉取 `/api/state` 追赶；收到 `401` 立即停止重连并显示鉴权失效态；面板卸载时通过 `AbortController` 立即中止流。

| 方法与路径 | 用途与权限说明 |
| :--- | :--- |
| `GET /` / `GET /preload.js` | 静态空壳首页（无私人数据）与只读转发宿主 `sidecar_sdk/preload.js`（缺失时降级内建主题） |
| `GET /api/state` | 返回 `{ storageMode, revision, resolvedLanguage, cdpStatus, windows, defaultWindowId, conversations, settings }`（不含超大全量正文时可配合分页接口） |
| `GET /api/annotations` | 按 `scopeId`、`conversationId`、`color`、`tag`、`kind`、`q`、`limit`、`cursor` 筛选查询批注列表 |
| `GET /events` | 认证流式 SSE，推送 `state-changed`（含最新 `revision` 与受影响 ID 摘要）、`windows-changed`、`cdp-status`、`jump-status` |
| `POST /api/annotations` | 创建高亮或书签（带 `idempotencyKey`，事务内执行重叠或唯一书签检查，冲突返回 `409 OVERLAP` / `BOOKMARK_EXISTS`） |
| `PATCH /api/annotations/:id` | 更新 `color`、`note`、`tags`（校验 `expectedItemVersion`，过期返回 `409 REVISION_CONFLICT`） |
| `DELETE /api/annotations/:id` | 软删除并进入 8 秒可撤销窗口，返回 `{ undoUntil, revision }` |
| `POST /api/annotations/:id/restore` | 8 秒内撤销删除（事务内重新校验重叠/书签冲突，冲突时保留内容并返回结构化冲突信息） |
| `PATCH /api/settings` | 局部更新设置并广播最新 `resolvedLanguage` 与配置 |
| `POST /api/actions/jump` | 启动 Sidecar 托管的跨会话跳转任务（需带 `targetWindowId`），返回 `{ operationId, status }` |
| `POST /api/actions/quote` | 向指定 `targetWindowId` + `expectedConversationId` 发送「引用到输入框」指令并返回结构化 `QuoteResult` ACK |
| `GET /api/export/markdown` | 仅 Aux Pane：按可选 `scopeId`/`conversationId` 导出 CommonMark 转义 Markdown 笔记 |
| `GET /api/export/json` | 仅 Aux Pane：导出无损 JSON 备份（支持 `?scope=all\|conversation&conversationId=...&includeSettings=0\|1`） |
| `POST /api/import/json` | 仅 Aux Pane：校验并事务导入 JSON 备份（支持 `mode: 'merge' \| 'replace'`、`dryRun: true` 导入预览，UTF-8 请求体上限 `50 MiB`） |

### 4.3 受限 CDP 双向 RPC（`__ptmodAnnotationsHost`，解决 P0-02 / C11）

页面端仅在通过 `targetId + frameId + executionContextId + generation` 校验后才受理请求，并按最小权限原则**不开放全量 JSON 备份导出与破坏性覆盖导入**：

- **Renderer → Host RPC**：`getWindowSnapshot`、`queryAnnotations`、`reportWindowContext`、`claimPendingJump`、`createAnnotation`、`updateAnnotation`、`deleteAnnotation`、`restoreAnnotation`、`updateSettings`、`requestJump`、`ackJump`、`requestQuote`、`ackQuote`、`exportCurrentMarkdown`
- **Host → Renderer 推送**：`stateChanged`、`jumpToAnnotation`、`quoteToComposer`、`contextRevoked`

`reportWindowContext` 上报当前会话标题，也可通过 `sidebarTitles` 同步侧栏中已加载且有批注的其他本地会话名称。每次最多上报 100 条 `{ conversationId, title }`。侧栏改名不会创建新会话，也不会修改批注或其他会话的访问时间。同一批次有标题实际变化时，存储层将 `revision` 递增一次，提交后通知快捷抽屉和 Aux Pane 刷新。变更通知只包含范围、会话 ID 和版本信息，不附带标题正文。

---

## 5. 导入导出格式与冲突规范

### 5.1 JSON 无损备份与 `merge` / `replace` 冲突矩阵（P1-13C / P1-13D / C12 / C16）

- **备份范围明确**：默认仅导出批注与会话元数据（`includeSettings: false`）；勾选「含个人设置」时才附带 `settings` 字段。
- **大小对称性**：导出与导入均按 UTF-8 实际字节数计量，导入支持最高 `50 MiB` 流式解析（超出时提供按会话分卷导出指引），确保任意合法导出的备份都有对应无损恢复路径。
- **导入前保护**：每次执行非 `dryRun` 的导入前，先通过 SQLite `VACUUM INTO` 生成经校验快照存入 `backups/`，整批操作在单个 `BEGIN IMMEDIATE` 事务内执行。

| 场景 / 冲突类型 | `merge`（默认）行为 | `replace`（显式确认作用域）行为 |
| :--- | :--- | :--- |
| 备份包含非法条目 | 跳过非法条目并记录明细至 `skipped` | **整批拒绝并回滚事务**，不破坏现有数据 |
| 局部备份（`scope: 'conversation'`） | 仅合并目标会话内的条目 | **仅替换所声明的 `scopeId + conversationId` 范围**，绝不误删其他会话 |
| `id` 与内容完全一致 | 跳过（幂等） | 按目标作用域重置写入 |
| `id` 相同、定位身份（会话/消息）不同 | 隔离并报告冲突（不覆盖） | 同上（整批校验无重复 ID） |
| `id` 相同、批注内容不同 | 生成新 ID 保留双方或提示用户裁决（绝不因对方系统时钟偏快而静默覆盖本地修改） | 替换目标作用域内数据 |
| 不同 `id`、同消息文字区间重叠 | 保留双方并标记为 `conflict` 写入冲突报告，供用户人工整理 | 同上 |

### 5.2 Markdown 可读导出与转义规范（P1-13E）

Markdown 定位为**人类可读的读书笔记导出**（无损备份请使用 JSON），严格遵循 CommonMark 规则防止格式破坏或在其他编辑器中触发意外外链加载：

1. **统一换行**：全部转为 LF（`\n`）。
2. **多行引用转义**：摘录原文的每一行（含空行）必须单独添加 `> ` 前缀，并对可能逃逸引用的 HTML 标签字符（`<`、`>`）做实体转义或代码围栏包裹。
3. **动态代码围栏**：若原文或批注包含代码块围栏，外层围栏采用比内容中最长连续反引号多至少 1 个反引号的动态围栏（如内容含 ```` ``` ```` 则外层用 ````` ```` `````）。
4. **标题、标签与外链安全**：会话标题转义 `#`、`[`、`]`、换行；标签用行内代码反引号动态包裹；默认禁用原始 HTML 与外部图片/Obsidian 嵌入语法（`![...]`、`![[...]]`）的直接解释。

导出结构示例：

```markdown
# Antigravity 阅读批注笔记

> 导出时间：2026-12-13 18:00:00  |  共 2 条批注

## 重构鉴权与缓存层方案讨论
- 作用域：`local`  |  会话 ID：`fc22c0f6-f427-49d8-89fb-fdbc722608fa`

### 1. [暖黄 · AI 回复] 2026-12-13 09:52
> 写入前先落盘临时文件，再通过 rename 原子覆盖主文件

**批注**：这里用 WAL 事务与版本校验很关键，记得补并发单元测试。

**标签**：`#架构` `#待办`

---

### 2. [天蓝 · 整条书签 · AI 回复] 2026-12-13 09:58
> 迁移检查清单：1. 备份旧配置 2. 校验权限 3. 灰度验证...

**备忘**：整套迁移步骤的最终结论汇总，上线前再复核一次。

**标签**：`#结论`
```
