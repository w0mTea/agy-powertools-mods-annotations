import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import { buildRendererBundle, CdpHost } from '../lib/cdp-host.mjs';
import { AnnotationStore } from '../lib/store.mjs';
import { sha256Hex16 } from '../lib/shared/projection.mjs';

const original = 'Original passage in a much older reply.';
const quote = 'Original passage';
const fingerprint = sha256Hex16(original);
const message = {
  conversationId: 'chat', scopeId: 'local', role: 'agent', messageIndex: 0,
  messageKey: 'agent:' + fingerprint, messageFingerprint: fingerprint
};
const items = [
  { id: 'highlight', kind: 'highlight', conversationId: 'chat', color: 'amber',
    anchor: { type: 'text', message, quote, startOffset: 0, endOffset: quote.length } },
  { id: 'bookmark', kind: 'bookmark', conversationId: 'chat',
    anchor: { type: 'message', message, excerpt: quote } }
].map(item => ({ ...item, scopeId: 'local', createdAt: '2026-01-01T00:00:00Z' }));

// Run the injected bundle with the host's paginated DOM and RPC boundary.
function element(attrs = {}) {
  return {
    nodeType: 1, tagName: 'DIV', isConnected: true, style: {}, classList: { contains: () => false },
    setAttribute(k, v) { attrs[k] = v; }, getAttribute: k => attrs[k] ?? null,
    removeAttribute(k) { delete attrs[k]; }, closest: () => null,
    children: [], get firstChild() { return this.children[0]; },
    appendChild(node) { this.children.push(node); },
    removeChild(node) { this.children.splice(this.children.indexOf(node), 1); },
    findAll(tag) {
      return [...(this.tagName === tag ? [this] : []), ...this.children.flatMap(node => node.findAll(tag))];
    },
    addEventListener(type, cb) { this[type] = cb; },
    append() {}, remove() {}, contains: () => false, attachShadow: () => element(),
    querySelector: () => null, querySelectorAll: () => []
  };
}

async function mount(t, pages, {
  latest = 'Original passage quoted in a later reply.', detached = false, initialPath = '/c/chat',
  host, sidebar = []
} = {}) {
  const scrolled = [];
  const viewport = {
    clientHeight: 600, scrollTop: 10000, getBoundingClientRect: () => ({ top: 100 }),
    scrollTo({ top }) { this.scrollTop = top; }
  };
  function reply(text) {
    const block = element({ 'data-testid': 'agent-response' });
    const body = element();
    body.childNodes = [{ nodeType: 3, data: text }];
    body.closest = sel => sel.includes('autoscroll-viewport') ? viewport : null;
    block.querySelector = sel => sel.includes('planner-response-text') ? body : null;
    block.getBoundingClientRect = () => ({ top: -9000, width: 300, height: 100 });
    block.scrollIntoView = () => scrolled.push(text);
    return block;
  }

  let notify;
  const rows = [reply(latest)];
  const view = element({ 'data-cascade-id': initialPath.split('/')[2] || 'conversation' });
  const spacer = element();
  spacer.scrollIntoView = () => {
    rows.push(reply(original));
    detached = false;
    notify([{ type: 'childList', target: view }]);
  };
  const older = element({ 'aria-disabled': String(!pages.length) });
  let loads = 0;
  older.click = () => {
    loads++;
    older.setAttribute('aria-busy', 'true');
    const text = pages.shift();
    if (!text) return; // stalled response
    setTimeout(() => {
      rows.unshift(reply(text));
      older.setAttribute('aria-disabled', String(!pages.length));
      older.removeAttribute('aria-busy');
      notify([{ type: 'childList', target: view }]);
    }, 10);
  };
  view.querySelectorAll = sel => {
    if (sel.includes('agent-response')) return rows;
    if (sel.includes('load-older-messages-button')) return [older];
    if (sel.includes('detached-window-spacer') && detached) return [spacer];
    return [];
  };
  const doc = {
    documentElement: element(), createElement: tag => Object.assign(element(), { tagName: tag }),
    createElementNS: () => element(),
    querySelector: sel => sidebar.find(row => sel.includes(`[data-cascade-id="${row.getAttribute('data-cascade-id')}"]`)),
    querySelectorAll: sel => sel.includes('conversation-view') ? [view] : sel.includes('conversation-row-') ? sidebar : [],
    createRange: () => ({
      setStart() {}, setEnd() {}, getClientRects: () => [{ top: 480, left: 10, width: 150, height: 20 }]
    }),
    addEventListener(type, cb) { this[type] = cb; }, removeEventListener() {}
  };
  const ack = Promise.withResolvers();
  const contexts = [];
  const env = {
    document: doc, location: { hostname: 'localhost', pathname: initialPath }, CSS: { escape: s => s },
    TextEncoder, setInterval, clearInterval, clearTimeout, addEventListener() {}, removeEventListener() {},
    setTimeout(fn, ms) { return setTimeout(fn, ms).unref(); },
    requestAnimationFrame: cb => setTimeout(cb, 0), cancelAnimationFrame: clearTimeout,
    MutationObserver: class { constructor(cb) { notify = cb; } observe() {} disconnect() {} },
    __ptmodAnnotationsHost(raw) {
      if (host) {
        return host.handleRendererRpc({
          windowId: 'win', executionContextId: 1, verifiedContextId: 1, rawPayload: raw
        }).then(payload => env.__ptmodAnnotationsClient.onHostMessage({ type: 'rpcResponse', payload }));
      }
      const { method, params, requestId } = JSON.parse(raw);
      if (method === 'ackJump') ack.resolve(params);
      if (method === 'reportWindowContext') contexts.push(params.conversationId);
      const result = method === 'getWindowSnapshot' ? {
        items, settings: { showSummaryPillsByDefault: false, hotkeys: { toggleDrawer: 'Alt+A' } },
        defaultWindowId: 'win',
        windows: [{ windowId: 'win', scopeId: 'local', conversationId: initialPath.split('/')[2] || null }]
      } : {};
      env.__ptmodAnnotationsClient.onHostMessage({ type: 'rpcResponse', payload: { requestId, ok: true, revision: 1, result } });
    }
  };
  env.window = env.top = env;
  if (host) {
    host.windows.set('win', { windowId: 'win', scopeId: 'local' });
    host._broadcastToAllWindows = (type, payload) => env.__ptmodAnnotationsClient.onHostMessage({ type, payload });
  }
  runInNewContext(buildRendererBundle({ windowId: 'win', generation: 1 }).source, env);
  const client = env.__ptmodAnnotationsClient;
  t.after(() => client.dispose());
  let states, drawer;
  const createPanel = env.__ptmodCreateAnnotationsPanel;
  env.__ptmodCreateAnnotationsPanel = options => {
    states = options.anchorStatesMap;
    drawer = options.root;
    return createPanel(options);
  };
  await delay(15);
  const toggleDrawer = () => doc.keydown({ code: 'KeyA', altKey: true, preventDefault() {} });
  toggleDrawer();
  return {
    states, scrolled, viewport, contexts, toggleDrawer, location: env.location, loads: () => loads,
    allSessions: () => drawer.findAll('button').filter(b => b.getAttribute('role') === 'tab')[1].click({}),
    groupTitles: () => drawer.findAll('span').map(el => el.textContent).filter(text => /^▾ /.test(text)).sort(),
    search: value => drawer.findAll('input')[0].input({ target: { value } }),
    async report() { doc.visibilitychange(); await delay(15); },
    async receiveStaleSnapshot() {
      client.onHostMessage({ type: 'stateChanged' });
      await delay(15);
    },
    currentTab: () => drawer.findAll('button').find(b => b.getAttribute('role') === 'tab').textContent,
    excerpts: () => drawer.findAll('blockquote').map(el => el.textContent),
    async navigate(path) {
      env.location.pathname = path;
      view.setAttribute('data-cascade-id', path.split('/')[2] || 'conversation');
      notify([{ type: 'childList', target: view }]);
      await delay(15);
    },
    jump(annotationId, operationId = 'op', ttl = 2000) {
      client.onHostMessage({ type: 'jumpToAnnotation', payload: {
        operationId, annotationId, conversationId: 'chat', expiresAt: Date.now() + ttl
      } });
      return Promise.race([ack.promise, delay(3000, null, { ref: false })]);
    }
  };
}

test('All Sessions picks up active and inactive renames without an annotation edit', async t => {
  const store = new AnnotationStore({ dbPath: ':memory:' });
  const host = new CdpHost({ store });
  t.after(async () => { await host.stop(); store.close(); });
  store.updateSettings({ showSummaryPillsByDefault: false, hotkeys: { toggleDrawer: 'Alt+A' } });
  function sidebarRow(id, title) {
    const row = element({ 'data-cascade-id': id });
    row.link = element({ 'aria-label': title });
    row.querySelector = sel => {
      if (sel.includes('inline-edit-input')) return row.editor;
      if (sel === 'span.truncate.inline-block') return row.label;
      return sel.startsWith('a[') ? row.link : null;
    };
    return row;
  }
  const current = sidebarRow('chat', 'Before');
  const other = sidebarRow('other', 'Old name');
  const sidebar = [current, other, sidebarRow('unrelated', 'Ignore me')];
  for (const row of [current, other]) {
    const conversationId = row.getAttribute('data-cascade-id');
    store.createAnnotation({
      scopeId: 'local', conversationId, conversationTitle: row.link.getAttribute('aria-label'),
      kind: 'bookmark', color: 'sky', tags: [], note: '',
      anchor: { type: 'message', message: { ...message, conversationId, projectionVersion: 1 }, excerpt: conversationId }
    });
  }
  const ui = await mount(t, [], { host, sidebar });
  ui.allSessions();
  assert.deepEqual(ui.groupTitles(), ['▾ Before', '▾ Old name']);
  const before = store.queryAnnotations();
  current.link.setAttribute('aria-label', 'Renamed active');
  await ui.report();
  assert.deepEqual(ui.groupTitles(), ['▾ Old name', '▾ Renamed active']);
  other.editor = element();
  other.link.setAttribute('aria-label', 'Unfinished draft');
  await ui.report();
  assert.deepEqual(ui.groupTitles(), ['▾ Old name', '▾ Renamed active']);
  other.editor = null;
  other.label = { textContent: 'Renamed other' };
  await ui.report();
  assert.deepEqual(ui.groupTitles(), ['▾ Renamed active', '▾ Renamed other']);
  ui.search('Renamed other');
  assert.deepEqual(ui.excerpts(), ['other']);
  ui.search('Old name');
  assert.deepEqual(ui.excerpts(), []);
  await ui.report();
  assert.equal(store.getRevision(), before.revision + 2);
  assert.deepEqual(store.queryAnnotations().items, before.items);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n, 2);

  // A second window reports a rename before the first window's sidebar catches up.
  ui.search('');
  store.upsertConversation({ conversationId: 'other', title: 'Another window' });
  await delay(15);
  await ui.report();
  assert.deepEqual(ui.groupTitles(), ['▾ Another window', '▾ Renamed active']);
  assert.equal(store.getRevision(), before.revision + 3);
});

test('drawer follows a restored conversation after startup and after leaving and reopening it', async t => {
  const ui = await mount(t, [], { initialPath: '/', latest: original });
  assert.equal(ui.currentTab(), '当前会话 (0)');
  await ui.navigate('/c/chat');
  assert.equal(ui.currentTab(), '当前会话 (2)');
  assert.deepEqual(ui.excerpts(), [quote, quote]);
  await ui.navigate('/c/other');
  assert.equal(ui.currentTab(), '当前会话 (0)');
  assert.deepEqual(ui.excerpts(), []);
  await ui.navigate('/');
  await ui.navigate('/c/chat');
  assert.equal(ui.currentTab(), '当前会话 (2)');
  assert.deepEqual(ui.contexts, [null, 'chat', 'other', null, 'chat']);
});

test('opening the drawer after a switch ignores an old window snapshot, including late responses', async t => {
  const ui = await mount(t, [original], { initialPath: '/c/other' });
  ui.toggleDrawer();
  await ui.navigate('/c/chat');
  ui.toggleDrawer();
  assert.equal(ui.currentTab(), '当前会话 (2)');
  await ui.receiveStaleSnapshot();
  assert.deepEqual(ui.excerpts(), [quote, quote]);
  assert.equal(ui.states.get('highlight'), 'pending');
  assert.equal((await ui.jump('highlight')).status, 'completed');
  assert.deepEqual(ui.scrolled, [original]);
});

test('history loads until the exact highlight appears, even with a matching quote already mounted', async t => {
  const ui = await mount(t, ['intermediate', original, 'earliest']);
  assert.equal(ui.states.get('highlight'), 'pending');
  assert.equal(ui.states.get('bookmark'), 'pending');
  assert.equal((await ui.jump('highlight')).status, 'completed');
  assert.equal(ui.loads(), 2);
  assert.deepEqual(ui.scrolled, [original]);
  assert.equal(ui.viewport.scrollTop, 10080);
  assert.equal(ui.states.get('highlight'), 'anchored');
});

test('a jump to a bookmark survives a duplicate claim and stops at the last page', async t => {
  const ui = await mount(t, [original]);
  const result = ui.jump('bookmark');
  ui.jump('bookmark');
  assert.equal((await result).status, 'completed');
  assert.deepEqual(ui.scrolled, [original]);
  assert.equal(ui.loads(), 1);
});

test('switching conversations cancels an in-flight lookup', async t => {
  const ui = await mount(t, ['middle', original]);
  const result = ui.jump('highlight');
  ui.location.pathname = '/c/other';
  assert.equal((await result).status, 'cancelled');
  assert.equal(ui.loads(), 1);
  assert.deepEqual(ui.scrolled, []);
});

test('a stalled history request times out without declaring the original text changed', async t => {
  const ui = await mount(t, [null]);
  assert.equal((await ui.jump('bookmark', 'op', 150)).status, 'failed');
  assert.equal(ui.loads(), 1);
  assert.equal(ui.states.get('bookmark'), 'pending');
  assert.deepEqual(ui.scrolled, []);
});

test('a later jump supersedes the pending one without another page request', async t => {
  const ui = await mount(t, [original]);
  ui.jump('highlight', 'first');
  const result = await ui.jump('bookmark', 'second');
  assert.equal(result.operationId, 'second');
  assert.equal(result.status, 'completed');
  assert.deepEqual(ui.scrolled, [original]);
  assert.equal(ui.loads(), 1);
});

test('a detached history window can load a newer target', async t => {
  const ui = await mount(t, [], { detached: true });
  assert.equal(ui.states.get('highlight'), 'pending');
  assert.equal((await ui.jump('highlight')).status, 'completed');
  assert.deepEqual(ui.scrolled, [original]);
  assert.equal(ui.loads(), 0);
});

test('a genuinely missing passage is orphaned only after history is exhausted', async t => {
  const ui = await mount(t, ['first reply'], { latest: 'last reply' });
  assert.equal(ui.states.get('highlight'), 'pending');
  assert.equal((await ui.jump('highlight')).status, 'failed');
  assert.equal(ui.states.get('highlight'), 'orphaned');
  assert.equal(ui.states.get('bookmark'), 'orphaned');
  assert.equal(ui.loads(), 1);
  assert.deepEqual(ui.scrolled, []);
});
