import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_ID } from '../lib/shared/constants.mjs';
import { pluginDataDir, pluginInstallDir } from '../lib/paths.mjs';

function safeRemoveDir(targetDir, label) {
  if (!existsSync(targetDir)) return false;
  const st = lstatSync(targetDir);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to delete symlinked ${label} directory: ${targetDir}`);
  }
  const parent = dirname(targetDir);
  const realParent = realpathSync(parent);
  const realTarget = realpathSync(targetDir);
  const rel = relative(realParent, realTarget);
  if (!rel || rel.startsWith('..') || rel.includes('/') || rel.includes('\\')) {
    throw new Error(`Refusing to delete out-of-scope ${label} directory: ${targetDir}`);
  }
  rmSync(targetDir, { recursive: true, force: true });
  return true;
}

export function uninstallPlugin({
  home = homedir(),
  env = process.env,
  purgeData = false
} = {}) {
  const installDir = pluginInstallDir({ home, env });
  const dataDir = pluginDataDir({ home, env });

  const removedPlugin = safeRemoveDir(installDir, 'plugin');
  // By default ALWAYS preserve user's private annotation database unless --purge-data is explicit
  const removedData = purgeData ? safeRemoveDir(dataDir, 'plugin_data') : false;

  // Clean up only our own plugin entry in ~/.gemini/config/config.json (preserve all other plugins)
  const configPath = env.PTMOD_ANNOTATIONS_CONFIG_PATH || join(home, '.gemini', 'config', 'config.json');
  try {
    if (existsSync(configPath) && !lstatSync(configPath).isSymbolicLink()) {
      const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
      if (cfg && typeof cfg === 'object' && cfg.plugins && Object.hasOwn(cfg.plugins, PLUGIN_ID)) {
        delete cfg.plugins[PLUGIN_ID];
        const tmpCfg = join(dirname(configPath), `.config.${randomBytes(4).toString('hex')}.tmp`);
        writeFileSync(tmpCfg, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
        renameSync(tmpCfg, configPath);
      }
    }
  } catch {
    // Non-fatal
  }

  return {
    installDir,
    dataDir,
    removedPlugin,
    removedData,
    dataPreserved: !purgeData
  };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
}

if (isDirectRun()) {
  const purgeData = process.argv.includes('--purge-data');
  const res = uninstallPlugin({ purgeData });
  console.log(res.removedPlugin ? `Removed plugin files from ${res.installDir}` : `Plugin not found at ${res.installDir}`);
  if (purgeData) {
    console.log(res.removedData ? `Purged local annotation data at ${res.dataDir}` : `No local data found at ${res.dataDir}`);
  } else {
    console.log(`Preserved your private annotations at ${res.dataDir} (pass --purge-data to delete).`);
  }
}
