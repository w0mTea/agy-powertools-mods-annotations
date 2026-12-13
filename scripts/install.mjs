import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_ID } from '../lib/shared/constants.mjs';
import { antigravityUserDataDir, pluginInstallDir } from '../lib/paths.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_ID_RE = /^agy-powertools-mods-[a-z0-9][a-z0-9-]{0,47}$/;
const RUNTIME_ENTRIES = ['plugin.json', 'package.json', 'LICENSE', 'assets', 'lib', 'sidecars'];

function isPathInside(root, target) {
  const rel = relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !resolve(root, rel).startsWith('..');
}

function assertNodeSqliteAvailable() {
  const builtin = process.getBuiltinModule?.('node:sqlite');
  if (!builtin?.DatabaseSync) {
    throw new Error('Node.js >= 22.13 with built-in node:sqlite is required to run this plugin.');
  }
}

export function installPlugin({
  sourceRoot = REPO_ROOT,
  home = homedir(),
  env = process.env,
  platform = process.platform,
  sidecarCommand = ''
} = {}) {
  assertNodeSqliteAvailable();

  const manifestPath = join(sourceRoot, 'plugin.json');
  const rawManifest = readFileSync(manifestPath, 'utf8');
  if (Buffer.byteLength(rawManifest, 'utf8') > 32 * 1024) {
    throw new Error('plugin.json exceeds 32 KiB companion mod limit');
  }
  const manifest = JSON.parse(rawManifest);
  if (!MANIFEST_ID_RE.test(manifest.name || '') || manifest.name !== PLUGIN_ID) {
    throw new Error(`Invalid companion mod plugin.json name: ${manifest.name}`);
  }

  const destDir = pluginInstallDir({ home, env });
  const pluginsParent = dirname(destDir);
  mkdirSync(pluginsParent, { recursive: true });
  const realParent = realpathSync(pluginsParent);

  if (existsSync(destDir)) {
    const st = lstatSync(destDir);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlinked plugin directory: ${destDir}`);
    }
    const realDest = realpathSync(destDir);
    if (!isPathInside(realParent, realDest)) {
      throw new Error(`Install path escapes plugins root: ${destDir}`);
    }
  } else {
    mkdirSync(destDir, { recursive: true });
  }

  // Real in-place file copy (never rmSync whole destDir while Antigravity is watching, and never symlink)
  for (const entry of RUNTIME_ENTRIES) {
    const src = join(sourceRoot, entry);
    if (!existsSync(src)) {
      throw new Error(`Missing required runtime file or directory: ${entry}`);
    }
    cpSync(src, join(destDir, entry), { recursive: true, force: true, dereference: true });
  }

  // Optionally adjust installed copy of sidecar.json command if explicit runtime binary provided
  const installedSidecarJson = join(destDir, 'sidecars', 'annotations', 'sidecar.json');
  let resolvedCommand = sidecarCommand;
  if (!resolvedCommand && process.execPath) {
    const agyNodeCandidate = join(
      antigravityUserDataDir({ platform, env, home }),
      'bin',
      platform === 'win32' ? 'agy-node.exe' : 'agy-node'
    );
    if (process.execPath.includes('agy-node') && existsSync(agyNodeCandidate)) {
      resolvedCommand = agyNodeCandidate;
    }
  }
  if (resolvedCommand && existsSync(installedSidecarJson)) {
    const sc = JSON.parse(readFileSync(installedSidecarJson, 'utf8'));
    sc.command = resolvedCommand;
    writeFileSync(installedSidecarJson, `${JSON.stringify(sc, null, 2)}\n`, 'utf8');
  }

  // Ensure our own plugin entry is marked enabled in ~/.gemini/config/config.json (never touching other plugins)
  const configPath = env.PTMOD_ANNOTATIONS_CONFIG_PATH || join(home, '.gemini', 'config', 'config.json');
  try {
    const cfgDir = dirname(configPath);
    mkdirSync(cfgDir, { recursive: true });
    let cfg = {};
    if (existsSync(configPath) && !lstatSync(configPath).isSymbolicLink()) {
      const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) cfg = parsed;
    }
    if (!cfg.plugins || typeof cfg.plugins !== 'object' || Array.isArray(cfg.plugins)) {
      cfg.plugins = {};
    }
    const prev = cfg.plugins[PLUGIN_ID] && typeof cfg.plugins[PLUGIN_ID] === 'object' ? cfg.plugins[PLUGIN_ID] : {};
    cfg.plugins[PLUGIN_ID] = { ...prev, enabled: true };
    const tmpCfg = join(cfgDir, `.config.${randomBytes(4).toString('hex')}.tmp`);
    writeFileSync(tmpCfg, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
    renameSync(tmpCfg, configPath);
  } catch {
    // Non-fatal if config.json is absent or restricted in sandboxed tests
  }

  return {
    pluginId: manifest.name,
    version: manifest.version,
    installDir: destDir,
    sidecarCommand: resolvedCommand || 'node'
  };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
}

if (isDirectRun()) {
  const res = installPlugin();
  console.log(`Installed ${res.pluginId} v${res.version} to ${res.installDir}`);
  console.log('Restart Antigravity to activate the Annotations sidecar and panel.');
}
