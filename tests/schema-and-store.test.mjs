import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnnotationStore, StoreError } from '../lib/store.mjs';
import { validateCreateAnnotationInput, validateSettingsPatch } from '../lib/schema.mjs';
import { ERROR_CODES, createDefaultSettings } from '../lib/shared/constants.mjs';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'ptmod-ann-store-'));
}

function sampleHighlight(overrides = {}) {
  const quote = overrides.quote ?? '写入前先落盘临时文件，再通过 rename 原子覆盖主文件';
  const startOffset = overrides.startOffset ?? 182;
  const endOffset = overrides.endOffset ?? startOffset + quote.length;
  return {
    scopeId: overrides.scopeId ?? 'local',
    conversationId: overrides.conversationId ?? 'conv-alpha-1',
    conversationTitle: overrides.conversationTitle ?? 'Test Conversation',
    kind: 'highlight',
    color: overrides.color ?? 'amber',
    note: overrides.note ?? 'Private note',
    tags: overrides.tags ?? ['arch', 'todo'],
    anchor: {
      type: 'text',
      message: {
        scopeId: overrides.scopeId ?? 'local',
        conversationId: overrides.conversationId ?? 'conv-alpha-1',
        role: overrides.role ?? 'agent',
        messageKey: overrides.messageKey ?? 'agent:9c3a7e12b4d8f01a',
        messageIndex: overrides.messageIndex ?? 1,
        messageFingerprint: overrides.messageFingerprint ?? '9c3a7e12b4d8f01a',
        projectionVersion: 1
      },
      quote,
      prefix: '为防止写入中断，',
      suffix: '，保留快照。',
      startOffset,
      endOffset
    }
  };
}

function sampleBookmark(overrides = {}) {
  return {
    scopeId: overrides.scopeId ?? 'local',
    conversationId: overrides.conversationId ?? 'conv-alpha-1',
    conversationTitle: 'Test Conversation',
    kind: 'bookmark',
    color: 'sky',
    note: overrides.note ?? 'Whole turn memo',
    tags: ['summary'],
    anchor: {
      type: 'message',
      message: {
        scopeId: overrides.scopeId ?? 'local',
        conversationId: overrides.conversationId ?? 'conv-alpha-1',
        role: 'agent',
        messageKey: overrides.messageKey ?? 'agent:9c3a7e12b4d8f01a',
        messageIndex: 1,
        messageFingerprint: '9c3a7e12b4d8f01a',
        projectionVersion: 1
      },
      excerpt: 'Summary excerpt of this response...'
    }
  };
}

test('schema enforces UTF-16 half-open offset invariant and rejects invalid anchors', () => {
  const valid = validateCreateAnnotationInput(sampleHighlight());
  assert.equal(valid.anchor.endOffset - valid.anchor.startOffset, valid.anchor.quote.length);
  assert.equal(valid.anchor.endOffset, 211);

  const badOffset = sampleHighlight();
  badOffset.anchor.endOffset = 209;
  assert.throws(() => validateCreateAnnotationInput(badOffset), /Offset length mismatch/);

  const badBookmark = sampleBookmark();
  badBookmark.anchor.type = 'text';
  assert.throws(() => validateCreateAnnotationInput(badBookmark), /anchor\.type must be "message"/);

  const settings = validateSettingsPatch(
    { triggerMode: 'hotkey', hotkeys: { highlight: null, annotate: 'Ctrl+Shift+N' } },
    createDefaultSettings('darwin')
  );
  assert.equal(settings.hotkeys.highlight, null);
  assert.equal(settings.hotkeys.annotate, 'Ctrl+Shift+N');
  assert.equal(settings.hotkeys.toggleDrawer, 'Ctrl+Shift+A');
});

test('sort preferences and cross-role positions round-trip without changing legacy anchors', () => {
  const dir = makeTempDir();
  const store = new AnnotationStore({
    dbPath: join(dir, 'annotations.db'),
    backupsPath: join(dir, 'backups'),
    corruptPath: join(dir, 'corrupt')
  });
  try {
    assert.equal(store.getSettings().sortBy, 'createdAt');
    assert.equal(store.getSettings().sortDirection, 'desc');
    store.updateSettings({ sortBy: 'conversation' });
    store.updateSettings({ sortDirection: 'asc' });
    assert.equal(store.getSettings().sortBy, 'conversation');
    assert.equal(store.getSettings().sortDirection, 'asc');
    assert.throws(() => validateSettingsPatch({ sortBy: 'updatedAt' }), /Invalid sortBy/);
    assert.throws(() => validateSettingsPatch({ sortDirection: 'up' }), /Invalid sortDirection/);

    const input = sampleHighlight({ role: 'thinking' });
    assert.equal(validateCreateAnnotationInput(input).anchor.message.conversationIndex, undefined);
    Object.assign(input.anchor.message, { conversationIndex: 5, blockIndex: 0 });
    store.createAnnotation(input);
    assert.deepEqual(store.queryAnnotations().items[0].anchor.message, input.anchor.message);
    input.anchor.message.conversationIndex = -1;
    assert.throws(() => validateCreateAnnotationInput(input), /Invalid conversationIndex/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite store handles CRUD, optimistic locking, idempotency, overlaps, bookmarks, and 8s undo', () => {
  const dir = makeTempDir();
  let fakeNow = Date.parse('2026-12-13T10:00:00.000Z');
  const store = new AnnotationStore({
    dbPath: join(dir, 'annotations.db'),
    backupsPath: join(dir, 'backups'),
    corruptPath: join(dir, 'corrupt'),
    now: () => new Date(fakeNow)
  });

  try {
    // 1. Create with idempotency key
    const r1 = store.createAnnotation(sampleHighlight({ startOffset: 10, quote: 'hello' }), {
      idempotencyKey: 'key-1'
    });
    assert.equal(r1.revision, 1);
    const r1Dup = store.createAnnotation(sampleHighlight({ startOffset: 10, quote: 'hello' }), {
      idempotencyKey: 'key-1'
    });
    assert.equal(r1Dup.deduplicated, true);
    assert.equal(r1Dup.item.id, r1.item.id);

    // 2. Adjacent [15, 20) allowed next to [10, 15)
    const r2 = store.createAnnotation(sampleHighlight({ startOffset: 15, quote: 'world' }));
    assert.equal(r2.revision, 2);

    // 3. Overlapping [12, 18) spans both and returns 409 OVERLAP with both IDs
    assert.throws(
      () => store.createAnnotation(sampleHighlight({ startOffset: 12, quote: 'llowor' })),
      err => {
        assert.ok(err instanceof StoreError);
        assert.equal(err.code, ERROR_CODES.OVERLAP);
        assert.equal(err.status, 409);
        assert.deepEqual(err.details.conflictingIds, [r1.item.id, r2.item.id]);
        return true;
      }
    );

    // 4. Bookmark coexists with text highlights; second bookmark on same message rejected
    const bm = store.createAnnotation(sampleBookmark());
    assert.equal(bm.item.kind, 'bookmark');
    assert.throws(
      () => store.createAnnotation(sampleBookmark({ note: 'dup' })),
      err => err instanceof StoreError && err.code === ERROR_CODES.BOOKMARK_EXISTS && err.status === 409
    );

    // 5. Optimistic locking on update
    const upd = store.updateAnnotation(r1.item.id, { note: 'Updated' }, { expectedItemVersion: 1 });
    assert.equal(upd.item.itemVersion, 2);
    assert.throws(
      () => store.updateAnnotation(r1.item.id, { note: 'Stale' }, { expectedItemVersion: 1 }),
      err => err instanceof StoreError && err.code === ERROR_CODES.REVISION_CONFLICT
    );

    // 6. Soft-delete and undo restore within 8s window — detects overlap created while deleted!
    const del = store.deleteAnnotation(r1.item.id);
    assert.ok(del.undoUntil);
    assert.equal(store.getAnnotation(r1.item.id), null);

    // Create a new highlight inside the deleted [10, 15) range, then undo delete
    const r3 = store.createAnnotation(sampleHighlight({ startOffset: 11, quote: 'ell' }));
    fakeNow += 3000;
    const restored = store.restoreAnnotation(r1.item.id);
    assert.equal(restored.item.id, r1.item.id);
    assert.deepEqual(restored.conflictIds, [r3.item.id]);

    // 7. Verified VACUUM INTO snapshot
    const snapPath = store.createSnapshot('manual-test');
    assert.ok(existsSync(snapPath));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite WAL prevents lost updates across two simultaneous store connections', () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'annotations.db');
  const sA = new AnnotationStore({ dbPath, backupsPath: join(dir, 'b'), corruptPath: join(dir, 'c') });
  const sB = new AnnotationStore({ dbPath, backupsPath: join(dir, 'b'), corruptPath: join(dir, 'c') });

  try {
    const a = sA.createAnnotation(sampleHighlight({ startOffset: 0, quote: 'alpha' }));
    const b = sB.createAnnotation(sampleHighlight({ startOffset: 10, quote: 'bravo' }));
    assert.equal(a.revision, 1);
    assert.equal(b.revision, 2);
    assert.equal(sA.queryAnnotations().total, 2);
    assert.equal(sB.queryAnnotations().total, 2);
  } finally {
    sA.close();
    sB.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('future user_version opens in read-only safe mode and corrupt DB is quarantined without wiping', () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'annotations.db');
  const s1 = new AnnotationStore({ dbPath, backupsPath: join(dir, 'b'), corruptPath: join(dir, 'c') });
  s1.createAnnotation(sampleHighlight({ startOffset: 0, quote: 'keepme' }));
  s1.db.exec('PRAGMA user_version = 99;');
  s1.close();

  // Reopen future schema -> read-only safe mode
  const sFuture = new AnnotationStore({ dbPath, backupsPath: join(dir, 'b'), corruptPath: join(dir, 'c') });
  try {
    assert.equal(sFuture.storageMode, 'read-only-future');
    assert.equal(sFuture.queryAnnotations().total, 1);
    assert.throws(
      () => sFuture.createAnnotation(sampleHighlight({ startOffset: 20, quote: 'blocked' })),
      err => err instanceof StoreError && err.code === ERROR_CODES.STORAGE_READ_ONLY
    );
  } finally {
    sFuture.close();
  }

  // Corrupt DB quarantine
  const corruptDirPath = join(dir, 'corrupt-case');
  const badDbPath = join(corruptDirPath, 'annotations.db');
  const storeInit = new AnnotationStore({
    dbPath: badDbPath,
    backupsPath: join(corruptDirPath, 'backups'),
    corruptPath: join(corruptDirPath, 'corrupt')
  });
  storeInit.close();
  writeFileSync(badDbPath, 'NOT A VALID SQLITE DATABASE FILE AT ALL!!!');

  const sCorrupt = new AnnotationStore({
    dbPath: badDbPath,
    backupsPath: join(corruptDirPath, 'backups'),
    corruptPath: join(corruptDirPath, 'corrupt')
  });
  try {
    assert.equal(sCorrupt.storageMode, 'corrupt');
    assert.ok(sCorrupt.corruptQuarantinePath);
    assert.equal(existsSync(badDbPath), false);
    assert.equal(readdirSync(join(corruptDirPath, 'corrupt')).length >= 1, true);
  } finally {
    sCorrupt.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
