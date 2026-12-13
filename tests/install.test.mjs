import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installPlugin } from '../scripts/install.mjs';
import { uninstallPlugin } from '../scripts/uninstall.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('plugin.json and frontend sources strictly comply with agy-powertools companion mod red lines', () => {
  const manifestPath = join(REPO_ROOT, 'plugin.json');
  const raw = readFileSync(manifestPath, 'utf8');
  assert.ok(Buffer.byteLength(raw, 'utf8') <= 32 * 1024);
  const manifest = JSON.parse(raw);
  assert.match(manifest.name, /^agy-powertools-mods-[a-z0-9][a-z0-9-]{0,47}$/);
  assert.ok(manifest.displayName.length <= 80);
  assert.ok(manifest.author.length <= 64);
  assert.ok(manifest.description.length <= 280);

  // Enforce zero innerHTML / outerHTML / insertAdjacentHTML / eval in all renderer & UI code
  const uiFiles = [
    'lib/shared/panel-ui.js',
    'lib/renderer/client.js',
    'lib/renderer/composer.js',
    'lib/aux-server.mjs'
  ];
  for (const rel of uiFiles) {
    const src = readFileSync(join(REPO_ROOT, rel), 'utf8');
    assert.equal(/\binnerHTML\b/.test(src), false, `Forbidden innerHTML in ${rel}`);
    assert.equal(/\bouterHTML\b/.test(src), false, `Forbidden outerHTML in ${rel}`);
    assert.equal(/\binsertAdjacentHTML\b/.test(src), false, `Forbidden insertAdjacentHTML in ${rel}`);
    assert.equal(/\beval\s*\(/.test(src), false, `Forbidden eval() in ${rel}`);
  }
});

test('installPlugin performs real in-place copy, enables only itself in config.json, and uninstallPlugin preserves private data by default', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'ptmod-ann-inst-'));
  try {
    // Seed existing config.json with agy-powertools to ensure install/uninstall never touches other plugins
    const cfgDir = join(fakeHome, '.gemini', 'config');
    mkdirSync(cfgDir, { recursive: true });
    const cfgPath = join(cfgDir, 'config.json');
    writeFileSync(cfgPath, JSON.stringify({ plugins: { 'agy-powertools': { enabled: true } } }, null, 2));

    const installed = installPlugin({ sourceRoot: REPO_ROOT, home: fakeHome, env: {} });
    assert.equal(existsSync(join(installed.installDir, 'plugin.json')), true);
    assert.equal(existsSync(join(installed.installDir, 'sidecars', 'annotations', 'main.mjs')), true);
    assert.equal(lstatSync(installed.installDir).isSymbolicLink(), false);

    const cfgAfterInstall = JSON.parse(readFileSync(cfgPath, 'utf8'));
    assert.equal(cfgAfterInstall.plugins['agy-powertools'].enabled, true);
    assert.equal(cfgAfterInstall.plugins['agy-powertools-mods-annotations'].enabled, true);

    // Seed simulated private annotation data
    const dataDir = join(fakeHome, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools-mods-annotations');
    mkdirSync(dataDir, { recursive: true });
    const dbMarker = join(dataDir, 'annotations.db');
    writeFileSync(dbMarker, 'private-user-notes');

    // Default uninstall MUST preserve user data & other plugins while cleaning own config entry
    const un1 = uninstallPlugin({ home: fakeHome, env: {}, purgeData: false });
    assert.equal(un1.removedPlugin, true);
    assert.equal(un1.removedData, false);
    assert.equal(existsSync(installed.installDir), false);
    assert.equal(existsSync(dbMarker), true);
    const cfgAfterUninstall = JSON.parse(readFileSync(cfgPath, 'utf8'));
    assert.equal(cfgAfterUninstall.plugins['agy-powertools'].enabled, true);
    assert.equal(cfgAfterUninstall.plugins['agy-powertools-mods-annotations'], undefined);

    // Explicit --purge-data removes plugin_data
    const un2 = uninstallPlugin({ home: fakeHome, env: {}, purgeData: true });
    assert.equal(un2.removedData, true);
    assert.equal(existsSync(dataDir), false);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
