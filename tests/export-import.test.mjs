import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnnotationStore, StoreError } from '../lib/store.mjs';
import { exportJsonBackup, exportMarkdown, importJsonBackup } from '../lib/export-import.mjs';

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'ptmod-ann-exp-'));
  const store = new AnnotationStore({
    dbPath: join(dir, 'annotations.db'),
    backupsPath: join(dir, 'backups'),
    corruptPath: join(dir, 'corrupt')
  });
  return { dir, store };
}

function makeItem(convId, startOffset, quote, note = '', extra = {}) {
  return {
    scopeId: 'local',
    conversationId: convId,
    conversationTitle: extra.title || `Title #1 [test] ${convId}`,
    kind: 'highlight',
    color: extra.color || 'amber',
    note,
    tags: extra.tags || ['tag`1'],
    anchor: {
      type: 'text',
      message: {
        scopeId: 'local',
        conversationId: convId,
        role: 'agent',
        messageKey: `agent:${'a'.repeat(16)}`,
        messageIndex: 0,
        messageFingerprint: 'a'.repeat(16),
        projectionVersion: 1
      },
      quote,
      prefix: '',
      suffix: '',
      startOffset,
      endOffset: startOffset + quote.length
    }
  };
}

test('Markdown export escapes HTML, embeds, multiline quotes, dynamic code fences, and headings', () => {
  const { dir, store } = makeStore();
  try {
    const trickyQuote = 'Line 1 <script>alert(1)</script>\n\n```js\n![img](https://evil.test/x.png)\n![[secret]]\n```';
    store.createAnnotation(makeItem('conv-md', 0, trickyQuote, 'Note with <b>html</b> and ![track](https://x)'));

    const md = exportMarkdown(store, { lang: 'zh-CN' });
    assert.ok(md.includes('## Title \\#1 \\[test\\] conv\\-md'));
    assert.equal(md.includes('<script>'), false);
    assert.ok(md.includes('&lt;script&gt;'));
    assert.ok(md.includes('\\![img]'));
    assert.ok(md.includes('\\![[secret]]'));
    assert.ok(md.includes('> ````text')); // dynamic 4-backtick fence wraps 3-backtick quote safely
    assert.ok(md.includes('``#tag`1``'));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('JSON backup round-trip, scoped replace rollback, and merge conflict matrix work as specified', () => {
  const { dir, store } = makeStore();
  try {
    const a1 = store.createAnnotation(makeItem('conv-1', 0, 'first highlight', 'local note A'));
    store.createAnnotation(makeItem('conv-2', 0, 'second conv highlight', 'keep conv-2'));

    // Default backup is notes-only (includeSettings: false)
    const notesOnly = exportJsonBackup(store, { scope: 'all' });
    assert.equal(notesOnly.includeSettings, false);
    assert.equal(notesOnly.settings, undefined);
    assert.equal(notesOnly.items.length, 2);

    // Scoped conversation backup
    const conv1Backup = exportJsonBackup(store, {
      scope: 'conversation',
      scopeId: 'local',
      conversationId: 'conv-1'
    });
    assert.equal(conv1Backup.scope, 'conversation');
    assert.equal(conv1Backup.items.length, 1);

    // Replace with 1 invalid item must abort ENTIRE batch without deleting conv-1
    const corruptReplace = structuredClone(conv1Backup);
    corruptReplace.items.push({ id: 'bad', kind: 'invalid' });
    assert.throws(
      () => importJsonBackup(store, corruptReplace, { mode: 'replace' }),
      err => err instanceof StoreError && err.status === 400
    );
    assert.equal(store.queryAnnotations({ conversationId: 'conv-1' }).total, 1);

    // Valid scoped replace ONLY replaces conv-1 and leaves conv-2 untouched
    const updatedConv1 = structuredClone(conv1Backup);
    updatedConv1.items[0].note = 'replaced conv-1 note';
    const repRes = importJsonBackup(store, updatedConv1, { mode: 'replace' });
    assert.equal(repRes.imported, 1);
    assert.equal(store.queryAnnotations({ conversationId: 'conv-2' }).total, 1);
    assert.equal(store.getAnnotation(a1.item.id).note, 'replaced conv-1 note');

    // Merge identical -> skipped idempotently
    const mergeSame = importJsonBackup(store, updatedConv1, { mode: 'merge' });
    assert.equal(mergeSame.imported, 0);
    assert.equal(mergeSame.skippedCount, 1);

    // Merge same ID with diverged content -> preserves BOTH via non-destructive copy & reports conflict
    const diverged = structuredClone(updatedConv1);
    diverged.items[0].note = 'diverged remote note';
    diverged.items[0].updatedAt = '2099-01-01T00:00:00.000Z';
    const mergeDiv = importJsonBackup(store, diverged, { mode: 'merge' });
    assert.equal(mergeDiv.imported, 1);
    assert.equal(mergeDiv.conflicts.some(c => c.type === 'id-content-diverged-copy-created'), true);
    assert.equal(store.getAnnotation(a1.item.id).note, 'replaced conv-1 note'); // Local note NOT overwritten by fast clock
    assert.equal(store.queryAnnotations({ conversationId: 'conv-1' }).total, 2);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
