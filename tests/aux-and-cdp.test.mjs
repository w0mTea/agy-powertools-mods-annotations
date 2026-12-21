import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnnotationStore } from '../lib/store.mjs';
import { isAllowedLoopbackHost, isAllowedOrigin, startAuxServer, timingSafeTokenEqual } from '../lib/aux-server.mjs';
import { CdpHost, buildRendererBundle } from '../lib/cdp-host.mjs';
import { ERROR_CODES } from '../lib/shared/constants.mjs';

function makeEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'ptmod-ann-net-'));
  const store = new AnnotationStore({
    dbPath: join(dir, 'annotations.db'),
    backupsPath: join(dir, 'backups'),
    corruptPath: join(dir, 'corrupt')
  });
  return { dir, store };
}

test('Aux server enforces token length-safe auth, Origin checks, empty shell, and streaming fetch SSE', async () => {
  assert.equal(timingSafeTokenEqual('short', 'much-longer-secret-token'), false);
  assert.equal(timingSafeTokenEqual('same-secret', 'same-secret'), true);

  // Host & Origin validation supports Antigravity plugin:// proxy and loopback proxies while blocking external domains
  assert.equal(isAllowedLoopbackHost('127.0.0.1:43210'), true);
  assert.equal(isAllowedLoopbackHost('localhost'), true);
  assert.equal(isAllowedLoopbackHost('agy-powertools-mods-annotations--annotations'), true);
  assert.equal(isAllowedLoopbackHost('evil.example:8080'), false);
  assert.equal(isAllowedOrigin('plugin://agy-powertools-mods-annotations--annotations'), true);
  assert.equal(isAllowedOrigin('http://127.0.0.1:51234'), true);
  assert.equal(isAllowedOrigin('null'), false);
  assert.equal(isAllowedOrigin('http://evil.example'), false);

  const { dir, store } = makeEnv();
  const token = 'secret-sidecar-token-12345';
  const cdpHost = new CdpHost({ store, portFile: join(dir, 'missing-port') });
  const aux = await startAuxServer({ store, cdpHost, port: 0, token });

  try {
    // 1. Create a private note first, then verify GET / shell leaks ZERO private data
    store.createAnnotation({
      scopeId: 'local',
      conversationId: 'conv-priv',
      conversationTitle: 'Secret Title',
      kind: 'highlight',
      color: 'amber',
      note: 'CANARY_TOP_SECRET_NOTE_9876',
      tags: ['private'],
      anchor: {
        type: 'text',
        message: {
          scopeId: 'local',
          conversationId: 'conv-priv',
          role: 'agent',
          messageKey: 'agent:aaaaaaaaaaaaaaaa',
          messageIndex: 0,
          messageFingerprint: 'aaaaaaaaaaaaaaaa',
          projectionVersion: 1
        },
        quote: 'secret quote',
        prefix: '',
        suffix: '',
        startOffset: 0,
        endOffset: 12
      }
    });

    const shellRes = await fetch(`${aux.origin}/`);
    assert.equal(shellRes.status, 200);
    const shellHtml = await shellRes.text();
    assert.equal(shellHtml.includes('CANARY_TOP_SECRET_NOTE_9876'), false);
    assert.equal(shellRes.headers.get('cache-control'), 'no-store');

    // 2. Missing / bad token -> 401
    const unauth = await fetch(`${aux.origin}/api/state`);
    assert.equal(unauth.status, 401);

    // 3. Cross-origin rejected -> 403
    const evilOrigin = await fetch(`${aux.origin}/api/state`, {
      headers: { 'x-sidecar-token': token, Origin: 'http://evil.example' }
    });
    assert.equal(evilOrigin.status, 403);

    // 4. Authorized GET /api/state works
    const okRes = await fetch(`${aux.origin}/api/state`, {
      headers: { 'x-sidecar-token': token }
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.ok, true);
    assert.equal(okJson.result.totalItems, 1);

    // 5. Authenticated streaming fetch SSE receives ready + state-changed event
    const ac = new AbortController();
    const sseRes = await fetch(`${aux.origin}/events`, {
      headers: { Accept: 'text/event-stream', 'x-sidecar-token': token },
      signal: ac.signal
    });
    assert.equal(sseRes.status, 200);

    const reader = sseRes.body.pipeThrough(new TextDecoderStream()).getReader();
    const first = await reader.read();
    assert.ok(first.value.includes('event: ready'));

    store.updateSettings({ highlightIntensity: 'high' });
    const second = await reader.read();
    assert.ok(second.value.includes('event: state-changed'));

    const revision = store.getRevision();
    const renamed = { conversationId: 'conv-priv', title: 'Updated private title' };
    store.upsertConversation(renamed);
    assert.equal(store.getRevision(), revision + 1);
    const renameEvent = await reader.read();
    assert.match(renameEvent.value, /event: state-changed/);
    assert.match(renameEvent.value, /conversation-renamed/);
    assert.ok(!renameEvent.value.includes(renamed.title));
    store.upsertConversation(renamed);
    store.upsertConversation({ ...renamed, title: '  ' });
    assert.equal(store.getRevision(), revision + 1);
    const refreshed = await fetch(`${aux.origin}/api/state`, { headers: { 'x-sidecar-token': token } });
    assert.equal((await refreshed.json()).result.conversations[0].title, renamed.title);
    ac.abort();
  } finally {
    await aux.close();
    await cdpHost.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CdpHost enforces execution context isolation, least-privilege RPC, multi-window routing, and jump state machine', async () => {
  const { dir, store } = makeEnv();
  const host = new CdpHost({ store, portFile: join(dir, 'missing-port') });

  try {
    // Register two simulated windows
    host.windows.set('win_A', {
      windowId: 'win_A', targetId: 'tA', frameId: 'fA', executionContextId: 10, generation: 1,
      scopeId: 'local', conversationId: 'conv-A', conversationTitle: 'A', pageLanguage: 'zh-CN',
      focused: true, visible: true, lastSeenAt: Date.now()
    });
    host.windows.set('win_B', {
      windowId: 'win_B', targetId: 'tB', frameId: 'fB', executionContextId: 20, generation: 2,
      scopeId: 'local', conversationId: 'conv-B', conversationTitle: 'B', pageLanguage: 'en',
      focused: false, visible: true, lastSeenAt: Date.now() - 1000
    });

    // 1. Untrusted execution context rejected (P0-02)
    const badCtx = await host.handleRendererRpc({
      windowId: 'win_A',
      executionContextId: 999,
      verifiedContextId: 10,
      rawPayload: JSON.stringify({ requestId: 'r1', method: 'getWindowSnapshot', params: {} })
    });
    assert.equal(badCtx.ok, false);
    assert.equal(badCtx.error.code, ERROR_CODES.FORBIDDEN);

    // 2. High-privilege importJson / exportJson forbidden from renderer RPC (P0-02 least privilege)
    const privRpc = await host.handleRendererRpc({
      windowId: 'win_A',
      executionContextId: 10,
      verifiedContextId: 10,
      rawPayload: JSON.stringify({ requestId: 'r2', method: 'importJson', params: {} })
    });
    assert.equal(privRpc.ok, false);
    assert.equal(privRpc.error.code, ERROR_CODES.FORBIDDEN);

    // 3. Multi-window ambiguous quote without targetWindowId rejected (P0-04)
    await assert.rejects(
      () => host.requestQuote({ text: 'private quote' }),
      err => err.code === ERROR_CODES.WINDOW_MISMATCH
    );

    // 4. Sidecar-owned jump survives page reload via claimPendingJump & cancels on manual nav (P1-14)
    const jmp = await host.requestJump({
      targetWindowId: 'win_A',
      scopeId: 'local',
      conversationId: 'conv-target',
      annotationId: 'ann_12345678'
    });
    assert.ok(jmp.operationId);

    const claimed = await host.handleRendererRpc({
      windowId: 'win_A',
      executionContextId: 10,
      verifiedContextId: 10,
      rawPayload: JSON.stringify({ requestId: 'r3', method: 'claimPendingJump', params: {} })
    });
    assert.equal(claimed.ok, true);
    assert.equal(claimed.result.jump.operationId, jmp.operationId);

    // User manually navigates away -> pending jump cancelled
    await host.handleRendererRpc({
      windowId: 'win_A',
      executionContextId: 10,
      verifiedContextId: 10,
      rawPayload: JSON.stringify({
        requestId: 'r4',
        method: 'reportWindowContext',
        params: {
          conversationId: 'conv-other', focused: true,
          positions: { ann_12345678: [2, 0, -1], ann_98765432: [1, 0, 'invalid'], bad: [0, 0, 0] }
        }
      })
    });
    assert.deepEqual(host.getWindows({ includePositions: true })[0].positions, { ann_12345678: [2, 0, -1] });
    assert.equal(host.getWindows()[0].positions, undefined);
    const afterNav = await host.handleRendererRpc({
      windowId: 'win_A',
      executionContextId: 10,
      verifiedContextId: 10,
      rawPayload: JSON.stringify({ requestId: 'r5', method: 'claimPendingJump', params: {} })
    });
    assert.equal(afterNav.result.jump, null);

    // 5. Renderer bundle compiles cleanly as valid JavaScript
    const { source, bundleHash } = buildRendererBundle({ windowId: 'win_A', generation: 1 });
    assert.equal(bundleHash.length, 16);
    assert.doesNotThrow(() => new Function(source));
  } finally {
    await host.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
