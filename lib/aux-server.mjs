import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COLOR_IDS,
  ERROR_CODES,
  MAX_IMPORT_BYTES,
  PROTOCOL_VERSION
} from './shared/constants.mjs';
import { MESSAGES, resolveLanguage } from './i18n.mjs';
import { exportJsonBackup, exportMarkdown, importJsonBackup } from './export-import.mjs';
import { findSidecarPreloadJs } from './paths.mjs';
import { StoreError } from './store.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PANEL_UI_JS = readFileSync(join(HERE, 'shared', 'panel-ui.js'), 'utf8');
const SHARED_STYLES_CSS = readFileSync(join(HERE, 'renderer', 'styles.css'), 'utf8');

export function timingSafeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function isLoopbackRemoteAddress(addr) {
  if (!addr) return true; // Unit tests or synthetic sockets without remoteAddress
  const a = String(addr).trim().toLowerCase();
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

export function isAllowedLoopbackHost(hostHeader) {
  if (typeof hostHeader !== 'string' || !hostHeader) return false;
  const h = hostHeader.trim().toLowerCase();
  // Strip optional :port (preserving bracketed IPv6 [::1])
  let hostname = h;
  if (h.startsWith('[')) {
    const close = h.indexOf(']');
    if (close === -1) return false;
    hostname = h.slice(0, close + 1);
  } else {
    const colon = h.lastIndexOf(':');
    if (colon !== -1) hostname = h.slice(0, colon);
  }
  if (
    hostname === '127.0.0.1' ||
    hostname === 'localhost' ||
    hostname === '[::1]' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.plugin')
  ) {
    return true;
  }
  // Allow Antigravity's internal single-label plugin proxy hostnames (no dots -> blocks external DNS rebinding)
  return /^[a-z0-9][a-z0-9_-]{0,127}$/.test(hostname);
}

export function isAllowedOrigin(originHeader, _port, { requireOrigin = false } = {}) {
  if (originHeader === undefined || originHeader === '') {
    return !requireOrigin;
  }
  const o = String(originHeader).trim();
  if (o.toLowerCase() === 'null') return false;
  try {
    const u = new URL(o);
    if (u.protocol === 'plugin:') {
      return /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(u.hostname);
    }
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      const host = u.hostname.toLowerCase();
      return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]' || host.endsWith('.localhost');
    }
    return false;
  } catch {
    return false;
  }
}

function readBodyUtf8(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new StoreError(ERROR_CODES.PAYLOAD_TOO_LARGE, `Request body exceeds ${maxBytes} bytes`, { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function setSecurityHeaders(res, { contentType = 'application/json; charset=utf-8' } = {}) {
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'"
  );
}

function renderAuxShellHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Annotations</title>
  <link rel="stylesheet" href="./aux-styles.css" />
  <script src="./preload.js"></script>
</head>
<body class="ptmod-annotations-aux-body">
  <div id="ptmod-aux-root"></div>
  <script src="./panel-ui.js"></script>
  <script src="./aux-app.js"></script>
</body>
</html>`;
}

function renderAuxClientJs() {
  const i18nLiteral = JSON.stringify(MESSAGES).replaceAll('<', '\\u003c');
  const colorsLiteral = JSON.stringify(COLOR_IDS);
  return `(() => {
  const MESSAGES = ${i18nLiteral};
  const COLOR_IDS = ${colorsLiteral};

  // Capture initial token from URL once, then strip it from address bar immediately
  const url = new URL(location.href);
  const token = url.searchParams.get('token') || '';
  if (url.searchParams.has('token')) {
    url.searchParams.delete('token');
    try { history.replaceState(null, '', url.pathname + url.search + url.hash); } catch {}
  }

  let latestRevision = -1;
  let sseAbort = null;
  let authFailed = false;
  let panel = null;

  async function apiFetch(path, { method = 'GET', body } = {}) {
    const headers = {};
    if (token) headers['x-sidecar-token'] = token;
    if (body !== undefined) headers['Content-Type'] = 'application/json; charset=utf-8';
    const res = await fetch(path, {
      method,
      headers,
      body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
      cache: 'no-store'
    });
    if (res.status === 401) {
      authFailed = true;
      if (sseAbort) sseAbort.abort();
      panel?.update({ cdpStatus: { state: 'DISCONNECTED', authError: true } });
    }
    return res.json();
  }

  async function fetchFullState() {
    const [stateRes, listRes] = await Promise.all([
      apiFetch('./api/state'),
      apiFetch('./api/annotations?limit=2000')
    ]);
    if (!stateRes?.ok || !listRes?.ok) return;
    if (stateRes.revision < latestRevision) return;
    latestRevision = stateRes.revision;
    document.documentElement.lang = stateRes.resolvedLanguage || 'en';
    panel?.update({
      ...stateRes.result,
      revision: stateRes.revision,
      resolvedLanguage: stateRes.resolvedLanguage,
      items: listRes.result?.items || []
    });
  }

  // Authenticated streaming fetch for SSE (native EventSource cannot send x-sidecar-token header)
  async function startEventStream() {
    let backoffMs = 1000;
    while (!authFailed) {
      sseAbort = new AbortController();
      try {
        const sseHeaders = { Accept: 'text/event-stream' };
        if (token) sseHeaders['x-sidecar-token'] = token;
        const res = await fetch('./events', {
          headers: sseHeaders,
          signal: sseAbort.signal,
          cache: 'no-store'
        });
        if (res.status === 401) {
          authFailed = true;
          panel?.update({ cdpStatus: { state: 'DISCONNECTED', authError: true } });
          return;
        }
        if (!res.ok || !res.body) throw new Error('SSE unavailable');
        backoffMs = 1000;

        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = '';
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += value.replace(/\\r\\n/g, '\\n');
          let sep;
          while ((sep = buffer.indexOf('\\n\\n')) !== -1) {
            const frame = buffer.slice(0, sep);
            buffer = buffer.slice(sep + 2);
            let eventName = 'message';
            const dataLines = [];
            for (const line of frame.split('\\n')) {
              if (!line || line.startsWith(':')) continue;
              if (line.startsWith('event:')) eventName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
            }
            if (!dataLines.length) continue;
            let payload;
            try { payload = JSON.parse(dataLines.join('\\n')); } catch { continue; }
            if (eventName === 'state-changed' || eventName === 'windows-changed' || eventName === 'cdp-status') {
              await fetchFullState();
            }
          }
        }
      } catch (err) {
        if (sseAbort?.signal.aborted || authFailed) return;
      }
      await new Promise(r => setTimeout(r, backoffMs));
      backoffMs = Math.min(15000, backoffMs * 2);
      if (!authFailed) await fetchFullState().catch(() => {});
    }
  }

  window.addEventListener('beforeunload', () => {
    authFailed = true;
    sseAbort?.abort();
  });

  const transport = {
    updateAnnotation: (id, patch, opts = {}) =>
      apiFetch('./api/annotations/' + encodeURIComponent(id), {
        method: 'PATCH',
        body: { protocolVersion: 1, requestId: crypto.randomUUID(), expectedItemVersion: opts.expectedItemVersion, params: patch }
      }),
    deleteAnnotation: (id, opts = {}) =>
      apiFetch('./api/annotations/' + encodeURIComponent(id), {
        method: 'DELETE',
        body: { protocolVersion: 1, requestId: crypto.randomUUID(), expectedItemVersion: opts.expectedItemVersion, params: {} }
      }),
    restoreAnnotation: id =>
      apiFetch('./api/annotations/' + encodeURIComponent(id) + '/restore', {
        method: 'POST',
        body: { protocolVersion: 1, requestId: crypto.randomUUID(), params: {} }
      }),
    updateSettings: patch =>
      apiFetch('./api/settings', {
        method: 'PATCH',
        body: { protocolVersion: 1, requestId: crypto.randomUUID(), params: patch }
      }),
    requestJump: params =>
      apiFetch('./api/actions/jump', {
        method: 'POST',
        body: { protocolVersion: 1, requestId: crypto.randomUUID(), params }
      }),
    requestQuote: params =>
      apiFetch('./api/actions/quote', {
        method: 'POST',
        body: { protocolVersion: 1, requestId: crypto.randomUUID(), params }
      }),
    exportMarkdown: ({ scopeId = '', conversationId = '' } = {}) => {
      const qs = new URLSearchParams();
      if (scopeId) qs.set('scopeId', scopeId);
      if (conversationId) qs.set('conversationId', conversationId);
      return apiFetch('./api/export/markdown?' + qs.toString());
    },
    exportJson: ({ scope = 'all', scopeId = 'local', conversationId = '', includeSettings = false } = {}) => {
      const qs = new URLSearchParams({ scope, scopeId, includeSettings: includeSettings ? '1' : '0' });
      if (conversationId) qs.set('conversationId', conversationId);
      return apiFetch('./api/export/json?' + qs.toString());
    },
    importJson: (rawJson, { mode = 'merge', dryRun = false } = {}) =>
      apiFetch('./api/import/json?mode=' + encodeURIComponent(mode) + '&dryRun=' + (dryRun ? '1' : '0'), {
        method: 'POST',
        body: rawJson
      })
  };

  const root = document.getElementById('ptmod-aux-root');
  panel = globalThis.__ptmodCreateAnnotationsPanel({
    doc: document,
    root,
    mode: 'aux',
    transport,
    messagesByLang: MESSAGES,
    colorIds: COLOR_IDS
  });

  fetchFullState().then(() => startEventStream());
})();`;
}

export function startAuxServer({
  store,
  cdpHost = null,
  port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0),
  token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  env = process.env,
  getHostLanguage = () => ''
} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid Aux server port: ${port}`);
  }
  const cleanToken = typeof token === 'string' ? token.trim() : '';
  const preload = findSidecarPreloadJs({ env });
  const auxClientJs = renderAuxClientJs();
  const sseClients = new Set();
  let sseSeq = 0;

  function currentResolvedLanguage() {
    const settings = store.getSettings();
    const windows = cdpHost?.getWindows?.() || [];
    const pageLang = windows.find(w => w.focused)?.pageLanguage || windows[0]?.pageLanguage || '';
    return resolveLanguage({
      userLanguage: settings.language,
      hostLanguage: getHostLanguage(),
      pageLanguage: pageLang
    });
  }

  function broadcastSse(eventName, data) {
    const id = ++sseSeq;
    const frame = `id: ${id}\nevent: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  const onStoreChange = ev => broadcastSse('state-changed', ev);
  const onWindowsChange = ev => broadcastSse('windows-changed', ev);
  const onCdpStatus = ev => broadcastSse('cdp-status', ev);

  store.on('change', onStoreChange);
  cdpHost?.on?.('windows-changed', onWindowsChange);
  cdpHost?.on?.('status-changed', onCdpStatus);

  const heartbeat = setInterval(() => {
    for (const res of sseClients) {
      try { res.write(': ping\n\n'); } catch { sseClients.delete(res); }
    }
  }, 25_000);
  heartbeat.unref?.();

  let boundPort = port;

  function sendJson(res, statusCode, payload) {
    setSecurityHeaders(res, { contentType: 'application/json; charset=utf-8' });
    res.writeHead(statusCode);
    res.end(JSON.stringify(payload));
  }

  function sendOk(res, requestId, result, statusCode = 200) {
    sendJson(res, statusCode, {
      protocolVersion: PROTOCOL_VERSION,
      requestId: requestId || randomUUID(),
      ok: true,
      revision: store.getRevision(),
      resolvedLanguage: currentResolvedLanguage(),
      result
    });
  }

  function sendError(res, requestId, err) {
    const status = err instanceof StoreError ? err.status : 500;
    const code = err instanceof StoreError ? err.code : ERROR_CODES.INTERNAL_ERROR;
    sendJson(res, status, {
      protocolVersion: PROTOCOL_VERSION,
      requestId: requestId || randomUUID(),
      ok: false,
      revision: store.getRevision(),
      resolvedLanguage: currentResolvedLanguage(),
      error: {
        code,
        message: err?.message || 'Internal error',
        retryable: Boolean(err?.retryable),
        ...(err?.details ? { details: err.details } : {})
      }
    });
  }

  const server = createServer(async (req, res) => {
    const actualPort = server.address()?.port || boundPort;
    if (!isLoopbackRemoteAddress(req.socket?.remoteAddress) || !isAllowedLoopbackHost(req.headers.host)) {
      sendError(res, '', new StoreError(ERROR_CODES.FORBIDDEN, 'Forbidden Host header', { status: 403 }));
      return;
    }

    const url = new URL(req.url || '/', `http://127.0.0.1:${actualPort}`);
    const method = (req.method || 'GET').toUpperCase();

    // Static public shell & assets (zero private data)
    if (method === 'GET' && url.pathname === '/') {
      setSecurityHeaders(res, { contentType: 'text/html; charset=utf-8' });
      res.writeHead(200);
      res.end(renderAuxShellHtml());
      return;
    }
    if (method === 'GET' && url.pathname === '/preload.js') {
      setSecurityHeaders(res, { contentType: 'application/javascript; charset=utf-8' });
      res.writeHead(200);
      res.end(preload.content || '/* sidecar_sdk preload unavailable; using built-in theme fallback */\n');
      return;
    }
    if (method === 'GET' && url.pathname === '/aux-styles.css') {
      setSecurityHeaders(res, { contentType: 'text/css; charset=utf-8' });
      res.writeHead(200);
      res.end(SHARED_STYLES_CSS);
      return;
    }
    if (method === 'GET' && url.pathname === '/panel-ui.js') {
      setSecurityHeaders(res, { contentType: 'application/javascript; charset=utf-8' });
      res.writeHead(200);
      res.end(PANEL_UI_JS);
      return;
    }
    if (method === 'GET' && url.pathname === '/aux-app.js') {
      setSecurityHeaders(res, { contentType: 'application/javascript; charset=utf-8' });
      res.writeHead(200);
      res.end(auxClientJs);
      return;
    }

    // Strict Origin & Token auth for all /api/* and /events
    const isMutation = method !== 'GET';
    if (!isAllowedOrigin(req.headers.origin, actualPort, { requireOrigin: false })) {
      sendError(res, '', new StoreError(ERROR_CODES.FORBIDDEN, 'Forbidden Origin', { status: 403 }));
      return;
    }
    if (isMutation && req.headers.origin === 'null') {
      sendError(res, '', new StoreError(ERROR_CODES.FORBIDDEN, 'Null Origin rejected', { status: 403 }));
      return;
    }

    const rawToken = req.headers['x-sidecar-token'];
    const providedToken = Array.isArray(rawToken) ? rawToken[0] : (rawToken || '');
    if (!cleanToken || !timingSafeTokenEqual(providedToken, cleanToken)) {
      sendError(res, '', new StoreError(ERROR_CODES.UNAUTHORIZED, 'Invalid or missing x-sidecar-token', { status: 401 }));
      return;
    }

    // Streaming SSE endpoint
    if (method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff'
      });
      res.write(`id: ${++sseSeq}\nevent: ready\ndata: ${JSON.stringify({ revision: store.getRevision() })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    let requestId = '';
    try {
      if (method === 'GET' && url.pathname === '/api/state') {
        const summary = store.getStateSummary();
        sendOk(res, requestId, {
          ...summary,
          cdpStatus: cdpHost?.getStatus?.() || { state: 'DISCONNECTED', remoteSsh: false },
          windows: cdpHost?.getWindows?.({ includePositions: true }) || [],
          defaultWindowId: cdpHost?.getDefaultWindowId?.() || ''
        });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/annotations') {
        const hasNoteParam = url.searchParams.get('hasNote');
        const hasNote = hasNoteParam === '1' ? true : hasNoteParam === '0' ? false : null;
        const result = store.queryAnnotations({
          scopeId: url.searchParams.get('scopeId') || '',
          conversationId: url.searchParams.get('conversationId') || '',
          color: url.searchParams.get('color') || '',
          kind: url.searchParams.get('kind') || '',
          tag: url.searchParams.get('tag') || '',
          q: url.searchParams.get('q') || '',
          hasNote,
          limit: Number(url.searchParams.get('limit') || 500),
          offset: Number(url.searchParams.get('offset') || 0)
        });
        sendOk(res, requestId, result);
        return;
      }

      if (method === 'GET' && url.pathname === '/api/export/markdown') {
        const md = exportMarkdown(store, {
          scopeId: url.searchParams.get('scopeId') || '',
          conversationId: url.searchParams.get('conversationId') || '',
          lang: currentResolvedLanguage()
        });
        sendOk(res, requestId, { markdown: md });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/export/json') {
        const backup = exportJsonBackup(store, {
          scope: url.searchParams.get('scope') === 'conversation' ? 'conversation' : 'all',
          scopeId: url.searchParams.get('scopeId') || 'local',
          conversationId: url.searchParams.get('conversationId') || '',
          includeSettings: url.searchParams.get('includeSettings') === '1'
        });
        sendOk(res, requestId, { backup });
        return;
      }

      if (method === 'POST' && url.pathname === '/api/import/json') {
        const raw = await readBodyUtf8(req, MAX_IMPORT_BYTES);
        const mode = url.searchParams.get('mode') === 'replace' ? 'replace' : 'merge';
        const dryRun = url.searchParams.get('dryRun') === '1';
        const report = importJsonBackup(store, raw, { mode, dryRun });
        sendOk(res, requestId, report);
        return;
      }

      const rawBody = isMutation ? await readBodyUtf8(req, 2 * 1024 * 1024) : '';
      let envelope = {};
      if (rawBody.trim()) {
        try {
          envelope = JSON.parse(rawBody);
        } catch {
          throw new StoreError(ERROR_CODES.VALIDATION_ERROR, 'Invalid JSON body', { status: 400 });
        }
      }
      requestId = typeof envelope.requestId === 'string' ? envelope.requestId : '';
      const params = envelope.params !== undefined ? envelope.params : envelope;

      if (method === 'POST' && url.pathname === '/api/annotations') {
        const created = store.createAnnotation(params, {
          idempotencyKey: envelope.idempotencyKey || '',
          expectedRevision: envelope.expectedRevision
        });
        sendOk(res, requestId, created, 201);
        return;
      }

      const restoreMatch = url.pathname.match(/^\/api\/annotations\/([^/]+)\/restore$/);
      if (method === 'POST' && restoreMatch) {
        const id = decodeURIComponent(restoreMatch[1]);
        const restored = store.restoreAnnotation(id);
        sendOk(res, requestId, restored);
        return;
      }

      const itemMatch = url.pathname.match(/^\/api\/annotations\/([^/]+)$/);
      if (itemMatch) {
        const id = decodeURIComponent(itemMatch[1]);
        if (method === 'PATCH') {
          const updated = store.updateAnnotation(id, params, {
            expectedItemVersion: envelope.expectedItemVersion,
            expectedRevision: envelope.expectedRevision
          });
          sendOk(res, requestId, updated);
          return;
        }
        if (method === 'DELETE') {
          const deleted = store.deleteAnnotation(id, {
            expectedItemVersion: envelope.expectedItemVersion,
            expectedRevision: envelope.expectedRevision
          });
          sendOk(res, requestId, deleted);
          return;
        }
      }

      if (method === 'PATCH' && url.pathname === '/api/settings') {
        const updated = store.updateSettings(params);
        sendOk(res, requestId, updated);
        return;
      }

      if (method === 'POST' && url.pathname === '/api/actions/jump') {
        if (!cdpHost) {
          throw new StoreError(ERROR_CODES.WINDOW_MISMATCH, 'CDP host is not active', { status: 503 });
        }
        const op = await cdpHost.requestJump(params);
        sendOk(res, requestId, op);
        return;
      }

      if (method === 'POST' && url.pathname === '/api/actions/quote') {
        if (!cdpHost) {
          throw new StoreError(ERROR_CODES.WINDOW_MISMATCH, 'CDP host is not active', { status: 503 });
        }
        const ack = await cdpHost.requestQuote(params);
        sendOk(res, requestId, ack);
        return;
      }

      sendError(res, requestId, new StoreError(ERROR_CODES.NOT_FOUND, 'Endpoint not found', { status: 404 }));
    } catch (err) {
      sendError(res, requestId, err);
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      boundPort = server.address().port;
      resolve({
        port: boundPort,
        origin: `http://127.0.0.1:${boundPort}`,
        server,
        broadcastSse,
        async close() {
          clearInterval(heartbeat);
          store.off('change', onStoreChange);
          cdpHost?.off?.('windows-changed', onWindowsChange);
          cdpHost?.off?.('status-changed', onCdpStatus);
          for (const res of sseClients) {
            try { res.end(); } catch {}
          }
          sseClients.clear();
          await new Promise(r => server.close(() => r()));
        }
      });
    });
  });
}
