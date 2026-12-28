import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ConfigError, loadTrackerConfig } from './config.js';
import { removeDir, tempDir } from './testSupport.js';

test('roles, device identity, and sync settings come from the environment', () => {
  const directory = tempDir('config');
  try {
    const standalone = loadTrackerConfig({ DATA_DIR: directory });
    assert.equal(standalone.role, 'standalone');
    assert.equal(standalone.quotaPolling, true);
    // The default device id is remembered, so a later hostname change keeps it.
    const stored = JSON.parse(fs.readFileSync(path.join(directory, 'device.json'), 'utf8')) as { deviceId: string; installId: string };
    assert.equal(stored.deviceId, standalone.deviceId);
    assert.equal(loadTrackerConfig({ DATA_DIR: directory }).installId, stored.installId);

    const collector = loadTrackerConfig({
      DATA_DIR: directory,
      TRACKER_ROLE: 'collector',
      DEVICE_ID: 'laptop',
      DEVICE_LABEL: 'Daniel laptop',
      CENTRAL_URL: 'http://latitude7370:8893/',
      SYNC_SECRET: 'shared-secret',
      SYNC_BATCH_SIZE: '250'
    });
    assert.equal(collector.deviceId, 'laptop');
    assert.equal(collector.deviceLabel, 'Daniel laptop');
    assert.equal(collector.sync.centralUrl, 'http://latitude7370:8893');
    assert.equal(collector.sync.batchSize, 250);
    assert.equal(collector.quotaPolling, false, 'collectors leave account polling to the server');
    assert.equal(collector.installId, stored.installId);

    assert.throws(() => loadTrackerConfig({ DATA_DIR: directory, TRACKER_ROLE: 'server' }), ConfigError);
    assert.throws(() => loadTrackerConfig({ DATA_DIR: directory, TRACKER_ROLE: 'collector', SYNC_SECRET: 'x' }), /CENTRAL_URL/);
    assert.throws(() => loadTrackerConfig({ DATA_DIR: directory, TRACKER_ROLE: 'collector', CENTRAL_URL: 'ftp://x', SYNC_SECRET: 'x' }), ConfigError);
    assert.throws(() => loadTrackerConfig({ DATA_DIR: directory, DEVICE_ID: 'bad id!' }), /DEVICE_ID/);
    assert.throws(() => loadTrackerConfig({ DATA_DIR: directory, TRACKER_ROLE: 'hub' }), /TRACKER_ROLE/);
  } finally {
    removeDir(directory);
  }
});

test('network settings default to loopback and reject a malformed PORT', () => {
  const directory = tempDir('config-network');
  try {
    const defaults = loadTrackerConfig({ DATA_DIR: directory });
    assert.deepEqual(defaults.network, { port: 8893, host: '127.0.0.1', allowedHosts: [] });
    const custom = loadTrackerConfig({ DATA_DIR: directory, PORT: '18893', HOST: ' 100.87.157.44 ', ALLOWED_HOSTS: 'dash.example.com' });
    assert.deepEqual(custom.network, { port: 18893, host: '100.87.157.44', allowedHosts: ['dash.example.com'] });
    for (const port of ['0', '65536', '88a', '-1', '8893.5']) {
      assert.throws(() => loadTrackerConfig({ DATA_DIR: directory, PORT: port }), /PORT/, `PORT=${port}`);
    }
  } finally {
    removeDir(directory);
  }
});

test('sync privacy is full unless usage-only is asked for', () => {
  const directory = tempDir('config-privacy');
  try {
    assert.equal(loadTrackerConfig({ DATA_DIR: directory }).sync.privacy, 'full');
    assert.equal(loadTrackerConfig({ DATA_DIR: directory, SYNC_PRIVACY: 'Usage-Only' }).sync.privacy, 'usage-only');
    assert.throws(() => loadTrackerConfig({ DATA_DIR: directory, SYNC_PRIVACY: 'private' }), /SYNC_PRIVACY/);
  } finally {
    removeDir(directory);
  }
});

test('model prices are downloaded everywhere but on collectors, unless told otherwise', () => {
  const directory = tempDir('config-prices');
  const collector = { DATA_DIR: directory, TRACKER_ROLE: 'collector', CENTRAL_URL: 'http://server:8893', SYNC_SECRET: 'secret' };
  try {
    assert.equal(loadTrackerConfig({ DATA_DIR: directory }).priceUpdates, true);
    assert.equal(loadTrackerConfig({ DATA_DIR: directory, PRICE_UPDATES: 'false' }).priceUpdates, false);
    assert.equal(loadTrackerConfig(collector).priceUpdates, false);
    assert.equal(loadTrackerConfig({ ...collector, PRICE_UPDATES: 'true' }).priceUpdates, true);
  } finally {
    removeDir(directory);
  }
});

test('the Claude usage router needs an address and a key', () => {
  const directory = tempDir('config-router');
  const load = (env: Record<string, string>) => loadTrackerConfig({ DATA_DIR: directory, ...env }).claudeRouter;
  try {
    assert.equal(load({}), null);
    assert.deepEqual(load({ CLAUDE_USAGE_ROUTER_URL: 'http://127.0.0.1:8317/', CLAUDE_USAGE_ROUTER_KEY: ' key ' }), {
      url: 'http://127.0.0.1:8317', key: 'key', account: null
    });
    assert.deepEqual(
      load({ CLAUDE_USAGE_ROUTER_URL: 'https://hub.example/proxy/management.html', CLAUDE_USAGE_ROUTER_KEY: 'key', CLAUDE_USAGE_ROUTER_ACCOUNT: 'me@example.com' }),
      { url: 'https://hub.example/proxy', key: 'key', account: 'me@example.com' }
    );
    assert.throws(() => load({ CLAUDE_USAGE_ROUTER_URL: 'http://127.0.0.1:8317' }), /only work together/);
    assert.throws(() => load({ CLAUDE_USAGE_ROUTER_KEY: 'key' }), /only work together/);
    assert.throws(() => load({ CLAUDE_USAGE_ROUTER_URL: '127.0.0.1:8317', CLAUDE_USAGE_ROUTER_KEY: 'key' }), /CLAUDE_USAGE_ROUTER_URL/);
  } finally {
    removeDir(directory);
  }
});
