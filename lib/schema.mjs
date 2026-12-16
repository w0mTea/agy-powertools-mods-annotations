import {
  BOOKMARK_ROLES,
  COLOR_IDS,
  ERROR_CODES,
  KIND_IDS,
  MAX_CONTEXT_LENGTH,
  MAX_EXCERPT_LENGTH,
  MAX_NOTE_LENGTH,
  MAX_QUOTE_LENGTH,
  MAX_TAGS_PER_ITEM,
  MAX_TAG_LENGTH,
  MAX_TITLE_LENGTH,
  PROJECTION_VERSION,
  ROLE_IDS,
  SCHEMA_VERSION,
  createDefaultSettings
} from './shared/constants.mjs';

const ID_RE = /^ann_[a-zA-Z0-9_-]{8,56}$/;
const SCOPE_RE = /^(local|ssh:[a-f0-9]{8,32}|wsl:[a-zA-Z0-9_-]{1,32})$/;
const CONV_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const HEX16_RE = /^[a-f0-9]{16}$/;
const HOTKEY_RE = /^(?:(?:Ctrl|Alt|Shift|Meta)\+){1,3}(?:[A-Z0-9]|F(?:[1-9]|1[0-2]))$/;

export class SchemaError extends Error {
  constructor(message, details = undefined) {
    super(message);
    this.name = 'SchemaError';
    this.code = ERROR_CODES.VALIDATION_ERROR;
    this.details = details;
  }
}

export function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

export function stripControlChars(str) {
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) out += str[i];
  }
  return out;
}

export function validateScopeId(value, fallback = 'local') {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string' || !SCOPE_RE.test(value)) {
    throw new SchemaError('Invalid scopeId');
  }
  return value;
}

export function validateConversationId(value) {
  if (typeof value !== 'string' || !CONV_RE.test(value)) {
    throw new SchemaError('Invalid conversationId');
  }
  return value;
}

export function isAnnotationId(value) {
  return typeof value === 'string' && ID_RE.test(value);
}

export function validateAnnotationId(value) {
  if (!isAnnotationId(value)) {
    throw new SchemaError('Invalid annotation id');
  }
  return value;
}

export function validateTitle(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new SchemaError('Invalid title');
  return stripControlChars(value).trim().slice(0, MAX_TITLE_LENGTH);
}

export function validateColor(value) {
  if (typeof value !== 'string' || !COLOR_IDS.includes(value)) {
    throw new SchemaError(`Invalid color: ${String(value)}`);
  }
  return value;
}

export function validateNote(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new SchemaError('Invalid note');
  const normalized = value.replace(/\r\n?/g, '\n');
  if (normalized.length > MAX_NOTE_LENGTH) {
    throw new SchemaError(`Note exceeds ${MAX_NOTE_LENGTH} characters`);
  }
  return normalized;
}

export function validateTags(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new SchemaError('Tags must be an array');
  const seen = new Set();
  const result = [];
  for (const raw of value) {
    if (typeof raw !== 'string') throw new SchemaError('Each tag must be a string');
    if (/[\r\n]/.test(raw)) throw new SchemaError('Tag cannot contain newlines');
    const clean = stripControlChars(raw).trim();
    if (!clean) continue;
    if (clean.length > MAX_TAG_LENGTH) {
      throw new SchemaError(`Tag exceeds ${MAX_TAG_LENGTH} characters`);
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      result.push(clean);
    }
    if (result.length > MAX_TAGS_PER_ITEM) {
      throw new SchemaError(`Too many tags (max ${MAX_TAGS_PER_ITEM})`);
    }
  }
  return result;
}

export function validateIsoTimestamp(value, fieldName = 'timestamp') {
  if (typeof value !== 'string' || !value.trim()) {
    throw new SchemaError(`Invalid ${fieldName}`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new SchemaError(`Unparseable ${fieldName}`);
  }
  return new Date(ms).toISOString();
}

export function validateMessageLocator(raw, { expectedScopeId, expectedConversationId, kind } = {}) {
  if (!isPlainObject(raw)) throw new SchemaError('anchor.message must be an object');
  const scopeId = validateScopeId(raw.scopeId ?? expectedScopeId ?? 'local');
  const conversationId = validateConversationId(raw.conversationId ?? expectedConversationId);
  if (expectedScopeId && scopeId !== expectedScopeId) {
    throw new SchemaError('anchor.message.scopeId mismatch');
  }
  if (expectedConversationId && conversationId !== expectedConversationId) {
    throw new SchemaError('anchor.message.conversationId mismatch');
  }

  const allowedRoles = kind === 'bookmark' ? BOOKMARK_ROLES : ROLE_IDS;
  if (typeof raw.role !== 'string' || !allowedRoles.includes(raw.role)) {
    throw new SchemaError(`Invalid anchor.message.role for ${kind || 'annotation'}`);
  }

  const messageIndex = raw.messageIndex;
  if (!Number.isSafeInteger(messageIndex) || messageIndex < 0) {
    throw new SchemaError('anchor.message.messageIndex must be a non-negative safe integer');
  }

  const messageFingerprint = raw.messageFingerprint;
  if (typeof messageFingerprint !== 'string' || !HEX16_RE.test(messageFingerprint)) {
    throw new SchemaError('anchor.message.messageFingerprint must be 16 lowercase hex chars');
  }

  const projectionVersion = raw.projectionVersion ?? PROJECTION_VERSION;
  if (!Number.isSafeInteger(projectionVersion) || projectionVersion < 1) {
    throw new SchemaError('Invalid projectionVersion');
  }

  const messageKey =
    typeof raw.messageKey === 'string' && raw.messageKey.trim()
      ? stripControlChars(raw.messageKey).trim().slice(0, 128)
      : `${raw.role}:${messageFingerprint}`;

  const locator = {
    scopeId,
    conversationId,
    role: raw.role,
    messageKey,
    messageIndex,
    messageFingerprint,
    projectionVersion
  };

  if (raw.conversationIndex != null) {
    if (!Number.isSafeInteger(raw.conversationIndex) || raw.conversationIndex < 0) {
      throw new SchemaError('Invalid conversationIndex');
    }
    locator.conversationIndex = raw.conversationIndex;
  }
  if (raw.turnId !== undefined && raw.turnId !== null && raw.turnId !== '') {
    if (typeof raw.turnId !== 'string' || raw.turnId.length > 128) {
      throw new SchemaError('Invalid turnId');
    }
    locator.turnId = stripControlChars(raw.turnId);
  }
  if (raw.stepIndex !== undefined && raw.stepIndex !== null) {
    if (!Number.isSafeInteger(raw.stepIndex) || raw.stepIndex < 0) {
      throw new SchemaError('Invalid stepIndex');
    }
    locator.stepIndex = raw.stepIndex;
  }
  if (raw.blockIndex !== undefined && raw.blockIndex !== null) {
    if (!Number.isSafeInteger(raw.blockIndex) || raw.blockIndex < 0) {
      throw new SchemaError('Invalid blockIndex');
    }
    locator.blockIndex = raw.blockIndex;
  }
  if (raw.parentMessageKey !== undefined && raw.parentMessageKey !== null && raw.parentMessageKey !== '') {
    if (typeof raw.parentMessageKey !== 'string' || raw.parentMessageKey.length > 128) {
      throw new SchemaError('Invalid parentMessageKey');
    }
    locator.parentMessageKey = stripControlChars(raw.parentMessageKey);
  }

  return locator;
}

export function validateAnchor(raw, { kind, scopeId, conversationId } = {}) {
  if (!isPlainObject(raw)) throw new SchemaError('anchor must be an object');
  if (kind === 'highlight') {
    if (raw.type !== 'text') throw new SchemaError('highlight anchor.type must be "text"');
    const message = validateMessageLocator(raw.message, {
      expectedScopeId: scopeId,
      expectedConversationId: conversationId,
      kind
    });
    if (typeof raw.quote !== 'string' || raw.quote.length < 1 || raw.quote.length > MAX_QUOTE_LENGTH) {
      throw new SchemaError(`anchor.quote must be 1..${MAX_QUOTE_LENGTH} chars`);
    }
    const prefix = typeof raw.prefix === 'string' ? raw.prefix.slice(-MAX_CONTEXT_LENGTH) : '';
    const suffix = typeof raw.suffix === 'string' ? raw.suffix.slice(0, MAX_CONTEXT_LENGTH) : '';
    const { startOffset, endOffset } = raw;
    if (
      !Number.isSafeInteger(startOffset) ||
      !Number.isSafeInteger(endOffset) ||
      startOffset < 0 ||
      endOffset <= startOffset
    ) {
      throw new SchemaError('Invalid half-open [startOffset, endOffset) interval');
    }
    if (endOffset - startOffset !== raw.quote.length) {
      throw new SchemaError(
        `Offset length mismatch: endOffset - startOffset (${endOffset - startOffset}) !== quote.length (${raw.quote.length})`
      );
    }
    return {
      type: 'text',
      message,
      quote: raw.quote,
      prefix,
      suffix,
      startOffset,
      endOffset
    };
  }

  if (kind === 'bookmark') {
    if (raw.type !== 'message') throw new SchemaError('bookmark anchor.type must be "message"');
    const message = validateMessageLocator(raw.message, {
      expectedScopeId: scopeId,
      expectedConversationId: conversationId,
      kind
    });
    const excerpt = typeof raw.excerpt === 'string' ? raw.excerpt.replace(/\r\n?/g, '\n').slice(0, MAX_EXCERPT_LENGTH) : '';
    return {
      type: 'message',
      message,
      excerpt
    };
  }

  throw new SchemaError(`Invalid kind: ${String(kind)}`);
}

export function validateCreateAnnotationInput(raw) {
  if (!isPlainObject(raw)) throw new SchemaError('Annotation input must be an object');
  const kind = raw.kind;
  if (typeof kind !== 'string' || !KIND_IDS.includes(kind)) {
    throw new SchemaError('kind must be "highlight" or "bookmark"');
  }
  const scopeId = validateScopeId(raw.scopeId ?? raw.anchor?.message?.scopeId ?? 'local');
  const conversationId = validateConversationId(raw.conversationId ?? raw.anchor?.message?.conversationId);
  const color = validateColor(raw.color || 'amber');
  const note = validateNote(raw.note);
  const tags = validateTags(raw.tags);
  const anchor = validateAnchor(raw.anchor, { kind, scopeId, conversationId });
  const conversationTitle = validateTitle(raw.conversationTitle);

  return {
    ...(raw.id !== undefined ? { id: validateAnnotationId(raw.id) } : {}),
    scopeId,
    conversationId,
    conversationTitle,
    kind,
    color,
    note,
    tags,
    anchor
  };
}

export function validateUpdateAnnotationInput(raw) {
  if (!isPlainObject(raw)) throw new SchemaError('Update input must be an object');
  const patch = {};
  if (Object.hasOwn(raw, 'color')) patch.color = validateColor(raw.color);
  if (Object.hasOwn(raw, 'note')) patch.note = validateNote(raw.note);
  if (Object.hasOwn(raw, 'tags')) patch.tags = validateTags(raw.tags);
  if (Object.keys(patch).length === 0) {
    throw new SchemaError('At least one of color, note, or tags must be provided');
  }
  return patch;
}

export function validateHotkeyValue(value, fieldName) {
  if (value === null || value === '') return null;
  if (typeof value !== 'string' || !HOTKEY_RE.test(value.trim())) {
    throw new SchemaError(`Invalid hotkey for ${fieldName}: ${String(value)}`);
  }
  return value.trim();
}

export function validateSettingsPatch(raw, current = createDefaultSettings()) {
  if (!isPlainObject(raw)) throw new SchemaError('Settings patch must be an object');
  const next = {
    ...current,
    schemaVersion: SCHEMA_VERSION,
    hotkeys: { ...(current.hotkeys || createDefaultSettings().hotkeys) }
  };

  if (Object.hasOwn(raw, 'language')) {
    if (!['auto', 'zh-CN', 'en'].includes(raw.language)) {
      throw new SchemaError('Invalid language');
    }
    next.language = raw.language;
  }
  if (Object.hasOwn(raw, 'triggerMode')) {
    if (!['selection', 'hotkey'].includes(raw.triggerMode)) {
      throw new SchemaError('Invalid triggerMode');
    }
    next.triggerMode = raw.triggerMode;
  }
  if (Object.hasOwn(raw, 'sortBy')) {
    if (!['createdAt', 'conversation'].includes(raw.sortBy)) throw new SchemaError('Invalid sortBy');
    next.sortBy = raw.sortBy;
  }
  if (Object.hasOwn(raw, 'sortDirection')) {
    if (!['asc', 'desc'].includes(raw.sortDirection)) throw new SchemaError('Invalid sortDirection');
    next.sortDirection = raw.sortDirection;
  }
  if (Object.hasOwn(raw, 'defaultColor')) {
    next.defaultColor = validateColor(raw.defaultColor);
  }
  if (Object.hasOwn(raw, 'highlightIntensity')) {
    if (!['normal', 'high'].includes(raw.highlightIntensity)) {
      throw new SchemaError('Invalid highlightIntensity');
    }
    next.highlightIntensity = raw.highlightIntensity;
  }
  if (Object.hasOwn(raw, 'highContrast')) {
    if (typeof raw.highContrast !== 'boolean') throw new SchemaError('highContrast must be boolean');
    next.highContrast = raw.highContrast;
  }
  if (Object.hasOwn(raw, 'showSummaryPillsByDefault')) {
    if (typeof raw.showSummaryPillsByDefault !== 'boolean') {
      throw new SchemaError('showSummaryPillsByDefault must be boolean');
    }
    next.showSummaryPillsByDefault = raw.showSummaryPillsByDefault;
  }
  if (Object.hasOwn(raw, 'hotkeys')) {
    if (!isPlainObject(raw.hotkeys)) throw new SchemaError('hotkeys must be an object');
    for (const key of ['highlight', 'annotate', 'toggleDrawer']) {
      if (Object.hasOwn(raw.hotkeys, key)) {
        next.hotkeys[key] = validateHotkeyValue(raw.hotkeys[key], key);
      }
    }
  }
  return next;
}

export function validateBackupItem(raw) {
  const base = validateCreateAnnotationInput(raw);
  const id = validateAnnotationId(raw.id);
  const createdAt = validateIsoTimestamp(raw.createdAt, 'createdAt');
  const updatedAt = validateIsoTimestamp(raw.updatedAt, 'updatedAt');
  const itemVersion = raw.itemVersion ?? 1;
  if (!Number.isSafeInteger(itemVersion) || itemVersion < 1) {
    throw new SchemaError('Invalid itemVersion');
  }
  return {
    id,
    scopeId: base.scopeId,
    conversationId: base.conversationId,
    kind: base.kind,
    color: base.color,
    note: base.note,
    tags: base.tags,
    anchor: base.anchor,
    itemVersion,
    createdAt,
    updatedAt
  };
}
