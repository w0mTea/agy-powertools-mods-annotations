import { buildNormalizedSearchMap, isRangeInsidePreformatted } from './projection.mjs';

export const MIN_L2_CONFIDENCE = 0.55;
export const MIN_L2_MARGIN = 0.12;
export const SHORT_QUOTE_THRESHOLD = 12;

export function intervalsOverlap(aStart, aEnd, bStart, bEnd) {
  if (
    !Number.isSafeInteger(aStart) ||
    !Number.isSafeInteger(aEnd) ||
    !Number.isSafeInteger(bStart) ||
    !Number.isSafeInteger(bEnd)
  ) {
    return false;
  }
  if (aStart < 0 || bStart < 0 || aEnd <= aStart || bEnd <= bStart) return false;
  return aStart < bEnd && aEnd > bStart;
}

export function findOverlappingHighlights(existingItems, candidate, { excludeId = '' } = {}) {
  if (!Array.isArray(existingItems) || !candidate || candidate.kind !== 'highlight') return [];
  const cAnchor = candidate.anchor;
  if (!cAnchor || cAnchor.type !== 'text') return [];
  const cMsg = cAnchor.message;
  if (!cMsg) return [];

  const matches = [];
  for (const item of existingItems) {
    if (!item || item.kind !== 'highlight' || item.deletedAt) continue;
    if (excludeId && item.id === excludeId) continue;
    if (item.scopeId !== candidate.scopeId || item.conversationId !== candidate.conversationId) continue;
    const anchor = item.anchor;
    if (!anchor || anchor.type !== 'text' || !anchor.message) continue;
    if (anchor.message.role !== cMsg.role) continue;

    const sameMessage =
      (cMsg.messageKey && anchor.message.messageKey === cMsg.messageKey) ||
      (cMsg.messageFingerprint &&
        anchor.message.messageFingerprint === cMsg.messageFingerprint &&
        anchor.message.projectionVersion === cMsg.projectionVersion);
    if (!sameMessage) continue;

    if (intervalsOverlap(cAnchor.startOffset, cAnchor.endOffset, anchor.startOffset, anchor.endOffset)) {
      matches.push(item);
    }
  }

  matches.sort((a, b) => a.anchor.startOffset - b.anchor.startOffset);
  return matches;
}

function suffixOverlapRatio(actualBefore, expectedPrefix) {
  if (!expectedPrefix) return 0.5;
  const maxLen = Math.min(actualBefore.length, expectedPrefix.length);
  let matched = 0;
  for (let i = 1; i <= maxLen; i++) {
    if (actualBefore[actualBefore.length - i] === expectedPrefix[expectedPrefix.length - i]) {
      matched++;
    } else {
      break;
    }
  }
  return matched / expectedPrefix.length;
}

function prefixOverlapRatio(actualAfter, expectedSuffix) {
  if (!expectedSuffix) return 0.5;
  const maxLen = Math.min(actualAfter.length, expectedSuffix.length);
  let matched = 0;
  for (let i = 0; i < maxLen; i++) {
    if (actualAfter[i] === expectedSuffix[i]) {
      matched++;
    } else {
      break;
    }
  }
  return matched / expectedSuffix.length;
}

function scoreOccurrence(text, start, end, anchor, msgIndexDelta = 0) {
  const before = text.slice(Math.max(0, start - 64), start);
  const after = text.slice(end, Math.min(text.length, end + 64));
  const preScore = suffixOverlapRatio(before, anchor.prefix || '');
  const sufScore = prefixOverlapRatio(after, anchor.suffix || '');
  const hasContext = Boolean(anchor.prefix || anchor.suffix);
  const contextScore = hasContext ? (preScore + sufScore) / 2 : 0.4;

  const offsetDist = Math.abs(start - anchor.startOffset);
  const distScore = 1 / (1 + offsetDist / 120);
  const msgPenalty = Math.min(0.25, Math.abs(msgIndexDelta) * 0.05);

  const isShort = anchor.quote.length <= SHORT_QUOTE_THRESHOLD;
  const raw = isShort
    ? contextScore * 0.78 + distScore * 0.22 - msgPenalty
    : contextScore * 0.62 + distScore * 0.28 + 0.1 - msgPenalty;
  return Math.max(0, Math.min(1, raw));
}

function findAllOccurrences(haystack, needle, maxHits = 64) {
  const hits = [];
  if (!needle) return hits;
  let pos = 0;
  while (pos <= haystack.length - needle.length && hits.length < maxHits) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    hits.push(idx);
    pos = idx + 1;
  }
  return hits;
}

function hasStableMessageMatch(locator, runtime) {
  if (locator.turnId && runtime.turnId && locator.turnId === runtime.turnId) {
    if (locator.blockIndex !== undefined && runtime.blockIndex !== undefined) {
      return locator.blockIndex === runtime.blockIndex;
    }
    return true;
  }
  if (locator.stepIndex !== undefined && runtime.stepIndex !== undefined && locator.stepIndex === runtime.stepIndex) {
    if (locator.blockIndex !== undefined && runtime.blockIndex !== undefined) {
      return locator.blockIndex === runtime.blockIndex;
    }
    return true;
  }
  if (locator.messageKey && runtime.messageKey && locator.messageKey === runtime.messageKey) {
    return true;
  }
  return false;
}

export function resolveHighlightAnchor(annotation, messageRuntimes, { hasCollapsedThinking = false, isLoading = false } = {}) {
  if (!annotation || annotation.kind !== 'highlight' || annotation.anchor?.type !== 'text') {
    return { state: 'orphaned' };
  }
  const anchor = annotation.anchor;
  const locator = anchor.message;

  const sameRoleRuntimes = (messageRuntimes || []).filter(
    rt =>
      rt &&
      rt.scopeId === locator.scopeId &&
      rt.conversationId === locator.conversationId &&
      rt.role === locator.role
  );

  if (!sameRoleRuntimes.length) {
    if (locator.role === 'thinking' && hasCollapsedThinking) {
      return { state: 'hidden', reason: 'thinking-collapsed' };
    }
    return { state: isLoading ? 'pending' : 'orphaned' };
  }

  // Check if any matching runtime is explicitly hidden (e.g. translation-only mode)
  for (const rt of sameRoleRuntimes) {
    if (rt.hiddenByTranslation && (hasStableMessageMatch(locator, rt) || rt.messageIndex === locator.messageIndex)) {
      return { state: 'hidden', reason: 'translation-hidden', messageRuntime: rt };
    }
  }

  const visibleRuntimes = sameRoleRuntimes.filter(rt => rt.projection && typeof rt.projection.text === 'string');

  // L1: Exact anchor match on stable identity or identical messageFingerprint
  const l1Targets = visibleRuntimes.filter(
    rt => hasStableMessageMatch(locator, rt) || rt.projection.fingerprint === locator.messageFingerprint
  );
  for (const rt of l1Targets) {
    const txt = rt.projection.text;
    if (
      anchor.endOffset <= txt.length &&
      txt.slice(anchor.startOffset, anchor.endOffset) === anchor.quote
    ) {
      const fingerprintExact = rt.projection.fingerprint === locator.messageFingerprint;
      const score = scoreOccurrence(txt, anchor.startOffset, anchor.endOffset, anchor, 0);
      if (fingerprintExact || anchor.quote.length > SHORT_QUOTE_THRESHOLD || score >= 0.7) {
        return {
          state: 'anchored',
          level: 'L1',
          messageRuntime: rt,
          startOffset: anchor.startOffset,
          endOffset: anchor.endOffset,
          confidence: 1
        };
      }
    }
  }

  // A partial history can contain a convincing copy of a quote before the
  // original message loads. Only trust an exact identity in that case.
  if (isLoading && !l1Targets.length) return { state: 'pending' };

  // L2: Context-scored exact quote search within matching/same-role messages
  const l2Candidates = [];
  for (const rt of visibleRuntimes) {
    const txt = rt.projection.text;
    const hits = findAllOccurrences(txt, anchor.quote);
    const stableBoost = hasStableMessageMatch(locator, rt) ? 0.12 : 0;
    const fpBoost = rt.projection.fingerprint === locator.messageFingerprint ? 0.15 : 0;
    const idxDelta = Math.abs((rt.messageIndex ?? 0) - locator.messageIndex);
    for (const start of hits) {
      const end = start + anchor.quote.length;
      const base = scoreOccurrence(txt, start, end, anchor, idxDelta);
      const confidence = Math.min(1, base + stableBoost + fpBoost);
      l2Candidates.push({
        messageRuntime: rt,
        startOffset: start,
        endOffset: end,
        confidence
      });
    }
  }

  if (l2Candidates.length > 0) {
    l2Candidates.sort((a, b) => b.confidence - a.confidence);
    const best = l2Candidates[0];
    const second = l2Candidates[1];
    const marginOk = !second || best.confidence - second.confidence >= MIN_L2_MARGIN;
    if (best.confidence >= MIN_L2_CONFIDENCE && marginOk) {
      return {
        state: 'anchored',
        level: 'L2',
        messageRuntime: best.messageRuntime,
        startOffset: best.startOffset,
        endOffset: best.endOffset,
        confidence: best.confidence
      };
    }
    return {
      state: 'ambiguous',
      level: 'L2',
      candidates: l2Candidates.slice(0, 5)
    };
  }

  // L3: Whitespace-normalized fallback strictly OUTSIDE pre/code blocks
  const normQuote = anchor.quote.replace(/\s+/g, ' ').trim();
  if (normQuote.length >= 4) {
    const l3Candidates = [];
    for (const rt of visibleRuntimes) {
      const { normalizedText, normToProj } = buildNormalizedSearchMap(rt.projection);
      const hits = findAllOccurrences(normalizedText, normQuote);
      const idxDelta = Math.abs((rt.messageIndex ?? 0) - locator.messageIndex);
      for (const nStart of hits) {
        const nEnd = nStart + normQuote.length;
        const projStart = normToProj[nStart];
        const projEnd = normToProj[nEnd];
        if (projStart === undefined || projEnd === undefined || projEnd <= projStart) continue;
        // Never allow destructive whitespace normalization inside pre/code blocks
        if (isRangeInsidePreformatted(rt.projection, projStart, projEnd)) continue;

        const base = scoreOccurrence(rt.projection.text, projStart, projEnd, anchor, idxDelta);
        const confidence = Math.max(0, base - 0.08);
        l3Candidates.push({
          messageRuntime: rt,
          startOffset: projStart,
          endOffset: projEnd,
          confidence
        });
      }
    }

    if (l3Candidates.length > 0) {
      l3Candidates.sort((a, b) => b.confidence - a.confidence);
      const best = l3Candidates[0];
      const second = l3Candidates[1];
      const marginOk = !second || best.confidence - second.confidence >= MIN_L2_MARGIN;
      if (best.confidence >= MIN_L2_CONFIDENCE && marginOk) {
        return {
          state: 'anchored',
          level: 'L3',
          messageRuntime: best.messageRuntime,
          startOffset: best.startOffset,
          endOffset: best.endOffset,
          confidence: best.confidence
        };
      }
      return {
        state: 'ambiguous',
        level: 'L3',
        candidates: l3Candidates.slice(0, 5)
      };
    }
  }

  if (locator.role === 'thinking' && hasCollapsedThinking) {
    return { state: 'hidden', reason: 'thinking-collapsed' };
  }
  return { state: isLoading ? 'pending' : 'orphaned' };
}

export function resolveBookmarkAnchor(annotation, messageRuntimes, { isLoading = false } = {}) {
  if (!annotation || annotation.kind !== 'bookmark' || annotation.anchor?.type !== 'message') {
    return { state: 'orphaned' };
  }
  const locator = annotation.anchor.message;
  const sameRole = (messageRuntimes || []).filter(
    rt =>
      rt &&
      rt.scopeId === locator.scopeId &&
      rt.conversationId === locator.conversationId &&
      rt.role === locator.role
  );
  if (!sameRole.length) return { state: isLoading ? 'pending' : 'orphaned' };

  const stable = sameRole.find(rt => hasStableMessageMatch(locator, rt));
  if (stable) return { state: 'anchored', level: 'L1', messageRuntime: stable, confidence: 1 };

  const fp = sameRole.find(rt => rt.projection?.fingerprint === locator.messageFingerprint);
  if (fp) return { state: 'anchored', level: 'L1', messageRuntime: fp, confidence: 1 };
  if (isLoading) return { state: 'pending' };

  const excerpt = (annotation.anchor.excerpt || '').trim();
  if (excerpt.length >= 12) {
    const prefixMatch = sameRole.filter(rt => rt.projection?.text?.startsWith(excerpt.slice(0, 48)));
    if (prefixMatch.length === 1) {
      return { state: 'anchored', level: 'L2', messageRuntime: prefixMatch[0], confidence: 0.85 };
    }
    if (prefixMatch.length > 1) {
      return {
        state: 'ambiguous',
        level: 'L2',
        candidates: prefixMatch.slice(0, 5).map(rt => ({ messageRuntime: rt, confidence: 0.7 }))
      };
    }
  }

  return { state: 'orphaned' };
}
