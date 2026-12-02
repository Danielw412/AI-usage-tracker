import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  clearCodexCommandCache,
  commandFromCodexBin,
  compareVersions,
  findCodexCommand,
  newestDesktopCodex,
  parseVersion,
  resolveCodexCommand
} from './binary.js';

function tempTree(t: { after: (fn: () => void) => void }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bin-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function touch(file: string, mtimeSeconds?: number): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  if (mtimeSeconds !== undefined) fs.utimesSync(file, mtimeSeconds, mtimeSeconds);
  return file;
}

function desktopBin(localAppData: string): string {
  return path.join(localAppData, 'OpenAI', 'Codex', 'bin');
}

test('CODEX_BIN: .exe and paths with spaces skip the shell, .cmd shims keep it', () => {
  assert.deepEqual(commandFromCodexBin('C:\\Program Files\\Codex\\codex.exe', 'win32'),
    { command: 'C:\\Program Files\\Codex\\codex.exe', shell: false, source: 'env' });
  assert.deepEqual(commandFromCodexBin('"C:\\Program Files\\Codex\\codex.exe"', 'win32'),
    { command: 'C:\\Program Files\\Codex\\codex.exe', shell: false, source: 'env' });
  assert.deepEqual(commandFromCodexBin('C:\\Program Files\\Codex\\codex', 'win32'),
    { command: 'C:\\Program Files\\Codex\\codex', shell: false, source: 'env' });
  assert.deepEqual(commandFromCodexBin('C:\\tools\\codex.cmd', 'win32'),
    { command: 'C:\\tools\\codex.cmd', shell: true, source: 'env' });
  assert.deepEqual(commandFromCodexBin('C:\\Program Files\\nodejs\\codex.CMD', 'win32'),
    { command: '"C:\\Program Files\\nodejs\\codex.CMD"', shell: true, source: 'env' });
  assert.deepEqual(commandFromCodexBin('codex-nightly', 'win32'),
    { command: 'codex-nightly', shell: true, source: 'env' });
  assert.deepEqual(commandFromCodexBin('/opt/codex dir/codex', 'linux'),
    { command: '/opt/codex dir/codex', shell: false, source: 'env' });
});

test('CODEX_BIN wins over PATH and the desktop app unless it is the bare default', (t) => {
  const root = tempTree(t);
  touch(path.join(desktopBin(root), '0.150.0', 'codex.exe'));
  const env = { CODEX_BIN: 'D:\\codex\\codex.exe', LOCALAPPDATA: root, PATH: '' };
  assert.equal(findCodexCommand(env, 'win32').command, 'D:\\codex\\codex.exe');

  const fallback = findCodexCommand({ ...env, CODEX_BIN: 'codex' }, 'win32');
  assert.equal(fallback.source, 'desktop-app');
  assert.equal(fallback.command, path.join(desktopBin(root), '0.150.0', 'codex.exe'));
});

test('codex on PATH (any PATHEXT, any Path casing) keeps the bare name and the shell', (t) => {
  const root = tempTree(t);
  const npmDir = path.join(root, 'npm');
  touch(path.join(npmDir, 'codex.cmd'));
  touch(path.join(desktopBin(root), '0.150.0', 'codex.exe'));
  const env = { Path: `${path.join(root, 'empty')};"${npmDir}"`, PATHEXT: '.COM;.EXE;.BAT;.CMD', LOCALAPPDATA: root };
  assert.deepEqual(findCodexCommand(env, 'win32'), { command: 'codex', shell: true, source: 'path' });

  // Not on PATH once PATHEXT no longer covers .cmd.
  assert.equal(findCodexCommand({ ...env, PATHEXT: '.EXE' }, 'win32').source, 'desktop-app');
});

test('picks the numerically newest versioned desktop folder that has codex.exe', (t) => {
  const root = tempTree(t);
  const bin = desktopBin(root);
  touch(path.join(bin, '0.99.0', 'codex.exe'), 2_000_000_000);
  touch(path.join(bin, '0.153.2', 'codex.exe'), 1_000_000_000);
  touch(path.join(bin, '0.153.10', 'notes.txt'));
  fs.mkdirSync(path.join(bin, '0.200.0'), { recursive: true });
  touch(path.join(bin, 'codex.exe'), 2_100_000_000);

  const resolved = findCodexCommand({ LOCALAPPDATA: root, PATH: '' }, 'win32');
  assert.deepEqual(resolved, { command: path.join(bin, '0.153.2', 'codex.exe'), shell: false, source: 'desktop-app' });
});

test('hash-named desktop folders and a top-level codex.exe: newest file wins', (t) => {
  const root = tempTree(t);
  const bin = desktopBin(root);
  touch(path.join(bin, 'codex.exe'), 1_700_000_000);
  touch(path.join(bin, '5449c1f0f26f1f98', 'codex.exe'), 1_760_000_000);
  touch(path.join(bin, '85e840bd9ad04c3b', 'rg.exe'), 1_790_000_000);
  touch(path.join(bin, '34ab3e1324cc55b5', 'codex.exe'), 1_740_000_000);
  assert.equal(newestDesktopCodex(bin), path.join(bin, '5449c1f0f26f1f98', 'codex.exe'));

  const onlyTopLevel = tempTree(t);
  touch(path.join(desktopBin(onlyTopLevel), 'codex.exe'));
  assert.equal(newestDesktopCodex(desktopBin(onlyTopLevel)), path.join(desktopBin(onlyTopLevel), 'codex.exe'));
});

test('the standalone CLI install is preferred over the desktop app copy', (t) => {
  const root = tempTree(t);
  touch(path.join(desktopBin(root), '0.200.0', 'codex.exe'));
  const standalone = touch(path.join(root, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'));
  assert.deepEqual(findCodexCommand({ LOCALAPPDATA: root, PATH: '' }, 'win32'),
    { command: standalone, shell: false, source: 'standalone-cli' });
});

test('nothing found keeps the bare codex; other platforms are unchanged', (t) => {
  const root = tempTree(t);
  assert.deepEqual(findCodexCommand({ LOCALAPPDATA: root, PATH: '' }, 'win32'),
    { command: 'codex', shell: true, source: 'default' });
  assert.deepEqual(findCodexCommand({}, 'win32'), { command: 'codex', shell: true, source: 'default' });

  touch(path.join(desktopBin(root), '0.150.0', 'codex.exe'));
  assert.deepEqual(findCodexCommand({ LOCALAPPDATA: root, PATH: '' }, 'linux'),
    { command: 'codex', shell: false, source: 'default' });
  assert.deepEqual(findCodexCommand({ CODEX_BIN: '/usr/local/bin/codex' }, 'darwin'),
    { command: '/usr/local/bin/codex', shell: false, source: 'env' });
});

test('resolution is cached for a minute, then rescanned', (t) => {
  clearCodexCommandCache();
  t.after(() => clearCodexCommandCache());
  const root = tempTree(t);
  const bin = desktopBin(root);
  touch(path.join(bin, '0.150.0', 'codex.exe'));
  const env = { LOCALAPPDATA: root, PATH: '' };
  const start = 1_000_000;
  assert.equal(resolveCodexCommand(env, 'win32', { now: start }).command, path.join(bin, '0.150.0', 'codex.exe'));

  touch(path.join(bin, '0.151.0', 'codex.exe'));
  assert.equal(resolveCodexCommand(env, 'win32', { now: start + 30_000 }).command, path.join(bin, '0.150.0', 'codex.exe'));
  assert.equal(resolveCodexCommand(env, 'win32', { now: start + 61_000 }).command, path.join(bin, '0.151.0', 'codex.exe'));
  // A changed environment is never served from the cache.
  assert.equal(resolveCodexCommand({ ...env, CODEX_BIN: 'C:\\x\\codex.exe' }, 'win32', { now: start + 62_000 }).command,
    'C:\\x\\codex.exe');
});

test('version folder names compare numerically', () => {
  assert.deepEqual(parseVersion('0.153.2'), [0, 153, 2]);
  assert.deepEqual(parseVersion('v1.2.3-beta.1'), [1, 2, 3]);
  assert.equal(parseVersion('5449c1f0f26f1f98'), null);
  assert.equal(parseVersion('5449011023341298'), null);
  assert.ok(compareVersions([0, 153, 2], [0, 99, 0]) > 0);
  assert.ok(compareVersions([1, 0], [1, 0, 1]) < 0);
  assert.equal(compareVersions([2, 0, 0], [2]), 0);
});
