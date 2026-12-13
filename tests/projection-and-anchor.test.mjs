import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  buildTextProjection,
  domRangeToOffsets,
  offsetToDomPoint,
  sha256Hex16
} from '../lib/shared/projection.mjs';
import {
  findOverlappingHighlights,
  intervalsOverlap,
  resolveBookmarkAnchor,
  resolveHighlightAnchor
} from '../lib/shared/anchor.mjs';

// Minimal DOM tree builder for deterministic Node unit tests
function textNode(data) {
  return { nodeType: 3, data, nodeValue: data, parentNode: null };
}

function elem(tagName, attrs = {}, children = []) {
  const node = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    attrs,
    childNodes: [],
    parentNode: null,
    getAttribute(k) { return Object.hasOwn(attrs, k) ? attrs[k] : null; },
    hasAttribute(k) { return Object.hasOwn(attrs, k); },
    matches(sel) {
      for (const part of sel.split(',').map(s => s.trim())) {
        const m = part.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
        if (!m) continue;
        const [, attr, val] = m;
        if (val === undefined && Object.hasOwn(attrs, attr)) return true;
        if (val !== undefined && attrs[attr] === val) return true;
      }
      return false;
    }
  };
  for (const child of children) {
    child.parentNode = node;
    node.childNodes.push(child);
  }
  return node;
}

test('sha256Hex16 matches Node crypto SHA-256 exactly', () => {
  for (const sample of ['', 'hello world', '中文🚀Emoji\n多行文本']) {
    const expected = createHash('sha256').update(sample, 'utf8').digest('hex').slice(0, 16);
    assert.equal(sha256Hex16(sample), expected);
  }
});

test('TextProjection handles paragraphs, tables, pre/code, Emoji, and excludes Powertools/plugin DOM', () => {
  const t1 = textNode('Hello ');
  const t2 = textNode('world🚀');
  const t3 = textNode('Cell A');
  const t4 = textNode('Cell B');
  const t5 = textNode('def f():\n    return 1');
  const translated = textNode('SHOULD_BE_EXCLUDED_TRANSLATION');
  const privateNote = textNode('CANARY_PRIVATE_NOTE_DO_NOT_SCRAPE');

  const root = elem('div', { 'data-markdown-root': '' }, [
    elem('p', {}, [t1, elem('strong', {}, [t2])]),
    elem('div', { 'data-agy-translate-root': '' }, [translated]),
    elem('div', { 'data-ptmod-annotations-root': 'true' }, [privateNote]),
    elem('table', {}, [
      elem('tr', {}, [elem('td', {}, [t3]), elem('td', {}, [t4])])
    ]),
    elem('pre', {}, [elem('code', {}, [t5])])
  ]);

  const proj = buildTextProjection(root);
  assert.equal(proj.version, 1);
  assert.equal(proj.text.includes('SHOULD_BE_EXCLUDED_TRANSLATION'), false);
  assert.equal(proj.text.includes('CANARY_PRIVATE_NOTE_DO_NOT_SCRAPE'), false);
  assert.equal(proj.text, 'Hello world🚀\nCell A\tCell B\ndef f():\n    return 1');

  // Round-trip DOM range mapping across inline nodes including UTF-16 surrogate emoji
  const mapped = domRangeToOffsets(proj, {
    startContainer: t1,
    startOffset: 0,
    endContainer: t2,
    endOffset: t2.data.length
  });
  assert.equal(mapped.quote, 'Hello world🚀');
  assert.equal(mapped.endOffset - mapped.startOffset, 'Hello world🚀'.length);

  const startPt = offsetToDomPoint(proj, mapped.startOffset, { affinity: 'start' });
  const endPt = offsetToDomPoint(proj, mapped.endOffset, { affinity: 'end' });
  assert.equal(startPt.node, t1);
  assert.equal(startPt.offset, 0);
  assert.equal(endPt.node, t2);
  assert.equal(endPt.offset, t2.data.length);
});

test('multi-level anchor resolution handles L1, L2, ambiguous short quotes, pre/code safety, and bookmarks', () => {
  const proseRoot = elem('div', {}, [
    elem('p', {}, [textNode('First execute npm test here. Later execute npm test again.')])
  ]);
  const proseProj = buildTextProjection(proseRoot);

  const codeRoot = elem('div', {}, [
    elem('pre', {}, [elem('code', {}, [textNode('if True:\n    run()\n')])])
  ]);
  const codeProj = buildTextProjection(codeRoot);

  const proseRuntime = {
    scopeId: 'local',
    conversationId: 'c1',
    role: 'agent',
    messageIndex: 0,
    messageKey: `agent:${proseProj.fingerprint}`,
    messageFingerprint: proseProj.fingerprint,
    projectionVersion: 1,
    projection: proseProj
  };

  const codeRuntime = {
    scopeId: 'local',
    conversationId: 'c1',
    role: 'agent',
    messageIndex: 1,
    messageKey: `agent:${codeProj.fingerprint}`,
    messageFingerprint: codeProj.fingerprint,
    projectionVersion: 1,
    projection: codeProj
  };

  // L1 exact anchor
  const start1 = proseProj.text.indexOf('execute npm test');
  const annL1 = {
    id: 'ann_l1_exact_001',
    scopeId: 'local',
    conversationId: 'c1',
    kind: 'highlight',
    anchor: {
      type: 'text',
      message: {
        scopeId: 'local',
        conversationId: 'c1',
        role: 'agent',
        messageKey: proseRuntime.messageKey,
        messageIndex: 0,
        messageFingerprint: proseProj.fingerprint,
        projectionVersion: 1
      },
      quote: 'execute npm test',
      prefix: 'First ',
      suffix: ' here.',
      startOffset: start1,
      endOffset: start1 + 'execute npm test'.length
    }
  };
  const rL1 = resolveHighlightAnchor(annL1, [proseRuntime]);
  assert.equal(rL1.state, 'anchored');
  assert.equal(rL1.level, 'L1');
  assert.equal(rL1.startOffset, start1);

  // Ambiguous repeated short phrase without discriminating context
  const annAmbig = {
    id: 'ann_ambig_002',
    scopeId: 'local',
    conversationId: 'c1',
    kind: 'highlight',
    anchor: {
      type: 'text',
      message: {
        scopeId: 'local',
        conversationId: 'c1',
        role: 'agent',
        messageKey: 'agent:0000000000000000',
        messageIndex: 0,
        messageFingerprint: '0000000000000000',
        projectionVersion: 1
      },
      quote: 'npm test',
      prefix: '',
      suffix: '',
      startOffset: 25,
      endOffset: 33
    }
  };
  const rAmbig = resolveHighlightAnchor(annAmbig, [proseRuntime]);
  assert.equal(rAmbig.state, 'ambiguous');
  assert.equal(rAmbig.candidates.length, 2);

  // L3 MUST NOT collapse indentation whitespace inside pre/code blocks
  const annCodeCollapsed = {
    id: 'ann_code_ws_003',
    scopeId: 'local',
    conversationId: 'c1',
    kind: 'highlight',
    anchor: {
      type: 'text',
      message: {
        scopeId: 'local',
        conversationId: 'c1',
        role: 'agent',
        messageKey: 'agent:1111111111111111',
        messageIndex: 1,
        messageFingerprint: '1111111111111111',
        projectionVersion: 1
      },
      quote: 'if True: run()',
      prefix: '',
      suffix: '',
      startOffset: 0,
      endOffset: 14
    }
  };
  const rCode = resolveHighlightAnchor(annCodeCollapsed, [codeRuntime]);
  assert.equal(rCode.state, 'orphaned');

  // Bookmark resolution
  const bm = {
    id: 'ann_bm_004',
    scopeId: 'local',
    conversationId: 'c1',
    kind: 'bookmark',
    anchor: {
      type: 'message',
      message: {
        scopeId: 'local',
        conversationId: 'c1',
        role: 'agent',
        messageKey: proseRuntime.messageKey,
        messageIndex: 0,
        messageFingerprint: proseProj.fingerprint,
        projectionVersion: 1
      },
      excerpt: 'First execute npm test'
    }
  };
  const rBm = resolveBookmarkAnchor(bm, [proseRuntime]);
  assert.equal(rBm.state, 'anchored');
});

test('intervalsOverlap and findOverlappingHighlights follow half-open boundary matrix', () => {
  assert.equal(intervalsOverlap(0, 5, 5, 10), false); // adjacent allowed
  assert.equal(intervalsOverlap(0, 5, 2, 4), true);   // nested
  assert.equal(intervalsOverlap(0, 5, 0, 5), true);   // identical
  assert.equal(intervalsOverlap(0, 5, 2, 2), false);  // empty rejected

  const mk = (id, s, e) => ({
    id,
    scopeId: 'local',
    conversationId: 'c1',
    kind: 'highlight',
    anchor: {
      type: 'text',
      message: { role: 'agent', messageKey: 'agent:abcd', messageFingerprint: 'abcd000000000000', projectionVersion: 1 },
      startOffset: s,
      endOffset: e
    }
  });
  const existing = [mk('ann_1', 0, 5), mk('ann_2', 8, 12)];
  const multi = findOverlappingHighlights(existing, mk('ann_new', 3, 10));
  assert.deepEqual(multi.map(x => x.id), ['ann_1', 'ann_2']);
});
