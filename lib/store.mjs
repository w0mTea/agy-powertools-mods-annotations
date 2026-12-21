import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import {
  DB_USER_VERSION,
  ERROR_CODES,
  MAX_ACTIVE_ITEMS,
  PLUGIN_VERSION,
  UNDO_WINDOW_MS,
  createDefaultSettings
} from './shared/constants.mjs';
import {
  SchemaError,
  validateAnnotationId,
  validateConversationId,
  validateCreateAnnotationInput,
  validateScopeId,
  validateSettingsPatch,
  validateTitle,
  validateUpdateAnnotationInput
} from './schema.mjs';
import { backupsDir as defaultBackupsDir, corruptDir as defaultCorruptDir, databasePath as defaultDatabasePath } from './paths.mjs';

function loadSqlite() {
  const builtin = process.getBuiltinModule?.('node:sqlite');
  if (builtin?.DatabaseSync) return builtin.DatabaseSync;
  const req = createRequire(import.meta.url);
  const mod = req('node:sqlite');
  if (!mod?.DatabaseSync) {
    throw new Error('Node.js >= 22.13 with built-in node:sqlite is required');
  }
  return mod.DatabaseSync;
}

const DatabaseSync = loadSqlite();

export class StoreError extends Error {
  constructor(code, message, { status = 400, retryable = false, details = undefined } = {}) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.details = details;
  }
}

export function generateAnnotationId() {
  return `ann_${randomBytes(12).toString('base64url')}`;
}

function sqlStringLiteral(val) {
  return `'${String(val).replaceAll("'", "''")}'`;
}

const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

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
  start_offset         INTEGER,
  end_offset           INTEGER,
  anchor_json          TEXT NOT NULL,
  item_version         INTEGER NOT NULL DEFAULT 1 CHECK (item_version >= 1),
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  deleted_at           TEXT,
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

CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_active_bookmark
  ON annotations (scope_id, conversation_id, message_key)
  WHERE kind = 'bookmark' AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS settings (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  payload_json TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key          TEXT PRIMARY KEY,
  result_json  TEXT NOT NULL,
  created_at   TEXT NOT NULL
);
`;

function rowToAnnotation(row) {
  if (!row) return null;
  return {
    id: row.id,
    scopeId: row.scope_id,
    conversationId: row.conversation_id,
    kind: row.kind,
    color: row.color,
    note: row.note,
    tags: JSON.parse(row.tags_json || '[]'),
    anchor: JSON.parse(row.anchor_json),
    itemVersion: row.item_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.deleted_at ? { deletedAt: row.deleted_at } : {})
  };
}

function quickCheckDb(db) {
  try {
    const row = db.prepare('PRAGMA quick_check(1)').get();
    const val = row ? Object.values(row)[0] : '';
    return String(val).toLowerCase() === 'ok';
  } catch {
    return false;
  }
}

export class AnnotationStore extends EventEmitter {
  constructor({
    dbPath = defaultDatabasePath(),
    backupsPath = defaultBackupsDir(),
    corruptPath = defaultCorruptDir(),
    platform = process.platform,
    maxBackups = 10,
    now = () => new Date()
  } = {}) {
    super();
    this.dbPath = dbPath;
    this.backupsPath = backupsPath;
    this.corruptPath = corruptPath;
    this.platform = platform;
    this.maxBackups = maxBackups;
    this.now = now;
    this.db = null;
    this.storageMode = 'read-write'; // 'read-write' | 'read-only-future' | 'corrupt'
    this.corruptQuarantinePath = '';
    this.detectedUserVersion = DB_USER_VERSION;
    this._open();
  }

  _ensureDirs() {
    if (this.dbPath !== ':memory:') {
      mkdirSync(dirname(this.dbPath), { recursive: true });
      mkdirSync(this.backupsPath, { recursive: true });
      mkdirSync(this.corruptPath, { recursive: true });
    }
  }

  _quarantineCorruptFile() {
    if (this.dbPath === ':memory:' || !existsSync(this.dbPath)) return '';
    const stamp = this.now().toISOString().replace(/[:.]/g, '-');
    const dest = join(this.corruptPath, `annotations.corrupt.${stamp}.db`);
    mkdirSync(this.corruptPath, { recursive: true });
    renameSync(this.dbPath, dest);
    for (const suffix of ['-wal', '-shm']) {
      const side = `${this.dbPath}${suffix}`;
      if (existsSync(side)) {
        try {
          renameSync(side, `${dest}${suffix}`);
        } catch {
          // Best-effort sidecar move
        }
      }
    }
    return dest;
  }

  _open() {
    this._ensureDirs();
    let db = null;
    const existed = this.dbPath !== ':memory:' && existsSync(this.dbPath);

    try {
      db = new DatabaseSync(this.dbPath);
      if (existed && !quickCheckDb(db)) {
        throw new Error('SQLite quick_check failed');
      }
    } catch {
      try { db?.close(); } catch {}
      this.corruptQuarantinePath = this._quarantineCorruptFile();
      this.storageMode = 'corrupt';
      this.db = null;
      return;
    }

    const uvRow = db.prepare('PRAGMA user_version').get();
    const userVersion = Number(uvRow?.user_version ?? 0);
    this.detectedUserVersion = userVersion;

    if (userVersion > DB_USER_VERSION) {
      db.close();
      this.db = new DatabaseSync(this.dbPath, { readOnly: true });
      this.storageMode = 'read-only-future';
      return;
    }

    if (this.dbPath !== ':memory:') {
      db.exec('PRAGMA journal_mode = WAL;');
    }
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA temp_store = MEMORY;');

    if (userVersion > 0 && userVersion < DB_USER_VERSION && this.dbPath !== ':memory:') {
      this.db = db;
      this.createSnapshot(`pre-migrate-v${userVersion}`);
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(SCHEMA_DDL);
      db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('revision', '0')").run();
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('plugin_version', ?)").run(PLUGIN_VERSION);
      const defaults = createDefaultSettings(this.platform);
      db.prepare('INSERT OR IGNORE INTO settings (id, payload_json, updated_at) VALUES (1, ?, ?)').run(
        JSON.stringify(defaults),
        this.now().toISOString()
      );
      if (userVersion < DB_USER_VERSION) {
        db.exec(`PRAGMA user_version = ${DB_USER_VERSION};`);
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      db.close();
      throw err;
    }

    this.db = db;
    this.storageMode = 'read-write';
  }

  close() {
    if (this.db) {
      try { this.db.close(); } catch {}
      this.db = null;
    }
  }

  _requireReadable() {
    if (this.storageMode === 'corrupt' || !this.db) {
      throw new StoreError(
        ERROR_CODES.STORAGE_READ_ONLY,
        'Database is quarantined due to corruption. Restore from backups/ or JSON backup.',
        { status: 503, details: { storageMode: this.storageMode, corruptPath: this.corruptQuarantinePath } }
      );
    }
  }

  _requireWritable() {
    this._requireReadable();
    if (this.storageMode !== 'read-write') {
      throw new StoreError(
        ERROR_CODES.STORAGE_READ_ONLY,
        'Database is opened in read-only safe mode because its schema version is newer than this plugin.',
        { status: 423, details: { storageMode: this.storageMode, detectedUserVersion: this.detectedUserVersion } }
      );
    }
  }

  getRevision() {
    if (!this.db) return 0;
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'revision'").get();
    return Number.parseInt(row?.value || '0', 10) || 0;
  }

  _bumpRevisionInTx() {
    const next = this.getRevision() + 1;
    this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('revision', ?)").run(String(next));
    return next;
  }

  _withWriteTx(fn, { expectedRevision } = {}) {
    this._requireWritable();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (expectedRevision !== undefined && expectedRevision !== null) {
        const current = this.getRevision();
        if (current !== expectedRevision) {
          throw new StoreError(
            ERROR_CODES.REVISION_CONFLICT,
            `Expected revision ${expectedRevision}, got ${current}`,
            { status: 409, retryable: true, details: { currentRevision: current, expectedRevision } }
          );
        }
      }
      const res = fn();
      this.db.exec('COMMIT');
      return res;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  createSnapshot(label = 'snapshot') {
    this._requireReadable();
    if (this.dbPath === ':memory:') return '';
    if (!quickCheckDb(this.db)) {
      throw new StoreError(ERROR_CODES.INTERNAL_ERROR, 'Refusing to snapshot a database that failed quick_check', {
        status: 500
      });
    }
    mkdirSync(this.backupsPath, { recursive: true });
    const safeLabel = String(label).replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 32) || 'snapshot';
    const stamp = this.now().toISOString().replace(/[:.]/g, '-');
    const tmpDest = join(this.backupsPath, `.${safeLabel}-${stamp}-${randomBytes(4).toString('hex')}.tmp.db`);
    const finalDest = join(this.backupsPath, `${safeLabel}-${stamp}.db`);

    try {
      this.db.exec(`VACUUM INTO ${sqlStringLiteral(tmpDest)}`);
      const checkDb = new DatabaseSync(tmpDest, { readOnly: true });
      let ok = false;
      try {
        ok = quickCheckDb(checkDb);
      } finally {
        checkDb.close();
      }
      if (!ok) {
        throw new Error('Snapshot verification failed');
      }
      renameSync(tmpDest, finalDest);
      this._pruneSnapshots();
      return finalDest;
    } catch (err) {
      try { rmSync(tmpDest, { force: true }); } catch {}
      throw err;
    }
  }

  _pruneSnapshots() {
    if (!existsSync(this.backupsPath)) return;
    const files = readdirSync(this.backupsPath)
      .filter(name => name.endsWith('.db') && !name.startsWith('.'))
      .map(name => {
        const full = join(this.backupsPath, name);
        let mtime = 0;
        try { mtime = statSync(full).mtimeMs; } catch {}
        return { name, full, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);

    for (const stale of files.slice(this.maxBackups)) {
      try { rmSync(stale.full, { force: true }); } catch {}
    }
  }

  _purgeExpiredSoftDeletesInTx() {
    const cutoff = new Date(this.now().getTime() - (UNDO_WINDOW_MS + 60_000)).toISOString();
    this.db.prepare('DELETE FROM annotations WHERE deleted_at IS NOT NULL AND deleted_at < ?').run(cutoff);
    const idempCutoff = new Date(this.now().getTime() - 15 * 60_000).toISOString();
    this.db.prepare('DELETE FROM idempotency_keys WHERE created_at < ?').run(idempCutoff);
  }

  _findOverlapsInTx({ scopeId, conversationId, role, messageKey, messageFingerprint, projectionVersion, startOffset, endOffset, excludeId = '' }) {
    const rows = this.db
      .prepare(`
        SELECT id, start_offset, end_offset
        FROM annotations
        WHERE deleted_at IS NULL
          AND kind = 'highlight'
          AND scope_id = ?
          AND conversation_id = ?
          AND anchor_role = ?
          AND (message_key = ? OR (message_fingerprint = ? AND projection_version = ?))
          AND start_offset < ?
          AND end_offset > ?
          AND id != ?
        ORDER BY start_offset ASC
      `)
      .all(scopeId, conversationId, role, messageKey, messageFingerprint, projectionVersion, endOffset, startOffset, excludeId);
    return rows.map(r => r.id);
  }

  upsertConversation({ scopeId = 'local', conversationId, title = '', sidebarTitles = [] }) {
    const sId = validateScopeId(scopeId);
    const cId = conversationId === null ? null : validateConversationId(conversationId);
    const cleanTitle = validateTitle(title);
    const ts = this.now().toISOString();
    const titles = new Map();
    for (const entry of sidebarTitles) {
      const id = validateConversationId(entry.conversationId);
      const name = validateTitle(entry.title);
      if (id !== cId && name) titles.set(id, name);
    }
    if (cId && cleanTitle) titles.set(cId, cleanTitle);

    const changedIds = [];
    const revision = this._withWriteTx(() => {
      // Only the active conversation was visited. Sidebar rows must not create
      // conversations or change their last_seen_at timestamps.
      if (cId) {
        this.db.prepare(`
          INSERT INTO conversations (scope_id, conversation_id, title, last_seen_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(scope_id, conversation_id) DO UPDATE SET last_seen_at = excluded.last_seen_at
        `).run(sId, cId, cleanTitle, ts);
      }
      const rename = this.db.prepare(`
        UPDATE conversations SET title = ?
        WHERE scope_id = ? AND conversation_id = ? AND title <> ?
      `);
      for (const [id, name] of titles) {
        if (rename.run(name, sId, id, name).changes) changedIds.push(id);
      }
      return changedIds.length ? this._bumpRevisionInTx() : this.getRevision();
    });
    if (changedIds.length) {
      this.emit('change', { type: 'conversation-renamed', scopeId: sId, conversationIds: changedIds, revision });
    }
    return { scopeId: sId, conversationId: cId, title: cleanTitle, revision };
  }

  createAnnotation(rawInput, { idempotencyKey = '', expectedRevision } = {}) {
    let input;
    try {
      input = validateCreateAnnotationInput(rawInput);
    } catch (err) {
      if (err instanceof SchemaError) {
        throw new StoreError(ERROR_CODES.VALIDATION_ERROR, err.message, { status: 400, details: err.details });
      }
      throw err;
    }

    const result = this._withWriteTx(() => {
      this._purgeExpiredSoftDeletesInTx();

      if (idempotencyKey) {
        const cached = this.db.prepare('SELECT result_json FROM idempotency_keys WHERE key = ?').get(idempotencyKey);
        if (cached) {
          return { ...JSON.parse(cached.result_json), deduplicated: true };
        }
      }

      const countRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM annotations WHERE deleted_at IS NULL').get();
      if ((countRow?.cnt || 0) >= MAX_ACTIVE_ITEMS) {
        throw new StoreError(ERROR_CODES.LIMIT_EXCEEDED, `Active annotation limit (${MAX_ACTIVE_ITEMS}) reached`, {
          status: 400
        });
      }

      const msg = input.anchor.message;
      if (input.kind === 'highlight') {
        const conflictingIds = this._findOverlapsInTx({
          scopeId: input.scopeId,
          conversationId: input.conversationId,
          role: msg.role,
          messageKey: msg.messageKey,
          messageFingerprint: msg.messageFingerprint,
          projectionVersion: msg.projectionVersion,
          startOffset: input.anchor.startOffset,
          endOffset: input.anchor.endOffset
        });
        if (conflictingIds.length > 0) {
          throw new StoreError(ERROR_CODES.OVERLAP, 'Highlight overlaps with existing annotation(s)', {
            status: 409,
            details: { conflictingIds }
          });
        }
      } else {
        const existingBm = this.db
          .prepare(`
            SELECT id FROM annotations
            WHERE deleted_at IS NULL AND kind = 'bookmark'
              AND scope_id = ? AND conversation_id = ? AND message_key = ?
          `)
          .get(input.scopeId, input.conversationId, msg.messageKey);
        if (existingBm) {
          throw new StoreError(ERROR_CODES.BOOKMARK_EXISTS, 'Bookmark already exists for this message', {
            status: 409,
            details: { existingId: existingBm.id }
          });
        }
      }

      const ts = this.now().toISOString();
      const id = input.id || generateAnnotationId();

      this.db
        .prepare(`
          INSERT INTO conversations (scope_id, conversation_id, title, last_seen_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(scope_id, conversation_id) DO UPDATE SET
            title = CASE WHEN excluded.title != '' THEN excluded.title ELSE conversations.title END,
            last_seen_at = excluded.last_seen_at
        `)
        .run(input.scopeId, input.conversationId, input.conversationTitle || '', ts);

      const startOffset = input.kind === 'highlight' ? input.anchor.startOffset : null;
      const endOffset = input.kind === 'highlight' ? input.anchor.endOffset : null;

      this.db
        .prepare(`
          INSERT INTO annotations (
            id, scope_id, conversation_id, kind, color, note, tags_json,
            anchor_type, anchor_role, message_key, message_index, message_fingerprint,
            projection_version, start_offset, end_offset, anchor_json,
            item_version, created_at, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL)
        `)
        .run(
          id,
          input.scopeId,
          input.conversationId,
          input.kind,
          input.color,
          input.note,
          JSON.stringify(input.tags),
          input.anchor.type,
          msg.role,
          msg.messageKey,
          msg.messageIndex,
          msg.messageFingerprint,
          msg.projectionVersion,
          startOffset,
          endOffset,
          JSON.stringify(input.anchor),
          ts,
          ts
        );

      const revision = this._bumpRevisionInTx();
      const item = rowToAnnotation(this.db.prepare('SELECT * FROM annotations WHERE id = ?').get(id));
      const payload = { item, revision };

      if (idempotencyKey) {
        this.db
          .prepare('INSERT OR REPLACE INTO idempotency_keys (key, result_json, created_at) VALUES (?, ?, ?)')
          .run(idempotencyKey, JSON.stringify(payload), ts);
      }
      return payload;
    }, { expectedRevision });

    if (!result.deduplicated) {
      this.emit('change', {
        type: 'created',
        revision: result.revision,
        itemId: result.item.id,
        scopeId: result.item.scopeId,
        conversationId: result.item.conversationId
      });
    }
    return result;
  }

  getAnnotation(id) {
    this._requireReadable();
    const cleanId = validateAnnotationId(id);
    const row = this.db.prepare('SELECT * FROM annotations WHERE id = ? AND deleted_at IS NULL').get(cleanId);
    return rowToAnnotation(row);
  }

  updateAnnotation(id, rawPatch, { expectedItemVersion, expectedRevision } = {}) {
    let cleanId;
    let patch;
    try {
      cleanId = validateAnnotationId(id);
      patch = validateUpdateAnnotationInput(rawPatch);
    } catch (err) {
      if (err instanceof SchemaError) {
        throw new StoreError(ERROR_CODES.VALIDATION_ERROR, err.message, { status: 400 });
      }
      throw err;
    }

    const result = this._withWriteTx(() => {
      const existing = this.db.prepare('SELECT * FROM annotations WHERE id = ? AND deleted_at IS NULL').get(cleanId);
      if (!existing) {
        throw new StoreError(ERROR_CODES.NOT_FOUND, 'Annotation not found', { status: 404 });
      }
      if (expectedItemVersion !== undefined && expectedItemVersion !== null && existing.item_version !== expectedItemVersion) {
        throw new StoreError(
          ERROR_CODES.REVISION_CONFLICT,
          `Item version mismatch: expected ${expectedItemVersion}, got ${existing.item_version}`,
          { status: 409, retryable: true, details: { currentItemVersion: existing.item_version } }
        );
      }

      const nextColor = patch.color ?? existing.color;
      const nextNote = patch.note ?? existing.note;
      const nextTagsJson = patch.tags ? JSON.stringify(patch.tags) : existing.tags_json;
      const ts = this.now().toISOString();

      this.db
        .prepare(`
          UPDATE annotations
          SET color = ?, note = ?, tags_json = ?, item_version = item_version + 1, updated_at = ?
          WHERE id = ?
        `)
        .run(nextColor, nextNote, nextTagsJson, ts, cleanId);

      const revision = this._bumpRevisionInTx();
      const item = rowToAnnotation(this.db.prepare('SELECT * FROM annotations WHERE id = ?').get(cleanId));
      return { item, revision };
    }, { expectedRevision });

    this.emit('change', {
      type: 'updated',
      revision: result.revision,
      itemId: result.item.id,
      scopeId: result.item.scopeId,
      conversationId: result.item.conversationId
    });
    return result;
  }

  deleteAnnotation(id, { expectedItemVersion, expectedRevision } = {}) {
    let cleanId;
    try {
      cleanId = validateAnnotationId(id);
    } catch (err) {
      throw new StoreError(ERROR_CODES.VALIDATION_ERROR, err.message, { status: 400 });
    }

    const result = this._withWriteTx(() => {
      const existing = this.db.prepare('SELECT * FROM annotations WHERE id = ? AND deleted_at IS NULL').get(cleanId);
      if (!existing) {
        throw new StoreError(ERROR_CODES.NOT_FOUND, 'Annotation not found', { status: 404 });
      }
      if (expectedItemVersion !== undefined && expectedItemVersion !== null && existing.item_version !== expectedItemVersion) {
        throw new StoreError(ERROR_CODES.REVISION_CONFLICT, 'Item version mismatch', {
          status: 409,
          retryable: true,
          details: { currentItemVersion: existing.item_version }
        });
      }
      const nowMs = this.now().getTime();
      const deletedAt = new Date(nowMs).toISOString();
      const undoUntil = new Date(nowMs + UNDO_WINDOW_MS).toISOString();

      this.db
        .prepare('UPDATE annotations SET deleted_at = ?, updated_at = ?, item_version = item_version + 1 WHERE id = ?')
        .run(deletedAt, deletedAt, cleanId);
      const revision = this._bumpRevisionInTx();
      return {
        id: cleanId,
        scopeId: existing.scope_id,
        conversationId: existing.conversation_id,
        deletedAt,
        undoUntil,
        revision
      };
    }, { expectedRevision });

    this.emit('change', {
      type: 'deleted',
      revision: result.revision,
      itemId: result.id,
      scopeId: result.scopeId,
      conversationId: result.conversationId
    });
    return result;
  }

  restoreAnnotation(id) {
    let cleanId;
    try {
      cleanId = validateAnnotationId(id);
    } catch (err) {
      throw new StoreError(ERROR_CODES.VALIDATION_ERROR, err.message, { status: 400 });
    }

    const result = this._withWriteTx(() => {
      const existing = this.db.prepare('SELECT * FROM annotations WHERE id = ?').get(cleanId);
      if (!existing || !existing.deleted_at) {
        throw new StoreError(ERROR_CODES.NOT_FOUND, 'Deleted annotation not found or already restored', { status: 404 });
      }
      const deletedMs = Date.parse(existing.deleted_at);
      if (Number.isFinite(deletedMs) && this.now().getTime() - deletedMs > UNDO_WINDOW_MS + 2000) {
        throw new StoreError(ERROR_CODES.NOT_FOUND, 'Undo window has expired', { status: 410 });
      }

      let conflictIds = [];
      if (existing.kind === 'bookmark') {
        const bm = this.db
          .prepare(`
            SELECT id FROM annotations
            WHERE deleted_at IS NULL AND kind = 'bookmark'
              AND scope_id = ? AND conversation_id = ? AND message_key = ?
          `)
          .get(existing.scope_id, existing.conversation_id, existing.message_key);
        if (bm) {
          throw new StoreError(ERROR_CODES.BOOKMARK_EXISTS, 'Another active bookmark exists on this message', {
            status: 409,
            details: { existingId: bm.id }
          });
        }
      } else {
        conflictIds = this._findOverlapsInTx({
          scopeId: existing.scope_id,
          conversationId: existing.conversation_id,
          role: existing.anchor_role,
          messageKey: existing.message_key,
          messageFingerprint: existing.message_fingerprint,
          projectionVersion: existing.projection_version,
          startOffset: existing.start_offset,
          endOffset: existing.end_offset,
          excludeId: cleanId
        });
      }

      const ts = this.now().toISOString();
      this.db
        .prepare('UPDATE annotations SET deleted_at = NULL, updated_at = ?, item_version = item_version + 1 WHERE id = ?')
        .run(ts, cleanId);
      const revision = this._bumpRevisionInTx();
      const item = rowToAnnotation(this.db.prepare('SELECT * FROM annotations WHERE id = ?').get(cleanId));
      return { item, conflictIds, revision };
    });

    this.emit('change', {
      type: 'restored',
      revision: result.revision,
      itemId: result.item.id,
      scopeId: result.item.scopeId,
      conversationId: result.item.conversationId
    });
    return result;
  }

  queryAnnotations({
    scopeId = '',
    conversationId = '',
    color = '',
    kind = '',
    tag = '',
    q = '',
    hasNote = null,
    limit = 500,
    offset = 0
  } = {}) {
    if (this.storageMode === 'corrupt' || !this.db) {
      return { items: [], total: 0, revision: 0 };
    }

    const where = ['a.deleted_at IS NULL'];
    const params = [];
    if (scopeId) {
      where.push('a.scope_id = ?');
      params.push(scopeId);
    }
    if (conversationId) {
      where.push('a.conversation_id = ?');
      params.push(conversationId);
    }
    if (color) {
      where.push('a.color = ?');
      params.push(color);
    }
    if (kind) {
      where.push('a.kind = ?');
      params.push(kind);
    }
    if (hasNote === true) {
      where.push("TRIM(a.note) != ''");
    } else if (hasNote === false) {
      where.push("TRIM(a.note) = ''");
    }

    const orderBy = conversationId
      ? 'a.message_index ASC, COALESCE(a.start_offset, -1) ASC, a.created_at ASC'
      : 'a.updated_at DESC';

    const rows = this.db
      .prepare(`
        SELECT a.*, c.title AS conversation_title
        FROM annotations a
        LEFT JOIN conversations c
          ON c.scope_id = a.scope_id AND c.conversation_id = a.conversation_id
        WHERE ${where.join(' AND ')}
        ORDER BY ${orderBy}
      `)
      .all(...params);

    const needle = typeof q === 'string' ? q.trim().toLowerCase() : '';
    const filterTag = typeof tag === 'string' ? tag.trim() : '';

    const filtered = [];
    for (const row of rows) {
      const item = rowToAnnotation(row);
      if (filterTag && !item.tags.includes(filterTag)) continue;
      if (needle) {
        const textBlob = [
          row.conversation_title || '',
          item.note,
          item.tags.join(' '),
          item.anchor.type === 'text' ? item.anchor.quote : item.anchor.excerpt
        ]
          .join('\n')
          .toLowerCase();
        if (!textBlob.includes(needle)) continue;
      }
      filtered.push(item);
    }

    const safeOffset = Math.max(0, Number.isSafeInteger(offset) ? offset : 0);
    const safeLimit = Math.max(1, Math.min(2000, Number.isSafeInteger(limit) ? limit : 500));
    return {
      items: filtered.slice(safeOffset, safeOffset + safeLimit),
      total: filtered.length,
      revision: this.getRevision()
    };
  }

  listConversations() {
    if (this.storageMode === 'corrupt' || !this.db) return [];
    const rows = this.db
      .prepare(`
        SELECT
          c.scope_id,
          c.conversation_id,
          c.title,
          c.last_seen_at,
          COUNT(a.id) AS count,
          MAX(a.updated_at) AS latest_annotation_at
        FROM conversations c
        LEFT JOIN annotations a
          ON a.scope_id = c.scope_id
          AND a.conversation_id = c.conversation_id
          AND a.deleted_at IS NULL
        GROUP BY c.scope_id, c.conversation_id
        HAVING count > 0
        ORDER BY COALESCE(latest_annotation_at, c.last_seen_at) DESC
      `)
      .all();

    return rows.map(r => ({
      scopeId: r.scope_id,
      conversationId: r.conversation_id,
      title: r.title || r.conversation_id,
      lastSeenAt: r.last_seen_at,
      count: r.count,
      latestAnnotationAt: r.latest_annotation_at || r.last_seen_at
    }));
  }

  getSettings() {
    if (this.storageMode === 'corrupt' || !this.db) {
      return createDefaultSettings(this.platform);
    }
    const row = this.db.prepare('SELECT payload_json FROM settings WHERE id = 1').get();
    if (!row) return createDefaultSettings(this.platform);
    try {
      return validateSettingsPatch(JSON.parse(row.payload_json), createDefaultSettings(this.platform));
    } catch {
      return createDefaultSettings(this.platform);
    }
  }

  updateSettings(rawPatch) {
    let next;
    try {
      next = validateSettingsPatch(rawPatch, this.getSettings());
    } catch (err) {
      if (err instanceof SchemaError) {
        throw new StoreError(ERROR_CODES.VALIDATION_ERROR, err.message, { status: 400 });
      }
      throw err;
    }

    const result = this._withWriteTx(() => {
      const ts = this.now().toISOString();
      this.db
        .prepare('INSERT OR REPLACE INTO settings (id, payload_json, updated_at) VALUES (1, ?, ?)')
        .run(JSON.stringify(next), ts);
      const revision = this._bumpRevisionInTx();
      return { settings: next, revision };
    });

    this.emit('change', { type: 'settings', revision: result.revision });
    return result;
  }

  getStateSummary() {
    const conversations = this.listConversations();
    const totalItems = conversations.reduce((sum, c) => sum + c.count, 0);
    return {
      storageMode: this.storageMode,
      corruptQuarantinePath: this.corruptQuarantinePath,
      revision: this.getRevision(),
      conversations,
      settings: this.getSettings(),
      totalItems
    };
  }
}
