import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { PLUGIN_ID } from './shared/constants.mjs';

export function isWslEnvironment({ platform = process.platform, env = process.env } = {}) {
  if (platform !== 'linux') return false;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  try {
    const version = readFileSync('/proc/version', 'utf8');
    return /microsoft/i.test(version);
  } catch {
    return false;
  }
}

export function isRemoteSshEnvironment({ env = process.env } = {}) {
  return Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY);
}

export function antigravityUserDataDir({
  platform = process.platform,
  env = process.env,
  home = homedir()
} = {}) {
  if (env.ANTIGRAVITY_USER_DATA_DIR) return env.ANTIGRAVITY_USER_DATA_DIR;
  const p = platform === 'win32' ? win32 : posix;
  if (platform === 'win32') {
    return p.join(env.APPDATA || p.join(home, 'AppData', 'Roaming'), 'Antigravity');
  }
  if (platform === 'darwin') {
    return p.join(home, 'Library', 'Application Support', 'Antigravity');
  }
  return p.join(env.XDG_CONFIG_HOME || p.join(home, '.config'), 'Antigravity');
}

export function devToolsPortFile(options = {}) {
  const env = options.env || process.env;
  if (options.portFile) return options.portFile;
  if (env.ANTIGRAVITY_CDP_PORT_FILE) return env.ANTIGRAVITY_CDP_PORT_FILE;
  if (env.AGY_BROWSER_ACTIVE_PORT_FILE) return env.AGY_BROWSER_ACTIVE_PORT_FILE;
  const platform = options.platform || process.platform;
  const p = platform === 'win32' ? win32 : posix;
  return p.join(antigravityUserDataDir(options), 'DevToolsActivePort');
}

export function pluginInstallDir({ home = homedir(), env = process.env } = {}) {
  if (env.PTMOD_ANNOTATIONS_INSTALL_DIR) return env.PTMOD_ANNOTATIONS_INSTALL_DIR;
  return join(home, '.gemini', 'config', 'plugins', PLUGIN_ID);
}

export function pluginDataDir({ home = homedir(), env = process.env } = {}) {
  if (env.PTMOD_ANNOTATIONS_DATA_DIR) return env.PTMOD_ANNOTATIONS_DATA_DIR;
  return join(home, '.gemini', 'antigravity', 'plugin_data', PLUGIN_ID);
}

export function databasePath(options = {}) {
  return join(pluginDataDir(options), 'annotations.db');
}

export function backupsDir(options = {}) {
  return join(pluginDataDir(options), 'backups');
}

export function corruptDir(options = {}) {
  return join(pluginDataDir(options), 'corrupt');
}

export function findSidecarPreloadJs({ env = process.env, home = homedir() } = {}) {
  const candidates = [
    env.ANTIGRAVITY_APP_DATA_DIR &&
      join(env.ANTIGRAVITY_APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    join(home, '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js')
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      try {
        return { path: candidate, content: readFileSync(candidate, 'utf8') };
      } catch {
        // Fallback to next candidate or built-in theme
      }
    }
  }
  return { path: '', content: '' };
}
