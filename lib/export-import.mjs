import {
  ERROR_CODES,
  MAX_IMPORT_BYTES,
  PLUGIN_VERSION,
  SCHEMA_VERSION
} from './shared/constants.mjs';
import { getMessages } from './i18n.mjs';
import {
  SchemaError,
  isPlainObject,
  validateBackupItem,
  validateConversationId,
  validateScopeId,
  validateSettingsPatch,
  validateTitle
} from './schema.mjs';
import { StoreError, generateAnnotationId } from './store.mjs';

function normalizeLf(str) {
  return String(str ?? '').replace(/\r\n?/g, '\n');
}

export function dynamicBacktickFence(content, minLen = 3) {
  let maxRun = 0;
  let cur = 0;
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '`') {
      cur++;
      if (cur > maxRun) maxRun = cur;
    } else {
      cur = 0;
    }
  }
  return '`'.repeat(Math.max(minLen, maxRun + 1));
}

export function wrapInlineCode(text) {
  const s = String(text ?? '');
  const ticks = dynamicBacktickFence(s, 1);
  const needsPad = s.startsWith('`') || s.endsWith('`') || (s.startsWith(' ') && s.endsWith(' ') && s.trim().length > 0);
  return needsPad ? `${ticks} ${s} ${ticks}` : `${ticks}${s}${ticks}`;
}

export function escapeMarkdownHeading(text) {
  return normalizeLf(text)
    .replace(/\n+/g, ' ')
    .replace(/([\\`*_{}[\]()#+\-!<>|])/g, '\\$1')
    .trim();
}

export function neutralizeMarkdownBody(text) {
  const lf = normalizeLf(text);
  // Neutralize raw HTML angle brackets and external image / Obsidian embed syntax
  return lf
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/!\[\[/g, '\\![[')
    .replace(/!\[/g, '\\![');
}

export function formatMarkdownBlockquote(text) {
  const safe = neutralizeMarkdownBody(text);
  const lines = safe.split('\n');
  // If content contains code fences, preserve safely inside a quoted dynamic fence
  if (/^`{3,}/m.test(safe)) {
    const fence = dynamicBacktickFence(safe, 3);
    return [`> ${fence}text`, ...lines.map(line => (line ? `> ${line}` : '>')), `> ${fence}`].join('\n');
  }
  return lines.map(line => (line ? `> ${line}` : '>')).join('\n');
}

export function formatTimestampReadable(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso || '');
  const pad = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export function exportMarkdown(store, { scopeId = '', conversationId = '', lang = 'zh-CN', now = new Date() } = {}) {
  const t = getMessages(lang);
  const isZh = lang === 'zh-CN';
  const query = store.queryAnnotations({
    scopeId,
    conversationId,
    limit: 2000
  });
  const convMap = new Map(
    store.listConversations().map(c => [`${c.scopeId}::${c.conversationId}`, c])
  );

  const grouped = new Map();
  for (const item of query.items) {
    const key = `${item.scopeId}::${item.conversationId}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(item);
  }

  for (const items of grouped.values()) {
    items.sort((a, b) => {
      const ma = a.anchor.message.messageIndex - b.anchor.message.messageIndex;
      if (ma !== 0) return ma;
      const sa = a.anchor.type === 'text' ? a.anchor.startOffset : -1;
      const sb = b.anchor.type === 'text' ? b.anchor.startOffset : -1;
      if (sa !== sb) return sa - sb;
      return a.createdAt.localeCompare(b.createdAt);
    });
  }

  const lines = [];
  lines.push(isZh ? '# Antigravity 阅读批注笔记' : '# Antigravity Reading Annotations');
  lines.push('');
  lines.push(
    isZh
      ? `> 导出时间：${formatTimestampReadable(now.toISOString())} UTC  |  共 ${query.items.length} 条批注`
      : `> Exported: ${formatTimestampReadable(now.toISOString())} UTC  |  Total: ${query.items.length} annotations`
  );
  lines.push('');

  for (const [key, items] of grouped.entries()) {
    const conv = convMap.get(key);
    const title = escapeMarkdownHeading(conv?.title || items[0].conversationId);
    lines.push(`## ${title}`);
    lines.push(
      isZh
        ? `- 作用域：${wrapInlineCode(items[0].scopeId)}  |  会话 ID：${wrapInlineCode(items[0].conversationId)}`
        : `- Scope: ${wrapInlineCode(items[0].scopeId)}  |  Conversation ID: ${wrapInlineCode(items[0].conversationId)}`
    );
    lines.push('');

    items.forEach((item, idx) => {
      const colorLabel = t.colors[item.color] || item.color;
      const roleLabel = t.roles[item.anchor.message.role] || item.anchor.message.role;
      const kindTag = item.kind === 'bookmark' ? (isZh ? ' · 整条书签' : ' · Bookmark') : '';
      lines.push(`### ${idx + 1}. [${colorLabel}${kindTag} · ${roleLabel}] ${formatTimestampReadable(item.createdAt)}`);
      const excerpt = item.anchor.type === 'text' ? item.anchor.quote : item.anchor.excerpt;
      if (excerpt) {
        lines.push(formatMarkdownBlockquote(excerpt));
        lines.push('');
      }
      if (item.note.trim()) {
        const noteLabel = item.kind === 'bookmark'
          ? (isZh ? '**备忘**' : '**Memo**')
          : (isZh ? '**批注**' : '**Note**');
        lines.push(`${noteLabel}：${neutralizeMarkdownBody(item.note)}`);
        lines.push('');
      }
      if (item.tags.length > 0) {
        const tagLabel = isZh ? '**标签**：' : '**Tags**: ';
        lines.push(`${tagLabel}${item.tags.map(tag => wrapInlineCode(`#${tag}`)).join(' ')}`);
        lines.push('');
      }
      if (idx < items.length - 1) {
        lines.push('---');
        lines.push('');
      }
    });
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

export function exportJsonBackup(
  store,
  { scope = 'all', scopeId = 'local', conversationId = '', includeSettings = false, now = new Date() } = {}
) {
  const isConvScope = scope === 'conversation';
  const cleanScopeId = isConvScope ? validateScopeId(scopeId) : '';
  const cleanConvId = isConvScope ? validateConversationId(conversationId) : '';

  const allConversations = store.listConversations().filter(c =>
    !isConvScope || (c.scopeId === cleanScopeId && c.conversationId === cleanConvId)
  );
  const { items } = store.queryAnnotations({
    scopeId: cleanScopeId,
    conversationId: cleanConvId,
    limit: 100_000
  });

  const payload = {
    schemaVersion: SCHEMA_VERSION,
    revision: store.getRevision(),
    exportedAt: now.toISOString(),
    pluginVersion: PLUGIN_VERSION,
    scope: isConvScope ? 'conversation' : 'all',
    ...(isConvScope ? { targetScopeId: cleanScopeId, targetConversationId: cleanConvId } : {}),
    includeSettings: Boolean(includeSettings),
    conversations: allConversations.map(c => ({
      scopeId: c.scopeId,
      conversationId: c.conversationId,
      title: c.title,
      lastSeenAt: c.lastSeenAt
    })),
    items
  };

  if (includeSettings) {
    payload.settings = store.getSettings();
  }
  return payload;
}

function itemsLogicallyEqual(a, b) {
  return (
    a.scopeId === b.scopeId &&
    a.conversationId === b.conversationId &&
    a.kind === b.kind &&
    a.color === b.color &&
    a.note === b.note &&
    JSON.stringify(a.tags) === JSON.stringify(b.tags) &&
    JSON.stringify(a.anchor) === JSON.stringify(b.anchor)
  );
}

export function importJsonBackup(store, rawInput, { mode = 'merge', dryRun = false } = {}) {
  if (!['merge', 'replace'].includes(mode)) {
    throw new StoreError(ERROR_CODES.VALIDATION_ERROR, 'Import mode must be "merge" or "replace"', { status: 400 });
  }

  let payload;
  if (typeof rawInput === 'string') {
    if (Buffer.byteLength(rawInput, 'utf8') > MAX_IMPORT_BYTES) {
      throw new StoreError(ERROR_CODES.PAYLOAD_TOO_LARGE, `Import payload exceeds ${MAX_IMPORT_BYTES} bytes`, {
        status: 413
      });
    }
    try {
      payload = JSON.parse(rawInput);
    } catch {
      throw new StoreError(ERROR_CODES.VALIDATION_ERROR, 'Invalid JSON syntax', { status: 400 });
    }
  } else {
    const serialized = JSON.stringify(rawInput ?? null);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_IMPORT_BYTES) {
      throw new StoreError(ERROR_CODES.PAYLOAD_TOO_LARGE, `Import payload exceeds ${MAX_IMPORT_BYTES} bytes`, {
        status: 413
      });
    }
    payload = rawInput;
  }

  if (!isPlainObject(payload)) {
    throw new StoreError(ERROR_CODES.VALIDATION_ERROR, 'Backup payload must be a JSON object', { status: 400 });
  }
  if (payload.schemaVersion !== SCHEMA_VERSION) {
    throw new StoreError(
      ERROR_CODES.VALIDATION_ERROR,
      `Unsupported backup schemaVersion: ${String(payload.schemaVersion)}`,
      { status: 400 }
    );
  }
  if (!Array.isArray(payload.items)) {
    throw new StoreError(ERROR_CODES.VALIDATION_ERROR, 'Backup payload must include an items array', { status: 400 });
  }

  const scope = payload.scope === 'conversation' ? 'conversation' : 'all';
  let targetScopeId = '';
  let targetConversationId = '';
  if (scope === 'conversation') {
    try {
      targetScopeId = validateScopeId(payload.targetScopeId ?? payload.conversations?.[0]?.scopeId ?? 'local');
      targetConversationId = validateConversationId(
        payload.targetConversationId ?? payload.conversations?.[0]?.conversationId
      );
    } catch (err) {
      throw new StoreError(ERROR_CODES.VALIDATION_ERROR, `Invalid conversation backup scope: ${err.message}`, {
        status: 400
      });
    }
  }

  // Validate conversations map
  const convTitles = new Map();
  if (Array.isArray(payload.conversations)) {
    for (const c of payload.conversations) {
      if (!isPlainObject(c)) continue;
      try {
        const sId = validateScopeId(c.scopeId ?? 'local');
        const cId = validateConversationId(c.conversationId);
        convTitles.set(`${sId}::${cId}`, validateTitle(c.title));
      } catch {
        // Ignore malformed optional metadata in merge; items carry authoritative scope/conv
      }
    }
  }

  // Validate every item
  const validItems = [];
  const skipped = [];
  const seenIdsInBatch = new Set();

  for (let i = 0; i < payload.items.length; i++) {
    try {
      const item = validateBackupItem(payload.items[i]);
      if (scope === 'conversation' && (item.scopeId !== targetScopeId || item.conversationId !== targetConversationId)) {
        throw new SchemaError('Item falls outside declared conversation backup scope');
      }
      if (seenIdsInBatch.has(item.id)) {
        throw new SchemaError(`Duplicate id in backup payload: ${item.id}`);
      }
      seenIdsInBatch.add(item.id);
      validItems.push(item);
    } catch (err) {
      skipped.push({ index: i, id: payload.items[i]?.id || '', reason: err.message });
    }
  }

  // In replace mode, ANY invalid item aborts the entire batch
  if (mode === 'replace' && skipped.length > 0) {
    throw new StoreError(
      ERROR_CODES.VALIDATION_ERROR,
      `Replace import rejected: ${skipped.length} invalid item(s) detected`,
      { status: 400, details: { skipped } }
    );
  }

  let validatedSettings = null;
  if (payload.includeSettings && payload.settings !== undefined) {
    try {
      validatedSettings = validateSettingsPatch(payload.settings, store.getSettings());
    } catch (err) {
      if (mode === 'replace') {
        throw new StoreError(ERROR_CODES.VALIDATION_ERROR, `Invalid settings in backup: ${err.message}`, {
          status: 400
        });
      }
      skipped.push({ index: -1, id: 'settings', reason: err.message });
    }
  }

  const report = {
    ok: true,
    dryRun: Boolean(dryRun),
    mode,
    scope,
    ...(scope === 'conversation' ? { targetScopeId, targetConversationId } : {}),
    imported: 0,
    skippedCount: skipped.length,
    skipped,
    conflicts: [],
    settingsApplied: false,
    revision: store.getRevision()
  };

  // Dry-run simulation (read-only)
  if (dryRun) {
    const existingAll = store.queryAnnotations({
      scopeId: scope === 'conversation' ? targetScopeId : '',
      conversationId: scope === 'conversation' ? targetConversationId : '',
      limit: 100_000
    }).items;
    const existingById = new Map(existingAll.map(it => [it.id, it]));

    if (mode === 'replace') {
      report.imported = validItems.length;
      report.willRemove = existingAll.length;
      report.settingsApplied = Boolean(validatedSettings);
      return report;
    }

    for (const item of validItems) {
      const existing = existingById.get(item.id);
      if (existing) {
        if (itemsLogicallyEqual(existing, item)) {
          report.skippedCount++;
          report.skipped.push({ id: item.id, reason: 'identical' });
        } else if (existing.scopeId !== item.scopeId || existing.conversationId !== item.conversationId) {
          report.conflicts.push({ id: item.id, type: 'id-identity-mismatch' });
        } else {
          report.conflicts.push({ id: item.id, type: 'id-content-diverged-copy-created' });
          report.imported++;
        }
      } else {
        report.imported++;
      }
    }
    report.settingsApplied = Boolean(validatedSettings);
    return report;
  }

  // Create verified SQLite snapshot BEFORE destructive or bulk mutation
  store._requireWritable();
  if (store.dbPath !== ':memory:') {
    store.createSnapshot(`pre-import-${mode}`);
  }

  const revision = store._withWriteTx(() => {
    const ts = store.now().toISOString();

    if (mode === 'replace') {
      if (scope === 'conversation') {
        store.db
          .prepare('DELETE FROM annotations WHERE scope_id = ? AND conversation_id = ?')
          .run(targetScopeId, targetConversationId);
      } else {
        store.db.prepare('DELETE FROM annotations').run();
        store.db.prepare('DELETE FROM conversations').run();
      }
    }

    for (const item of validItems) {
      const convKey = `${item.scopeId}::${item.conversationId}`;
      const convTitle = convTitles.get(convKey) || '';

      let insertId = item.id;

      if (mode === 'merge') {
        const existingRow = store.db.prepare('SELECT * FROM annotations WHERE id = ?').get(item.id);
        if (existingRow && !existingRow.deleted_at) {
          const existing = {
            scopeId: existingRow.scope_id,
            conversationId: existingRow.conversation_id,
            kind: existingRow.kind,
            color: existingRow.color,
            note: existingRow.note,
            tags: JSON.parse(existingRow.tags_json || '[]'),
            anchor: JSON.parse(existingRow.anchor_json)
          };
          if (itemsLogicallyEqual(existing, item)) {
            report.skippedCount++;
            report.skipped.push({ id: item.id, reason: 'identical' });
            continue;
          }
          if (existing.scopeId !== item.scopeId || existing.conversationId !== item.conversationId) {
            report.conflicts.push({ id: item.id, type: 'id-identity-mismatch' });
            continue;
          }
          // Preserve both versions instead of letting clock skew overwrite local notes
          insertId = generateAnnotationId();
          report.conflicts.push({ id: item.id, copyId: insertId, type: 'id-content-diverged-copy-created' });
        } else if (existingRow && existingRow.deleted_at) {
          // Soft-deleted row has same PK; allocate fresh ID cleanly
          insertId = generateAnnotationId();
        }
      }

      const msg = item.anchor.message;

      // Bookmark uniqueness check in merge mode
      if (item.kind === 'bookmark') {
        const existingBm = store.db
          .prepare(`
            SELECT id FROM annotations
            WHERE deleted_at IS NULL AND kind = 'bookmark'
              AND scope_id = ? AND conversation_id = ? AND message_key = ?
          `)
          .get(item.scopeId, item.conversationId, msg.messageKey);
        if (existingBm) {
          report.conflicts.push({ id: item.id, existingId: existingBm.id, type: 'bookmark-exists' });
          continue;
        }
      } else {
        const overlaps = store._findOverlapsInTx({
          scopeId: item.scopeId,
          conversationId: item.conversationId,
          role: msg.role,
          messageKey: msg.messageKey,
          messageFingerprint: msg.messageFingerprint,
          projectionVersion: msg.projectionVersion,
          startOffset: item.anchor.startOffset,
          endOffset: item.anchor.endOffset,
          excludeId: insertId
        });
        if (overlaps.length > 0) {
          // Retain both items per DATA_MODEL §5.1 conflict matrix (never silently delete!)
          report.conflicts.push({ id: insertId, sourceId: item.id, overlappingIds: overlaps, type: 'interval-overlap' });
        }
      }

      store.db
        .prepare(`
          INSERT INTO conversations (scope_id, conversation_id, title, last_seen_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(scope_id, conversation_id) DO UPDATE SET
            title = CASE WHEN excluded.title != '' THEN excluded.title ELSE conversations.title END,
            last_seen_at = excluded.last_seen_at
        `)
        .run(item.scopeId, item.conversationId, convTitle, ts);

      store.db
        .prepare(`
          INSERT INTO annotations (
            id, scope_id, conversation_id, kind, color, note, tags_json,
            anchor_type, anchor_role, message_key, message_index, message_fingerprint,
            projection_version, start_offset, end_offset, anchor_json,
            item_version, created_at, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        `)
        .run(
          insertId,
          item.scopeId,
          item.conversationId,
          item.kind,
          item.color,
          item.note,
          JSON.stringify(item.tags),
          item.anchor.type,
          msg.role,
          msg.messageKey,
          msg.messageIndex,
          msg.messageFingerprint,
          msg.projectionVersion,
          item.kind === 'highlight' ? item.anchor.startOffset : null,
          item.kind === 'highlight' ? item.anchor.endOffset : null,
          JSON.stringify(item.anchor),
          item.itemVersion,
          item.createdAt,
          item.updatedAt
        );

      report.imported++;
    }

    if (validatedSettings) {
      store.db
        .prepare('INSERT OR REPLACE INTO settings (id, payload_json, updated_at) VALUES (1, ?, ?)')
        .run(JSON.stringify(validatedSettings), ts);
      report.settingsApplied = true;
    }

    return store._bumpRevisionInTx();
  });

  report.revision = revision;
  store.emit('change', { type: 'imported', revision, mode, scope });
  return report;
}
