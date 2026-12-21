export const PLUGIN_ID = 'agy-powertools-mods-annotations';
export const PLUGIN_VERSION = '0.1.3';
export const PROTOCOL_VERSION = 1;
export const SCHEMA_VERSION = 1;
export const PROJECTION_VERSION = 1;
export const DB_USER_VERSION = 1;

export const CSS_PREFIX = 'ptmod-annotations';
export const DATA_ROOT_ATTR = 'data-ptmod-annotations-root';
export const DATA_IGNORE_ATTR = 'data-ptmod-annotations-ignore';
export const CDP_BINDING_NAME = '__ptmodAnnotationsHost';
export const CLIENT_GLOBAL_NAME = '__ptmodAnnotationsClient';

export const UNDO_WINDOW_MS = 8000;
export const JUMP_TIMEOUT_MS = 12000;
export const MAX_IMPORT_BYTES = 50 * 1024 * 1024; // 50 MiB UTF-8
export const MAX_ACTIVE_ITEMS = 100_000;
export const MAX_NOTE_LENGTH = 16_000;
export const MAX_QUOTE_LENGTH = 8_000;
export const MAX_EXCERPT_LENGTH = 240;
export const MAX_CONTEXT_LENGTH = 48;
export const MAX_TITLE_LENGTH = 256;
export const MAX_SIDEBAR_TITLES = 100;
export const MAX_TAGS_PER_ITEM = 12;
export const MAX_TAG_LENGTH = 32;

export const COLOR_IDS = Object.freeze(['amber', 'emerald', 'sky', 'rose', 'violet']);
export const ROLE_IDS = Object.freeze(['agent', 'user', 'thinking']);
export const BOOKMARK_ROLES = Object.freeze(['agent', 'user']);
export const KIND_IDS = Object.freeze(['highlight', 'bookmark']);
export const ANCHOR_STATES = Object.freeze([
  'anchored',
  'pending',
  'hidden',
  'ambiguous',
  'orphaned',
  'conflict'
]);

export const COLOR_PALETTE = Object.freeze({
  amber: {
    id: 'amber',
    lightNormal: 'rgba(251, 191, 36, 0.44)',
    lightHigh: 'rgba(251, 191, 36, 0.58)',
    darkNormal: 'rgba(245, 158, 11, 0.32)',
    darkHigh: 'rgba(245, 158, 11, 0.46)',
    accentLight: '#B45309',
    accentDark: '#FBBF24'
  },
  emerald: {
    id: 'emerald',
    lightNormal: 'rgba(52, 211, 153, 0.36)',
    lightHigh: 'rgba(52, 211, 153, 0.50)',
    darkNormal: 'rgba(16, 185, 129, 0.30)',
    darkHigh: 'rgba(16, 185, 129, 0.44)',
    accentLight: '#047857',
    accentDark: '#34D399'
  },
  sky: {
    id: 'sky',
    lightNormal: 'rgba(56, 189, 248, 0.36)',
    lightHigh: 'rgba(56, 189, 248, 0.50)',
    darkNormal: 'rgba(14, 165, 233, 0.30)',
    darkHigh: 'rgba(14, 165, 233, 0.44)',
    accentLight: '#0369A1',
    accentDark: '#38BDF8'
  },
  rose: {
    id: 'rose',
    lightNormal: 'rgba(251, 113, 133, 0.34)',
    lightHigh: 'rgba(251, 113, 133, 0.48)',
    darkNormal: 'rgba(244, 63, 94, 0.30)',
    darkHigh: 'rgba(244, 63, 94, 0.44)',
    accentLight: '#BE123C',
    accentDark: '#FB7185'
  },
  violet: {
    id: 'violet',
    lightNormal: 'rgba(167, 139, 250, 0.34)',
    lightHigh: 'rgba(167, 139, 250, 0.48)',
    darkNormal: 'rgba(139, 92, 246, 0.32)',
    darkHigh: 'rgba(139, 92, 246, 0.46)',
    accentLight: '#6D28D9',
    accentDark: '#A78BFA'
  }
});

export function defaultHotkeysForPlatform(platform = typeof process !== 'undefined' ? process.platform : 'darwin') {
  if (platform === 'darwin') {
    return {
      highlight: 'Ctrl+Shift+H',
      annotate: 'Ctrl+Shift+N',
      toggleDrawer: 'Ctrl+Shift+A'
    };
  }
  return {
    highlight: 'Alt+H',
    annotate: 'Alt+N',
    toggleDrawer: 'Alt+A'
  };
}

export function createDefaultSettings(platform = typeof process !== 'undefined' ? process.platform : 'darwin') {
  return {
    schemaVersion: SCHEMA_VERSION,
    language: 'auto',
    triggerMode: 'selection',
    sortBy: 'createdAt',
    sortDirection: 'desc',
    defaultColor: 'amber',
    highlightIntensity: 'normal',
    highContrast: false,
    showSummaryPillsByDefault: true,
    hotkeys: defaultHotkeysForPlatform(platform)
  };
}

export const ERROR_CODES = Object.freeze({
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  REVISION_CONFLICT: 'REVISION_CONFLICT',
  OVERLAP: 'OVERLAP',
  BOOKMARK_EXISTS: 'BOOKMARK_EXISTS',
  NOT_FOUND: 'NOT_FOUND',
  WINDOW_MISMATCH: 'WINDOW_MISMATCH',
  STORAGE_READ_ONLY: 'STORAGE_READ_ONLY',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  RATE_LIMITED: 'RATE_LIMITED',
  LIMIT_EXCEEDED: 'LIMIT_EXCEEDED',
  INTERNAL_ERROR: 'INTERNAL_ERROR'
});

export const HIGHLIGHT_NAMES = Object.freeze([
  ...COLOR_IDS.map(c => `${CSS_PREFIX}-${c}`),
  ...COLOR_IDS.map(c => `${CSS_PREFIX}-${c}-noted`),
  `${CSS_PREFIX}-pulse`
]);

export const EXCLUDED_SELECTORS = Object.freeze([
  '[data-testid="tool-group-collapsible"]',
  '[data-testid="worked-for-collapsible"]',
  '[data-testid="cascade-system-message-toolbar"]',
  '[data-testid="agent-input-box"]',
  '[aria-label="Message input"]',
  '[data-testid="subagent-tab-conversation"]',
  '[data-testid="side-question-tab-conversation"]',
  '[data-agy-powertools-root]',
  '[data-agy-ext-root]',
  '[data-agy-translate-root]',
  '[data-agy-translate-hidden]',
  '[data-agy-editor-slot]',
  `[${DATA_ROOT_ATTR}]`,
  `[${DATA_IGNORE_ATTR}]`
]);
