import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AnnotationStore } from '../../lib/store.mjs';
import { CdpHost } from '../../lib/cdp-host.mjs';
import { startAuxServer } from '../../lib/aux-server.mjs';

function isDirectRun() {
  if (!process.argv[1]) return false;
  const norm = p => {
    try { return realpathSync(p); } catch { return p; }
  };
  return norm(fileURLToPath(import.meta.url)) === norm(process.argv[1]);
}

export async function startSidecar({
  env = process.env,
  dbPath,
  backupsPath,
  corruptPath,
  portFile,
  enableCdp = true
} = {}) {
  const store = new AnnotationStore({
    ...(dbPath ? { dbPath } : {}),
    ...(backupsPath ? { backupsPath } : {}),
    ...(corruptPath ? { corruptPath } : {})
  });

  const cdpHost = enableCdp
    ? new CdpHost({
        store,
        ...(portFile ? { portFile } : {}),
        env
      })
    : null;

  const webPort = Number(env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
  const webToken = env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';

  let auxServer = null;
  if (Number.isInteger(webPort) && webPort > 0 && webPort <= 65535) {
    auxServer = await startAuxServer({
      store,
      cdpHost,
      port: webPort,
      token: webToken,
      env
    });
  }

  cdpHost?.start();

  return {
    store,
    cdpHost,
    auxServer,
    async stop() {
      await cdpHost?.stop();
      await auxServer?.close();
      store.close();
    }
  };
}

if (isDirectRun()) {
  let runtime = null;
  const shutdown = async () => {
    try { await runtime?.stop(); } finally { process.exit(0); }
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  startSidecar().then(rt => {
    runtime = rt;
  }).catch(err => {
    console.error('[agy-powertools-mods-annotations] fatal startup error:', err);
    process.exit(1);
  });
}
