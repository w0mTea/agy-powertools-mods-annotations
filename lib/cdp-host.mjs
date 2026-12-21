import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CDP_BINDING_NAME,
  CLIENT_GLOBAL_NAME,
  COLOR_IDS,
  ERROR_CODES,
  JUMP_TIMEOUT_MS,
  MAX_SIDEBAR_TITLES,
  MAX_TITLE_LENGTH,
  PLUGIN_VERSION,
  PROTOCOL_VERSION
} from './shared/constants.mjs';
import { MESSAGES, resolveLanguage } from './i18n.mjs';
import { exportMarkdown } from './export-import.mjs';
import { devToolsPortFile, isRemoteSshEnvironment } from './paths.mjs';
import { StoreError } from './store.mjs';
import { isAnnotationId } from './schema.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MAX_RPC_PAYLOAD_BYTES = 1024 * 1024; // 1 MiB
const RATE_LIMIT_WINDOW_MS = 1000;
const RATE_LIMIT_MAX_REQ = 60;

// Only pass annotation IDs and numeric positions from the renderer to the Aux Pane.
function readPositions(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter(([id, pos]) =>
    isAnnotationId(id) &&
    Array.isArray(pos) && pos.length === 3 && pos.every(Number.isSafeInteger) &&
    pos[0] >= 0 && pos[1] >= 0 && pos[2] >= -1
  ));
}

export const ALLOWED_CDP_METHODS = new Set([
  'Page.enable',
  'Page.getFrameTree',
  'Page.addScriptToEvaluateOnNewDocument',
  'Page.removeScriptToEvaluateOnNewDocument',
  'Page.createIsolatedWorld',
  'Runtime.enable',
  'Runtime.addBinding',
  'Runtime.removeBinding',
  'Runtime.evaluate',
  'Runtime.callFunctionOn'
]);

// Least-privilege renderer RPC allowlist (explicitly excludes full JSON backup & destructive import)
export const RENDERER_RPC_ALLOWLIST = new Set([
  'getWindowSnapshot',
  'queryAnnotations',
  'reportWindowContext',
  'claimPendingJump',
  'createAnnotation',
  'updateAnnotation',
  'deleteAnnotation',
  'restoreAnnotation',
  'updateSettings',
  'requestJump',
  'ackJump',
  'requestQuote',
  'ackQuote',
  'exportCurrentMarkdown'
]);

export function isLoopbackHostname(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

export function isAllowedLoopbackUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol)) return false;
    return isLoopbackHostname(u.hostname);
  } catch {
    return false;
  }
}

export function isHubPageTarget(target) {
  if (!target || target.type !== 'page') return false;
  if (!target.webSocketDebuggerUrl || !isAllowedLoopbackUrl(target.webSocketDebuggerUrl)) return false;
  if (!target.url || !isAllowedLoopbackUrl(target.url)) return false;
  try {
    const u = new URL(target.url);
    if (u.pathname.startsWith('/devtools/')) return false;
    return true;
  } catch {
    return false;
  }
}

export function readDevToolsPortFile(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const lines = readFileSync(filePath, 'utf8')
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(Boolean);
    const port = Number.parseInt(lines[0] || '', 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { port, wsPath: lines[1] || '' };
  } catch {
    return null;
  }
}

export function connectCdpSocket(wsUrl, { timeoutMs = 4000 } = {}) {
  if (!isAllowedLoopbackUrl(wsUrl)) {
    return Promise.reject(new Error('Refusing non-loopback CDP WebSocket URL'));
  }
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl);
    const pending = new Map();
    const listeners = new Set();
    let seq = 0;

    const timer = setTimeout(() => {
      try { socket.close(); } catch {}
      reject(new Error('CDP connection timeout'));
    }, timeoutMs);

    const cleanupPending = reason => {
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error(reason));
      }
      pending.clear();
    };

    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('CDP WebSocket error'));
    });

    socket.addEventListener('close', () => cleanupPending('CDP WebSocket closed'));

    socket.addEventListener('message', event => {
      let msg;
      try { msg = JSON.parse(String(event.data)); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        clearTimeout(p.timer);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
        else p.resolve(msg.result);
      } else {
        for (const fn of listeners) fn(msg);
      }
    });

    socket.addEventListener('open', () => {
      clearTimeout(timer);
      resolve({
        socket,
        onEvent(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        send(method, params = {}) {
          if (!ALLOWED_CDP_METHODS.has(method)) {
            return Promise.reject(new Error(`CDP method not in allowlist: ${method}`));
          }
          if (socket.readyState !== WebSocket.OPEN) {
            return Promise.reject(new Error('CDP WebSocket not open'));
          }
          return new Promise((res, rej) => {
            const id = ++seq;
            const t = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`CDP ${method} timed out`));
            }, 8000);
            pending.set(id, { resolve: res, reject: rej, timer: t });
            socket.send(JSON.stringify({ id, method, params }));
          });
        },
        close() {
          cleanupPending('CDP client closed');
          try { socket.close(); } catch {}
        }
      });
    });
  });
}

function stripEsmSyntaxForBundle(code) {
  return code
    .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^\s*export\s+(?=const|let|var|function|class)/gm, '')
    .replace(/^\s*export\s*\{[\s\S]*?\};?\s*$/gm, '');
}

export function buildRendererBundle({ windowId, generation }) {
  const constantsCode = stripEsmSyntaxForBundle(readFileSync(join(HERE, 'shared', 'constants.mjs'), 'utf8'));
  const projectionCode = stripEsmSyntaxForBundle(readFileSync(join(HERE, 'shared', 'projection.mjs'), 'utf8'));
  const anchorCode = stripEsmSyntaxForBundle(readFileSync(join(HERE, 'shared', 'anchor.mjs'), 'utf8'));
  const panelUiCode = readFileSync(join(HERE, 'shared', 'panel-ui.js'), 'utf8');
  const composerCode = readFileSync(join(HERE, 'renderer', 'composer.js'), 'utf8');
  const clientCode = readFileSync(join(HERE, 'renderer', 'client.js'), 'utf8');
  const stylesCss = readFileSync(join(HERE, 'renderer', 'styles.css'), 'utf8');

  const rawBody = [
    constantsCode,
    projectionCode,
    anchorCode,
    panelUiCode,
    composerCode,
    clientCode
  ].join('\n;\n');

  const bundleHash = createHash('sha256')
    .update(rawBody)
    .update(stylesCss)
    .digest('hex')
    .slice(0, 16);

  const bootPayload = JSON.stringify({
    version: PLUGIN_VERSION,
    bundleHash,
    windowId,
    generation,
    bindingName: CDP_BINDING_NAME,
    clientGlobal: CLIENT_GLOBAL_NAME,
    messagesByLang: MESSAGES,
    colorIds: COLOR_IDS,
    stylesCss
  }).replaceAll('<', '\\u003c');

  const source = `(() => {
  try {
    if (window !== window.top) return;
    const h = String(location.hostname || '').toLowerCase();
    if (h !== '127.0.0.1' && h !== 'localhost' && h !== '::1' && h !== '[::1]') return;
    const BOOT = ${bootPayload};
    const prev = globalThis[${JSON.stringify(CLIENT_GLOBAL_NAME)}];
    if (prev && prev.version === BOOT.version && prev.bundleHash === BOOT.bundleHash && prev.generation === BOOT.generation && prev.active) {
      return;
    }
    if (prev && typeof prev.dispose === 'function') {
      try { prev.dispose(); } catch {}
    }
    ${rawBody}
    if (typeof globalThis.__ptmodMountAnnotationsClient === 'function') {
      globalThis.__ptmodMountAnnotationsClient(BOOT);
    }
  } catch {}
})();`;

  return { source, bundleHash };
}

export class CdpHost extends EventEmitter {
  constructor({
    store,
    portFile = devToolsPortFile(),
    env = process.env,
    pollIntervalMs = 3000,
    connectFn = connectCdpSocket,
    fetchTargetsFn = null,
    getHostLanguage = () => ''
  } = {}) {
    super();
    this.store = store;
    this.portFile = portFile;
    this.env = env;
    this.pollIntervalMs = pollIntervalMs;
    this.connectFn = connectFn;
    this.fetchTargetsFn = fetchTargetsFn;
    this.getHostLanguage = getHostLanguage;

    this.remoteSsh = isRemoteSshEnvironment({ env });
    this.state = this.remoteSsh ? 'DISCONNECTED' : 'DISCOVERING';
    this.activePort = 0;
    this.pollTimer = null;
    this.stopped = false;

    // targetId -> AttachedTarget
    this.targets = new Map();
    this.attachingTargets = new Set();
    // windowId -> WindowContext
    this.windows = new Map();
    // windowId -> JumpTask
    this.pendingJumps = new Map();
    // operationId -> { resolve, timer }
    this.pendingQuotes = new Map();
    // windowId -> timestamps[]
    this.rateBuckets = new Map();

    this._onStoreChange = ev => this._broadcastToAllWindows('stateChanged', ev);
    this.store.on('change', this._onStoreChange);
  }

  getStatus() {
    return {
      state: this.state,
      port: this.activePort || null,
      attachedWindows: this.windows.size,
      remoteSsh: this.remoteSsh
    };
  }

  getWindows({ includePositions = false } = {}) {
    return [...this.windows.values()]
      .map(w => ({
        windowId: w.windowId,
        targetId: w.targetId,
        generation: w.generation,
        scopeId: w.scopeId,
        conversationId: w.conversationId,
        conversationTitle: w.conversationTitle,
        ...(includePositions ? { positions: w.positions } : {}),
        pageLanguage: w.pageLanguage,
        focused: w.focused,
        visible: w.visible,
        lastSeenAt: w.lastSeenAt
      }))
      .sort((a, b) => Number(b.focused) - Number(a.focused) || b.lastSeenAt - a.lastSeenAt);
  }

  getDefaultWindowId() {
    const list = this.getWindows();
    return list[0]?.windowId || '';
  }

  _setState(next) {
    if (this.state === next) return;
    this.state = next;
    this.emit('status-changed', this.getStatus());
  }

  _resolvedLanguage(windowId = '') {
    const settings = this.store.getSettings();
    const win = windowId ? this.windows.get(windowId) : null;
    const pageLang = win?.pageLanguage || this.getWindows()[0]?.pageLanguage || '';
    return resolveLanguage({
      userLanguage: settings.language,
      hostLanguage: this.getHostLanguage(),
      pageLanguage: pageLang
    });
  }

  start() {
    if (this.remoteSsh) {
      this._setState('DISCONNECTED');
      return;
    }
    this.stopped = false;
    void this._pollOnce();
    this.pollTimer = setInterval(() => void this._pollOnce(), this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  async stop() {
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.store.off('change', this._onStoreChange);
    for (const p of this.pendingQuotes.values()) {
      clearTimeout(p.timer);
      p.resolve({ status: 'editor-unavailable' });
    }
    this.pendingQuotes.clear();
    for (const targetId of [...this.targets.keys()]) {
      await this._detachTarget(targetId);
    }
    this._setState('DISCONNECTED');
  }

  async _fetchTargets(port) {
    if (this.fetchTargetsFn) return this.fetchTargetsFn(port);
    const listUrl = `http://127.0.0.1:${port}/json/list`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const res = await fetch(listUrl, { signal: controller.signal, redirect: 'error' });
      if (!res.ok) return [];
      const data = await res.json();
      return Array.isArray(data) ? data : [];
    } finally {
      clearTimeout(timer);
    }
  }

  async _pollOnce() {
    if (this.stopped || this.remoteSsh) return;
    const info = readDevToolsPortFile(this.portFile);
    if (!info) {
      this.activePort = 0;
      if (this.targets.size === 0) this._setState('DISCOVERING');
      return;
    }

    if (this.activePort && this.activePort !== info.port) {
      for (const targetId of [...this.targets.keys()]) {
        await this._detachTarget(targetId);
      }
    }

    this._setState(this.targets.size > 0 ? 'READY' : 'PROBING');
    let list;
    try {
      list = await this._fetchTargets(info.port);
    } catch {
      if (this.targets.size === 0) this._setState('RETRY');
      return;
    }
    this.activePort = info.port;

    const hubTargets = list.filter(isHubPageTarget);
    const liveIds = new Set(hubTargets.map(t => t.id));

    for (const targetId of [...this.targets.keys()]) {
      if (!liveIds.has(targetId)) {
        await this._detachTarget(targetId);
      }
    }

    for (const target of hubTargets) {
      if (this.targets.has(target.id) || this.attachingTargets.has(target.id)) continue;
      await this._attachTarget(target);
    }

    this._setState(this.targets.size > 0 ? 'READY' : 'DISCOVERING');
  }

  async _attachTarget(target) {
    this.attachingTargets.add(target.id);
    this._setState('ATTACHING');
    let client = null;
    try {
      client = await this.connectFn(target.webSocketDebuggerUrl);
      const windowId = `win_${target.id.slice(0, 16)}`;
      const generation = Date.now();

      const attached = {
        targetId: target.id,
        windowId,
        generation,
        client,
        mainFrameId: '',
        verifiedContextId: null,
        scriptIdentifier: '',
        url: target.url
      };

      // Register execution context & navigation listeners BEFORE Runtime.enable (P0-02)
      client.onEvent(msg => this._onCdpEvent(attached, msg));

      await client.send('Page.enable');
      const frameTree = await client.send('Page.getFrameTree');
      attached.mainFrameId = frameTree?.frameTree?.frame?.id || '';

      await client.send('Runtime.enable');
      await client.send('Runtime.addBinding', { name: CDP_BINDING_NAME });

      const { source } = buildRendererBundle({ windowId, generation });
      const added = await client.send('Page.addScriptToEvaluateOnNewDocument', { source });
      attached.scriptIdentifier = added?.identifier || '';

      this.targets.set(target.id, attached);
      this.windows.set(windowId, {
        windowId,
        targetId: target.id,
        frameId: attached.mainFrameId,
        executionContextId: attached.verifiedContextId,
        generation,
        scopeId: 'local',
        conversationId: null,
        conversationTitle: '',
        pageLanguage: '',
        focused: true,
        visible: true,
        lastSeenAt: Date.now()
      });

      client.socket.addEventListener('close', () => {
        void this._detachTarget(target.id);
      });

      await client.send('Runtime.evaluate', {
        expression: source,
        ...(attached.verifiedContextId ? { contextId: attached.verifiedContextId } : {}),
        returnByValue: false
      });

      this.emit('windows-changed', { windows: this.getWindows() });
    } catch {
      try { client?.close(); } catch {}
    } finally {
      this.attachingTargets.delete(target.id);
    }
  }

  async _detachTarget(targetId) {
    const attached = this.targets.get(targetId);
    if (!attached) return;
    this.targets.delete(targetId);
    this.windows.delete(attached.windowId);
    this.rateBuckets.delete(attached.windowId);

    try {
      if (attached.scriptIdentifier) {
        await attached.client.send('Page.removeScriptToEvaluateOnNewDocument', {
          identifier: attached.scriptIdentifier
        });
      }
      await attached.client.send('Runtime.removeBinding', { name: CDP_BINDING_NAME });
      if (attached.verifiedContextId) {
        await attached.client.send('Runtime.evaluate', {
          contextId: attached.verifiedContextId,
          expression: `globalThis[${JSON.stringify(CLIENT_GLOBAL_NAME)}]?.dispose?.()`
        });
      }
    } catch {
      // Socket may already be closed
    } finally {
      attached.client.close();
    }

    this.emit('windows-changed', { windows: this.getWindows() });
    if (this.targets.size === 0 && !this.stopped) {
      this._setState('DISCOVERING');
    }
  }

  _onCdpEvent(attached, msg) {
    if (!msg || !msg.method) return;
    if (msg.method === 'Runtime.executionContextCreated') {
      const ctx = msg.params?.context;
      const aux = ctx?.auxData || {};
      const origin = String(ctx?.origin || '');
      if (
        aux.isDefault === true &&
        aux.frameId === attached.mainFrameId &&
        isAllowedLoopbackUrl(origin)
      ) {
        attached.verifiedContextId = ctx.id;
        const win = this.windows.get(attached.windowId);
        if (win) {
          win.executionContextId = ctx.id;
          win.generation = Date.now();
        }
      }
      return;
    }

    if (msg.method === 'Runtime.executionContextDestroyed') {
      if (msg.params?.executionContextId === attached.verifiedContextId) {
        attached.verifiedContextId = null;
        const win = this.windows.get(attached.windowId);
        if (win) win.executionContextId = null;
      }
      return;
    }

    if (msg.method === 'Runtime.executionContextsCleared') {
      attached.verifiedContextId = null;
      const win = this.windows.get(attached.windowId);
      if (win) win.executionContextId = null;
      return;
    }

    if (msg.method === 'Page.frameNavigated') {
      const frame = msg.params?.frame;
      if (frame && frame.id === attached.mainFrameId) {
        if (!isAllowedLoopbackUrl(frame.url)) {
          attached.verifiedContextId = null;
          const win = this.windows.get(attached.windowId);
          if (win) win.executionContextId = null;
        }
      }
      return;
    }

    if (msg.method === 'Runtime.bindingCalled') {
      if (msg.params?.name !== CDP_BINDING_NAME) return;
      void this._handleBindingCall(attached, msg.params);
    }
  }

  async _handleBindingCall(attached, params) {
    const response = await this.handleRendererRpc({
      windowId: attached.windowId,
      executionContextId: params.executionContextId,
      verifiedContextId: attached.verifiedContextId,
      rawPayload: params.payload
    });
    if (response && attached.verifiedContextId && params.executionContextId === attached.verifiedContextId) {
      await this._pushToAttached(attached, 'rpcResponse', response);
    }
  }

  _checkRateLimit(windowId) {
    const now = Date.now();
    const bucket = (this.rateBuckets.get(windowId) || []).filter(ts => now - ts < RATE_LIMIT_WINDOW_MS);
    if (bucket.length >= RATE_LIMIT_MAX_REQ) return false;
    bucket.push(now);
    this.rateBuckets.set(windowId, bucket);
    return true;
  }

  // Testable pure RPC gate enforcing P0-02 context isolation, payload limits, rate limit & least privilege
  async handleRendererRpc({ windowId, executionContextId, verifiedContextId, rawPayload }) {
    if (!verifiedContextId || executionContextId !== verifiedContextId) {
      return {
        protocolVersion: PROTOCOL_VERSION,
        requestId: '',
        ok: false,
        revision: this.store.getRevision(),
        error: { code: ERROR_CODES.FORBIDDEN, message: 'Untrusted execution context', retryable: false }
      };
    }

    if (typeof rawPayload !== 'string' || Buffer.byteLength(rawPayload, 'utf8') > MAX_RPC_PAYLOAD_BYTES) {
      return {
        protocolVersion: PROTOCOL_VERSION,
        requestId: '',
        ok: false,
        revision: this.store.getRevision(),
        error: { code: ERROR_CODES.PAYLOAD_TOO_LARGE, message: 'RPC payload too large', retryable: false }
      };
    }

    if (!this._checkRateLimit(windowId)) {
      return {
        protocolVersion: PROTOCOL_VERSION,
        requestId: '',
        ok: false,
        revision: this.store.getRevision(),
        error: { code: ERROR_CODES.RATE_LIMITED, message: 'Too many RPC requests', retryable: true }
      };
    }

    let req;
    try {
      req = JSON.parse(rawPayload);
    } catch {
      return {
        protocolVersion: PROTOCOL_VERSION,
        requestId: '',
        ok: false,
        revision: this.store.getRevision(),
        error: { code: ERROR_CODES.VALIDATION_ERROR, message: 'Malformed RPC JSON', retryable: false }
      };
    }

    const requestId = typeof req?.requestId === 'string' ? req.requestId : '';
    const method = typeof req?.method === 'string' ? req.method : '';
    const params = req?.params && typeof req.params === 'object' ? req.params : {};

    if (!RENDERER_RPC_ALLOWLIST.has(method)) {
      return {
        protocolVersion: PROTOCOL_VERSION,
        requestId,
        ok: false,
        revision: this.store.getRevision(),
        error: { code: ERROR_CODES.FORBIDDEN, message: `Method not permitted for renderer: ${method}`, retryable: false }
      };
    }

    try {
      const result = await this._dispatchRpcMethod(windowId, method, params, req);
      return {
        protocolVersion: PROTOCOL_VERSION,
        requestId,
        ok: true,
        revision: this.store.getRevision(),
        resolvedLanguage: this._resolvedLanguage(windowId),
        result
      };
    } catch (err) {
      const code = err instanceof StoreError ? err.code : ERROR_CODES.INTERNAL_ERROR;
      return {
        protocolVersion: PROTOCOL_VERSION,
        requestId,
        ok: false,
        revision: this.store.getRevision(),
        resolvedLanguage: this._resolvedLanguage(windowId),
        error: {
          code,
          message: err?.message || 'RPC error',
          retryable: Boolean(err?.retryable),
          ...(err?.details ? { details: err.details } : {})
        }
      };
    }
  }

  async _dispatchRpcMethod(windowId, method, params, req) {
    const win = this.windows.get(windowId);

    switch (method) {
      case 'reportWindowContext': {
        if (win) {
          const prevConv = win.conversationId;
          const prevTitle = win.conversationTitle;
          const prevScope = win.scopeId;
          win.scopeId = typeof params.scopeId === 'string' && params.scopeId ? params.scopeId : 'local';
          win.conversationId = typeof params.conversationId === 'string' && params.conversationId ? params.conversationId : null;
          const sameConversation = prevConv === win.conversationId && prevScope === win.scopeId;
          const reportedTitle = typeof params.conversationTitle === 'string' ? params.conversationTitle.trim().slice(0, MAX_TITLE_LENGTH) : '';
          win.conversationTitle = reportedTitle || (sameConversation ? prevTitle : '');
          win.positions = readPositions(params.positions);
          win.pageLanguage = typeof params.pageLanguage === 'string' ? params.pageLanguage.slice(0, 32) : '';
          win.focused = Boolean(params.focused);
          win.visible = params.visible !== false;
          win.lastSeenAt = Date.now();

          const titleChanged = win.conversationId && reportedTitle && (!sameConversation || prevTitle !== reportedTitle);
          const sidebarTitles = Array.isArray(params.sidebarTitles) ? params.sidebarTitles.slice(0, MAX_SIDEBAR_TITLES) : [];
          if (titleChanged || sidebarTitles.length) {
            try {
              this.store.upsertConversation({
                scopeId: win.scopeId,
                conversationId: titleChanged ? win.conversationId : null,
                title: titleChanged ? win.conversationTitle : '',
                sidebarTitles
              });
            } catch {
              // Ignore read-only mode on title sync
            }
          }

          // Cancel pending jump if user manually navigated to a different conversation
          const pending = this.pendingJumps.get(windowId);
          if (pending && prevConv && win.conversationId && win.conversationId !== prevConv && win.conversationId !== pending.conversationId) {
            pending.status = 'cancelled';
            this.pendingJumps.delete(windowId);
          }

          this.emit('windows-changed', { windows: this.getWindows() });
        }
        return { windowId, acknowledged: true };
      }

      case 'getWindowSnapshot': {
        const summary = this.store.getStateSummary();
        const itemsRes = this.store.queryAnnotations({ limit: 2000 });
        return {
          ...summary,
          cdpStatus: this.getStatus(),
          windows: this.getWindows(),
          defaultWindowId: windowId,
          items: itemsRes.items
        };
      }

      case 'queryAnnotations':
        return this.store.queryAnnotations(params);

      case 'createAnnotation':
        return this.store.createAnnotation(params, {
          idempotencyKey: req.idempotencyKey || '',
          expectedRevision: req.expectedRevision
        });

      case 'updateAnnotation':
        return this.store.updateAnnotation(params.id, params.patch || params, {
          expectedItemVersion: req.expectedItemVersion,
          expectedRevision: req.expectedRevision
        });

      case 'deleteAnnotation':
        return this.store.deleteAnnotation(params.id, {
          expectedItemVersion: req.expectedItemVersion,
          expectedRevision: req.expectedRevision
        });

      case 'restoreAnnotation':
        return this.store.restoreAnnotation(params.id);

      case 'updateSettings':
        return this.store.updateSettings(params);

      case 'requestJump':
        return this.requestJump({ ...params, targetWindowId: windowId });

      case 'claimPendingJump': {
        const task = this.pendingJumps.get(windowId);
        if (!task) return { jump: null };
        if (Date.now() > task.expiresAt) {
          task.status = 'failed';
          this.pendingJumps.delete(windowId);
          return { jump: null };
        }
        task.status = 'resolving-anchor';
        return { jump: { ...task } };
      }

      case 'ackJump': {
        const task = this.pendingJumps.get(windowId);
        if (task && task.operationId === params.operationId) {
          task.status = params.status || 'completed';
          if (['completed', 'failed', 'cancelled'].includes(task.status)) {
            this.pendingJumps.delete(windowId);
          }
        }
        return { acknowledged: true };
      }

      case 'requestQuote':
        return this.requestQuote({ ...params, targetWindowId: windowId });

      case 'ackQuote': {
        const p = this.pendingQuotes.get(params.operationId);
        if (p) {
          clearTimeout(p.timer);
          this.pendingQuotes.delete(params.operationId);
          p.resolve({ status: params.status || 'unsupported' });
        }
        return { acknowledged: true };
      }

      case 'exportCurrentMarkdown': {
        const activeConv = win?.conversationId || params.conversationId || '';
        const scopeId = win?.scopeId || params.scopeId || 'local';
        const markdown = exportMarkdown(this.store, {
          scopeId: activeConv ? scopeId : '',
          conversationId: activeConv,
          lang: this._resolvedLanguage(windowId)
        });
        return { markdown };
      }

      default:
        throw new StoreError(ERROR_CODES.FORBIDDEN, `Unsupported RPC: ${method}`, { status: 403 });
    }
  }

  _resolveTargetWindow(requestedWindowId) {
    if (requestedWindowId) {
      const win = this.windows.get(requestedWindowId);
      if (!win) {
        throw new StoreError(ERROR_CODES.WINDOW_MISMATCH, 'Target window not found', { status: 409 });
      }
      return win;
    }
    const list = this.getWindows();
    if (list.length === 0) {
      throw new StoreError(ERROR_CODES.WINDOW_MISMATCH, 'No Antigravity window attached', { status: 503 });
    }
    if (list.length > 1) {
      throw new StoreError(
        ERROR_CODES.WINDOW_MISMATCH,
        'Multiple Antigravity windows open; explicit targetWindowId is required',
        { status: 409, details: { windows: list.map(w => w.windowId) } }
      );
    }
    return this.windows.get(list[0].windowId);
  }

  async requestJump({ targetWindowId = '', scopeId = 'local', conversationId, annotationId }) {
    const win = this._resolveTargetWindow(targetWindowId);
    const attached = this.targets.get(win.targetId);

    const prev = this.pendingJumps.get(win.windowId);
    if (prev) prev.status = 'cancelled';

    const task = {
      operationId: randomUUID(),
      targetWindowId: win.windowId,
      expectedGeneration: win.generation,
      scopeId,
      conversationId,
      annotationId,
      status: 'requested',
      expiresAt: Date.now() + JUMP_TIMEOUT_MS
    };
    this.pendingJumps.set(win.windowId, task);

    if (attached && attached.verifiedContextId) {
      task.status = win.conversationId === conversationId ? 'resolving-anchor' : 'navigating';
      await this._pushToAttached(attached, 'jumpToAnnotation', task);
    }
    return { operationId: task.operationId, status: task.status, targetWindowId: win.windowId };
  }

  async requestQuote({ targetWindowId = '', expectedConversationId = '', annotationId = '', text = '' }) {
    const win = this._resolveTargetWindow(targetWindowId);
    if (expectedConversationId && win.conversationId && win.conversationId !== expectedConversationId) {
      return { status: 'wrong-conversation' };
    }
    const attached = this.targets.get(win.targetId);
    if (!attached || !attached.verifiedContextId) {
      return { status: 'editor-unavailable' };
    }

    const operationId = randomUUID();
    const ackPromise = new Promise(resolve => {
      const timer = setTimeout(() => {
        this.pendingQuotes.delete(operationId);
        resolve({ status: 'editor-unavailable' });
      }, 4000);
      this.pendingQuotes.set(operationId, { resolve, timer });
    });

    await this._pushToAttached(attached, 'quoteToComposer', {
      operationId,
      targetWindowId: win.windowId,
      expectedConversationId: expectedConversationId || win.conversationId || '',
      expectedGeneration: win.generation,
      annotationId,
      text
    });

    return ackPromise;
  }

  async _pushToAttached(attached, eventType, payload) {
    if (!attached?.client || !attached.verifiedContextId) return;
    // Safe JSON data dispatch to fixed global receiver (no raw user code interpolation)
    const msgJson = JSON.stringify({ type: eventType, payload }).replaceAll('<', '\\u003c');
    const expr = `globalThis[${JSON.stringify(CLIENT_GLOBAL_NAME)}]?.onHostMessage?.(${msgJson})`;
    try {
      await attached.client.send('Runtime.evaluate', {
        contextId: attached.verifiedContextId,
        expression: expr,
        returnByValue: false
      });
    } catch {
      // Context may have navigated away; ignored cleanly
    }
  }

  _broadcastToAllWindows(eventType, payload) {
    for (const attached of this.targets.values()) {
      void this._pushToAttached(attached, eventType, payload);
    }
  }
}
