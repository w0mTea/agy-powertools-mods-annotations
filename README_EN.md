<div align="center">
  <img src="assets/logo.svg" width="68" height="68" alt="Annotations for Powertools Logo" />
  <h1>Annotations for Powertools</h1>
  <p><strong>Private reading-style highlights, text annotations, and bookmarks for Antigravity 2.0 (Agy Powertools Companion Mod)</strong></p>
  <p>Highlight key passages, write private margin notes, bookmark full turns in long AI conversations, and manage everything across sessions from a unified panel.</p>
  <p><a href="README.md">简体中文</a> | <strong>English</strong></p>
</div>

> **Status**: `v0.1.3` core implementation and unit test suite complete (zero external runtime dependencies, Node.js `>= 22.13` with built-in `node:sqlite`). Detailed technical contracts are in [Architecture](docs/ARCHITECTURE.md), [Data Model & Protocol](docs/DATA_MODEL.md), and [UX Specification](docs/UX_SPEC.md) (in Chinese).

---

## Features

- **Reading-App Highlighting & Bookmarks**
  - Highlight **AI responses** (paragraphs, lists, tables, and code blocks), **user messages**, and **expanded original thinking blocks** (skipping tool logs, the composer, subagent tabs, and translated thinking copies).
  - **5 theme-adapted highlight colors** (normal & high-contrast intensities), optional private notes, lightweight tags, and **whole-message bookmarks/memos** (up to 1 active bookmark per logical message).
  - **Non-overlapping highlights**: overlap validation runs only when you explicitly create a highlight/note (never interrupting normal copy); intersecting 1 existing highlight opens its edit popover directly, while spanning multiple highlights shows a conflict picker.
- **Privacy-Isolated Portal & Zero-Mutation Highlight Rendering**
  - Uses Chromium's native **CSS Custom Highlight API (`CSS.highlights`)** with `background-color` (plus progressive dotted underline) without mutating React-managed text nodes.
  - **Strict DOM privacy isolation**: every node carrying private note text, tags, or memos renders inside an isolated external Portal outside React `#root` (Shadow Root + `translate="no"`). Message edges show only non-text icon/count pills so other extensions' DOM text scrapers (such as intent prediction) cannot accidentally capture your private notes.
  - Lightweight non-focus-stealing selection toolbar (never intercepts `Cmd/Ctrl+C`), or switch to **hotkey-only trigger mode** in settings (platform-safe defaults: `Ctrl+Shift+H/N/A` on macOS to avoid `Option` dead keys; `Alt+H/N/A` on Windows/Linux).
- **Dual-Entry Unified Management Panel**
  - **Native Right-Side Plugin Panel (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`)**: Always available in Antigravity's native right pane for global management; when CDP is disconnected (while the local Sidecar is running), you can still browse, search, edit, and export saved notes offline.
  - **In-Page Quick Drawer**: Compact header button with live count badge that slides out along the right edge of the active chat without displacing your File Tree or Overview pane.
  - Switch between **Current Session / All Sessions**, select target window when multiple Antigravity windows are open, full-text search, multi-facet filtering, 8-second undo on delete, **cross-conversation jump** coordinated by a Sidecar state machine, **CommonMark-escaped Markdown export**, and **lossless JSON backup/restore** (notes-only by default, settings opt-in).
- **Local `node:sqlite` Storage & Clear Action Boundaries**
  - Runtime persistence uses **Node 22 built-in `node:sqlite` (WAL mode + `BEGIN IMMEDIATE` transactions)** with schema migration, corruption quarantine, and pre-import verified snapshots.
  - Explicitly separates **Copy** (system clipboard only) from **Quote to Composer** (explicit opt-in insertion via a verified `ComposerAdapter` that never overwrites drafts or auto-sends, cleanly falling back to clipboard copy if editor state cannot be verified).

---

## Usage Guide

After [installing](#requirements-platform-scope--installation) and restarting Antigravity 2.0, you can highlight, annotate, and bookmark any completed conversation right away. (In-page highlighting requires local CDP debugging enabled via Powertools; even when CDP is disconnected, the native Aux Pane still works offline for browsing, searching, editing, and exporting saved notes.)

### 1. Highlighting & Quick Annotation

- Select text inside an **AI response** (paragraphs, lists, tables, or code blocks), **user message**, or **expanded original thinking block**. Releasing the mouse opens a lightweight floating toolbar above the selection—never stealing focus, never intercepting `Cmd/Ctrl+C`, and coexisting cleanly with Antigravity's native Quote / Side Chat bar:
  - Click any of the **5 color swatches** (Amber, Emerald, Sky, Rose, Violet) to highlight immediately;
  - Click **Annotate** (`批注`) to highlight with your default color and open the note editor;
  - Click **Copy** (`复制`) to copy the selected passage to your clipboard.
- Streaming messages pause toolbar and creation actions until generation finishes, while earlier completed turns remain annotatable. Click outside or press `Esc` to dismiss the toolbar.

<p align="center">
  <img src="assets/screenshots/selection-toolbar.png" width="760" alt="Selection toolbar: 5 highlight colors, quick annotate & copy, coexisting cleanly with native quote actions" />
</p>

### 2. Editing Notes, Tags & Quoting Back

- Click any existing highlight to open its edit popover (selecting text that overlaps 1 existing highlight also opens it directly; spanning 2 or more highlights opens a compact conflict picker):
  - **Colors & private notes**: Switch colors at the top and write private notes below (`Cmd/Ctrl+Enter` saves without triggering chat submission). Unsaved changes trigger a lightweight confirmation before discarding on `Esc`, outside click, or conversation switch.
  - **Tags & undoable delete**: Add up to 12 tags per item (press Enter or comma to confirm). Deleting an item triggers an **8-second Undo toast** synced across both panel entrypoints.
  - **Copy vs. Quote to Composer**: **Copy** (`复制`) writes only to your system clipboard. **Quote to Composer** (`引用到输入框`) safely appends the excerpt to the active chat draft without overwriting existing text or auto-sending—and falls back to clipboard copy with a toast notice if editor state cannot be verified.

<p align="center">
  <img src="assets/screenshots/annotation-popover.png" width="760" alt="Inline highlights & edit popover: switch colors, write notes, add tags, and quote back to the chat input" />
</p>

### 3. Whole-Message Bookmarks & Message Summary

- Without selecting text, click the **bookmark icon** in the bottom action bar of an AI response or user message (with a live count badge) to open that message's private summary popover:
  - Add or edit a **whole-message bookmark/memo** (up to 1 active bookmark per logical message, coexisting freely with inline highlights);
  - Review, edit, or delete every highlight and bookmark belonging to that message in one place.

### 4. Dual-Entry Management Panel & Export/Import

The quick drawer and the native side panel share search, filters, sorting, and import/export controls.

Below the search box, choose **Date added** or **Chat order**, then **Asc** or **Desc**. Newest annotations appear first by default. Editing a note leaves its date added unchanged. Choose **Chat order** and **Asc** to read from top to bottom. Both panels remember and share your sort preferences.

- **In-Page Quick Drawer**: Open from the **Annotations** (`批注`) row inside the right-hand Overview pane (right below Plugins `>`) or with the hotkey (`Ctrl+Shift+A` on macOS / `Alt+A` on Windows/Linux). Click `< Back to Overview` (`< 返回概览`) to return.
  - Search across quotes, notes, tags, and conversation titles, and filter by **color**, **type** (Highlights only / With notes / Bookmarks / Orphaned & conflicts), or **tag**;
  - Click **Export Markdown** (`导出 Markdown`) to expand the export/import section for CommonMark-escaped Markdown reading notes (current or all sessions) as well as lossless JSON backup and previewed transactional import.

<p align="center">
  <img src="assets/screenshots/quick-drawer-export.png" width="380" alt="In-page quick drawer & export panel: search, multi-faceted filters, and Markdown export / JSON import" />
</p>

- **Native Aux Pane**: Switch to the **Annotations** tab in Antigravity's native right-hand Aux Pane for a full-width management view:
  - Switch between **Current Session** and **All Sessions**. The drawer updates its list when you restore a conversation after restarting Antigravity or switch conversations in the current window.
  - Rename a conversation in the Antigravity sidebar and **All Sessions** updates in both the drawer and the Aux Pane. You can search for existing annotations by the new name without opening the conversation.
  - Click a card to jump to the original text. In long conversations, cards marked **Click to load original** load history in batches until the passage appears, then scroll to it and briefly highlight it. The plugin switches conversations and tries to expand collapsed thinking blocks when needed.
  - Includes a target window selector when multiple Antigravity windows are open, and remains usable offline for browsing, editing, and exporting when CDP is disconnected.

<p align="center">
  <img src="assets/screenshots/aux-pane.png" width="760" alt="Native Aux Pane: switch between current and all conversations with multi-faceted filtering and live sync" />
</p>

### 5. Keyboard Shortcuts & Settings

Click **Settings** (`设置`) in the panel header to configure language (`Auto` / `简体中文` / `English`), trigger mode (Selection toolbar vs. Hotkey-only), highlight intensity (Normal / High contrast), default color, message action-bar icon visibility, and custom keybindings (with conflict warnings, clear, and reset-to-default).

Default platform-safe shortcuts (automatically ignored while typing in inputs or during IME composition):

| Action | macOS Default | Windows / Linux Default |
| :--- | :--- | :--- |
| Highlight selection with default color | `Ctrl+Shift+H` | `Alt+H` |
| Highlight selection & open note editor | `Ctrl+Shift+N` | `Alt+N` |
| Toggle in-page quick drawer | `Ctrl+Shift+A` | `Alt+A` |
| Save note in edit popover | `Cmd+Enter` | `Ctrl+Enter` |

---

## Requirements, Platform Scope & Installation

- **Antigravity 2.0** desktop client.
- **[Agy Powertools](https://github.com/WhiteBr1ck/agy-powertools)** recommended (this companion mod discovers Powertools' local `DevToolsActivePort` read-only and never modifies client launchers or triggers relaunches).
- **Node.js `>= 22.13`** (with built-in `node:sqlite`; or Antigravity's bundled `agy-node` detected by the installer—**zero `npm install` required**).
- **Platform support**: Full support on local macOS/Windows/Linux desktops; SSH sessions opened from local desktop store annotations locally isolated by `scopeId`; WSL/remote sidecar scenarios degrade gracefully without depending on Powertools private bridges (see [ARCHITECTURE.md](docs/ARCHITECTURE.md)).

To install or uninstall:

```sh
# macOS / Linux / WSL2 install (real file copy, never symlink)
sh ./install.sh

# Uninstall plugin files (preserves all private annotation data by default)
sh ./uninstall.sh

# Explicitly remove all local SQLite data, WAL files, and backup snapshots as well
sh ./uninstall.sh --purge-data
```

```powershell
# Windows (PowerShell) install
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1

# Uninstall plugin files (preserves private annotation data by default)
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1

# Remove plugin files and all local annotation data
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1 -PurgeData
```

---

## Security, Runtime Scope & Privacy Disclosure

This plugin strictly adheres to the [Agy Powertools Companion Plugin Authoring Guide](https://github.com/WhiteBr1ck/agy-powertools/blob/main/docs/COMPANION_PLUGINS.md):

1. **Filesystem Scope**
   - **Data directory (read/write)**: `~/.gemini/antigravity/plugin_data/agy-powertools-mods-annotations/` (`annotations.db`, SQLite `-wal`/`-shm`, `backups/`, and `corrupt/` quarantine; stored unencrypted locally under OS user file permissions).
   - **Install directory (install/uninstall only)**: `~/.gemini/config/plugins/agy-powertools-mods-annotations/` (real file copy, symlinks and path escapes rejected; never modifies `agy-powertools/` or Powertools settings).
   - **Read-only**:
     - Antigravity's `DevToolsActivePort` file for local CDP discovery;
     - Antigravity's bundled `sidecar_sdk/preload.js` (`$ANTIGRAVITY_APP_DATA_DIR/lib/node_modules/sidecar_sdk/preload.js` or `~/.gemini/antigravity/lib/node_modules/sidecar_sdk/preload.js`) so the Aux Pane inherits native theme CSS variables (graceful built-in theme fallback if absent);
     - Local `node` / `agy-node` binary discovery during installation.
2. **Network Scope**
   - **Zero external network requests**: No remote domains, no telemetry, no remote code downloads.
   - **Loopback only**: Listens on `127.0.0.1` for the Aux Pane HTTP server (validating loopback `Host`, same-origin `Origin`, and `x-sidecar-token` with constant-time comparison) and opens outbound local WebSocket connections only to Antigravity's loopback CDP port.
3. **Registered Components, DOM & Credential Hygiene**
   - Registers 1 local Sidecar (`sidecars/annotations/sidecar.json`, `agent_permissions.allows_user_interactions: false`); registers no MCP servers and no Hooks; never modifies `app.asar` or client binaries.
   - Uses safe DOM APIs only (`createElement` / `textContent`); never uses `innerHTML`, `outerHTML`, `insertAdjacentHTML`, or `eval` on untrusted data. Private notes live strictly outside React's message DOM to prevent indirect capture by other AI extensions.
   - Never accesses, intercepts, or stores Google OAuth/Refresh tokens or OS keyring credentials.

---

## Development & License

```sh
# Built-in node:test suite (zero external dependencies)
npm test
```

This community-maintained project uses the [MITNC-1.0 (MIT + NO CLAUDE) License](LICENSE). It permits commercial use, modification, and distribution by eligible users. Section 2 excludes Anthropic and the other parties it defines. Redistributors must preserve the license notices and the exclusion.
