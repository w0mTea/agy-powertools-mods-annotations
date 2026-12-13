<div align="center">
  <img src="assets/logo.svg" width="68" height="68" alt="Annotations for Powertools Logo" />
  <h1>Annotations for Powertools</h1>
  <p><strong>Private reading-style highlights, text annotations, and bookmarks for Antigravity 2.0 (Agy Powertools Companion Mod)</strong></p>
  <p>Highlight key passages, write private margin notes, bookmark full turns in long AI conversations, and manage everything across sessions from a unified panel.</p>
  <p><a href="README.md">简体中文</a> | <strong>English</strong></p>
</div>

> **Status**: Architecture & specification phase (`v0.1.0-dev`; manifests declare target version `0.1.0`, while `sidecars/annotations/main.mjs`, installers, and `tests/` are not yet implemented). **Do not copy this repository into `~/.gemini/config/plugins/` yet**, because `sidecar.json` sets `restart_policy: always` and would retry repeatedly until `main.mjs` exists. Detailed technical contracts are in [Architecture](docs/ARCHITECTURE.md), [Data Model & Protocol](docs/DATA_MODEL.md), and [UX Specification](docs/UX_SPEC.md) (in Chinese).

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

## Requirements, Platform Scope & Installation

- **Antigravity 2.0** desktop client.
- **[Agy Powertools](https://github.com/WhiteBr1ck/agy-powertools)** recommended (this companion mod discovers Powertools' local `DevToolsActivePort` read-only and never modifies client launchers or triggers relaunches).
- **Node.js `>= 22.13`** (with built-in `node:sqlite`; or Antigravity's bundled `agy-node` detected by the installer—**zero `npm install` required**).
- **Platform support**: Full support on local macOS/Windows/Linux desktops; SSH sessions opened from local desktop store annotations locally isolated by `scopeId`; WSL/remote sidecar scenarios degrade gracefully without depending on Powertools private bridges (see [ARCHITECTURE.md](docs/ARCHITECTURE.md)).

Once implementation is complete:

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
# Built-in node:test suite (enabled once core modules are implemented)
npm test
```

Licensed under the [MIT License](LICENSE). Independently maintained by the community.
