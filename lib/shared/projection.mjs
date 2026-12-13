import { EXCLUDED_SELECTORS, MAX_CONTEXT_LENGTH, PROJECTION_VERSION } from './constants.mjs';

const BLOCK_TAGS = new Set([
  'P', 'DIV', 'LI', 'UL', 'OL', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'BLOCKQUOTE', 'PRE', 'TR', 'TABLE', 'THEAD', 'TBODY', 'TFOOT',
  'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'ASIDE', 'HR', 'DT', 'DD', 'FIGCAPTION'
]);
const CELL_TAGS = new Set(['TD', 'TH']);
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'TEMPLATE', 'TEXTAREA', 'INPUT', 'SELECT', 'BUTTON']);

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

// Pure synchronous SHA-256 over UTF-8 bytes (works identically in Node and Chromium)
export function sha256Hex(input) {
  const bytes = new TextEncoder().encode(String(input ?? ''));
  const bitLen = bytes.length * 8;
  const paddedLen = ((bytes.length + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map(n => n.toString(16).padStart(8, '0'))
    .join('');
}

export function sha256Hex16(input) {
  return sha256Hex(input).slice(0, 16);
}

const COMBINED_EXCLUDED_SELECTOR = EXCLUDED_SELECTORS.join(',');

export function defaultIsExcludedElement(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = String(el.tagName || '').toUpperCase();
  if (SKIP_TAGS.has(tag)) return true;
  if (typeof el.getAttribute === 'function') {
    if (el.getAttribute('aria-hidden') === 'true') return true;
    if (el.hasAttribute?.('hidden')) return true;
    if (el.getAttribute('data-ptmod-annotations-ignore') === 'true') return true;
    if (el.getAttribute('data-agy-translate-root') !== null) return true;
    if (el.getAttribute('data-agy-translate-hidden') !== null) return true;
    if (el.getAttribute('data-agy-powertools-root') !== null) return true;
    if (el.getAttribute('data-agy-ext-root') !== null) return true;
    if (el.getAttribute('data-agy-editor-slot') !== null) return true;
  }
  if (typeof el.matches === 'function') {
    try {
      if (el.matches(COMBINED_EXCLUDED_SELECTOR)) return true;
    } catch {
      // Ignore selector errors on mock nodes
    }
  }
  return false;
}

export function buildTextProjection(rootEl, { isExcluded = defaultIsExcludedElement, extraExclude } = {}) {
  const segments = [];
  let text = '';
  let pendingSep = '';

  function flushPendingSep(inPre) {
    if (!pendingSep || !text) {
      pendingSep = '';
      return;
    }
    const projStart = text.length;
    text += pendingSep;
    segments.push({
      node: null,
      nodeStart: 0,
      nodeEnd: 0,
      projStart,
      projEnd: text.length,
      inPreformatted: Boolean(inPre),
      separator: pendingSep
    });
    pendingSep = '';
  }

  function queueSep(sep) {
    if (!text) return;
    if (sep === '\n') pendingSep = '\n';
    else if (sep === '\t' && pendingSep !== '\n') pendingSep = '\t';
  }

  function appendTextNode(textNode, inPre) {
    const raw = String(textNode.data ?? textNode.nodeValue ?? '');
    if (!raw) return;
    // Skip pure inter-element formatting whitespace outside preformatted blocks
    if (!inPre && /^[\t\r\n ]+$/.test(raw) && (!text || pendingSep)) {
      return;
    }

    flushPendingSep(inPre);

    // Split on \r so every non-\r slice maps 1:1 to node.data indices
    let cursor = 0;
    while (cursor < raw.length) {
      const cr = raw.indexOf('\r', cursor);
      const end = cr === -1 ? raw.length : cr;
      if (end > cursor) {
        const chunk = raw.slice(cursor, end);
        const projStart = text.length;
        text += chunk;
        segments.push({
          node: textNode,
          nodeStart: cursor,
          nodeEnd: end,
          projStart,
          projEnd: text.length,
          inPreformatted: Boolean(inPre),
          separator: ''
        });
      }
      if (cr === -1) break;
      // Handle bare \r (not followed by \n) as virtual \n
      if (raw[cr + 1] !== '\n') {
        const projStart = text.length;
        text += '\n';
        segments.push({
          node: null,
          nodeStart: 0,
          nodeEnd: 0,
          projStart,
          projEnd: text.length,
          inPreformatted: Boolean(inPre),
          separator: '\n'
        });
      }
      cursor = cr + 1;
    }
  }

  function walk(node, inPre) {
    if (!node) return;
    if (node.nodeType === 3) {
      appendTextNode(node, inPre);
      return;
    }
    if (node.nodeType !== 1) return;
    if (node !== rootEl) {
      if (isExcluded(node)) return;
      if (extraExclude && extraExclude(node)) return;
    }

    const tag = String(node.tagName || '').toUpperCase();
    if (tag === 'BR') {
      flushPendingSep(inPre);
      const projStart = text.length;
      text += '\n';
      segments.push({
        node: null,
        nodeStart: 0,
        nodeEnd: 0,
        projStart,
        projEnd: text.length,
        inPreformatted: Boolean(inPre),
        separator: '\n'
      });
      return;
    }

    const nextPre = inPre || tag === 'PRE' || tag === 'CODE';
    const isBlock = node !== rootEl && BLOCK_TAGS.has(tag);
    const isCell = node !== rootEl && CELL_TAGS.has(tag);

    if (isBlock) queueSep('\n');
    else if (isCell) queueSep('\t');

    const children = node.childNodes || [];
    for (let i = 0; i < children.length; i++) {
      walk(children[i], nextPre);
    }

    if (isBlock) queueSep('\n');
  }

  walk(rootEl, false);

  return {
    version: PROJECTION_VERSION,
    text,
    segments,
    fingerprint: sha256Hex16(text)
  };
}

function isNodeDescendantOf(node, ancestor) {
  let cur = node;
  while (cur) {
    if (cur === ancestor) return true;
    cur = cur.parentNode;
  }
  return false;
}

function compareDomPosition(a, b) {
  if (a === b) return 0;
  if (typeof a?.compareDocumentPosition === 'function') {
    const pos = a.compareDocumentPosition(b);
    if (pos & 4) return -1; // b follows a
    if (pos & 2) return 1;  // b precedes a
  }
  // Fallback for lightweight mock trees using parentNode & childNodes
  const pathOf = node => {
    const path = [];
    let cur = node;
    while (cur && cur.parentNode) {
      const idx = Array.prototype.indexOf.call(cur.parentNode.childNodes || [], cur);
      path.push(idx);
      cur = cur.parentNode;
    }
    return path.reverse();
  };
  const pa = pathOf(a);
  const pb = pathOf(b);
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return pa.length - pb.length;
}

export function domPointToOffset(projection, container, offset) {
  const segments = projection?.segments || [];
  if (!segments.length) return 0;

  // Case 1: container is a Text node
  if (container?.nodeType === 3) {
    let lastMatchEnd = null;
    for (const seg of segments) {
      if (seg.node !== container) continue;
      if (offset <= seg.nodeStart) return seg.projStart;
      if (offset <= seg.nodeEnd) return seg.projStart + (offset - seg.nodeStart);
      lastMatchEnd = seg.projEnd;
    }
    if (lastMatchEnd !== null) return lastMatchEnd;
  }

  // Case 2: container is an Element (offset is child index)
  if (container?.nodeType === 1) {
    const children = container.childNodes || [];
    const targetChild = offset < children.length ? children[offset] : null;
    if (targetChild) {
      for (const seg of segments) {
        if (!seg.node) continue;
        if (isNodeDescendantOf(seg.node, targetChild) || compareDomPosition(seg.node, targetChild) >= 0) {
          return seg.projStart;
        }
      }
      return projection.text.length;
    }
    // After the last child of container
    let maxEnd = 0;
    let found = false;
    for (const seg of segments) {
      if (!seg.node) continue;
      if (isNodeDescendantOf(seg.node, container)) {
        maxEnd = seg.projEnd;
        found = true;
      } else if (found) {
        break;
      }
    }
    if (found) return maxEnd;
  }

  // General fallback: find first segment positioned at or after container
  for (const seg of segments) {
    if (!seg.node) continue;
    if (compareDomPosition(seg.node, container) >= 0) return seg.projStart;
  }
  return projection.text.length;
}

export function domRangeToOffsets(projection, range) {
  if (!projection || !range) return null;
  const startOffset = domPointToOffset(projection, range.startContainer, range.startOffset);
  const endOffset = domPointToOffset(projection, range.endContainer, range.endOffset);
  if (startOffset < 0 || endOffset <= startOffset || endOffset > projection.text.length) {
    return null;
  }
  const quote = projection.text.slice(startOffset, endOffset);
  if (!quote) return null;
  const prefix = projection.text.slice(Math.max(0, startOffset - MAX_CONTEXT_LENGTH), startOffset);
  const suffix = projection.text.slice(endOffset, Math.min(projection.text.length, endOffset + MAX_CONTEXT_LENGTH));
  return { startOffset, endOffset, quote, prefix, suffix };
}

export function offsetToDomPoint(projection, targetOffset, { affinity = 'start' } = {}) {
  const segments = projection?.segments || [];
  if (!segments.length) return null;
  const clamped = Math.max(0, Math.min(targetOffset, projection.text.length));

  if (affinity === 'start') {
    for (const seg of segments) {
      if (!seg.node) continue;
      if (clamped < seg.projEnd) {
        const delta = Math.max(0, clamped - seg.projStart);
        return { node: seg.node, offset: Math.min(seg.nodeEnd, seg.nodeStart + delta) };
      }
    }
    for (let i = segments.length - 1; i >= 0; i--) {
      const seg = segments[i];
      if (seg.node) return { node: seg.node, offset: seg.nodeEnd };
    }
    return null;
  }

  // affinity === 'end'
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i];
    if (!seg.node) continue;
    if (clamped > seg.projStart) {
      const delta = Math.min(seg.projEnd - seg.projStart, clamped - seg.projStart);
      return { node: seg.node, offset: Math.min(seg.nodeEnd, seg.nodeStart + delta) };
    }
  }
  for (const seg of segments) {
    if (seg.node) return { node: seg.node, offset: seg.nodeStart };
  }
  return null;
}

export function offsetsToDomRange(doc, projection, startOffset, endOffset) {
  if (!doc || !projection || startOffset < 0 || endOffset <= startOffset || endOffset > projection.text.length) {
    return null;
  }
  const start = offsetToDomPoint(projection, startOffset, { affinity: 'start' });
  const end = offsetToDomPoint(projection, endOffset, { affinity: 'end' });
  if (!start || !end) return null;
  const range = doc.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  return range;
}

// Derived normalized search text + reverse offset map; NEVER collapses whitespace in pre/code
export function buildNormalizedSearchMap(projection) {
  const segments = projection?.segments || [];
  let normalizedText = '';
  const normToProj = [];
  let prevWasSpace = false;

  for (const seg of segments) {
    const slice = projection.text.slice(seg.projStart, seg.projEnd);
    if (seg.inPreformatted) {
      for (let i = 0; i < slice.length; i++) {
        normalizedText += slice[i];
        normToProj.push(seg.projStart + i);
      }
      prevWasSpace = false;
      continue;
    }

    for (let i = 0; i < slice.length; i++) {
      const ch = slice[i];
      if (/\s/.test(ch)) {
        if (!prevWasSpace && normalizedText.length > 0) {
          normalizedText += ' ';
          normToProj.push(seg.projStart + i);
          prevWasSpace = true;
        }
      } else {
        normalizedText += ch;
        normToProj.push(seg.projStart + i);
        prevWasSpace = false;
      }
    }
  }

  // Trim trailing space
  if (normalizedText.endsWith(' ')) {
    normalizedText = normalizedText.slice(0, -1);
    normToProj.pop();
  }
  // Sentinel end offset
  normToProj.push(projection.text.length);
  return { normalizedText, normToProj };
}

export function isRangeInsidePreformatted(projection, startOffset, endOffset) {
  for (const seg of projection?.segments || []) {
    if (seg.projEnd <= startOffset) continue;
    if (seg.projStart >= endOffset) break;
    if (seg.inPreformatted) return true;
  }
  return false;
}
