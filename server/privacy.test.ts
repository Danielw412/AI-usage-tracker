import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import express from 'express';
import { createUsageStore, type UsageStore } from './db.js';
import { indexSessionFile } from './sessionScan.js';
import { codexSessionSource } from './sessionLogs.js';
import { createSyncClient } from './sync/client.js';
import { createUsageOnlyRedactor } from './sync/privacy.js';
import { parseSyncRecord } from './sync/protocol.js';
import { createDeviceRegistry } from './sync/registry.js';
import { createSyncRouter } from './sync/server.js';
import { baseTime, removeDir, tempDir } from './testSupport.js';

const SECRET = 'test-secret-with-enough-length';
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const PROMPT = 'Rotate the payroll API keys in /home/daniel/secret-project';

async function startCentral(dataDir: string) {
  const stores = {
    codex: createUsageStore({ file: 'codex-usage.sqlite', provider: 'codex', dataDir, deviceId: 'server' }),
    claude: createUsageStore({ file: 'claude-usage.sqlite', provider: 'claude', dataDir, deviceId: 'server' })
  };
  const registry = createDeviceRegistry(dataDir);
  const app = express();
  app.use('/api/sync', createSyncRouter({ secret: SECRET, registry, stores, selfDeviceId: 'server' }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    store: stores.codex,
    registry,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      stores.codex.close();
      stores.claude.close();
      registry.close();
    }
  };
}

function writeRollout(codexHome: string, start: number): string {
  const directory = path.join(codexHome, 'sessions', '2026', '11', '20');
  fs.mkdirSync(directory, { recursive: true });
  const lines: unknown[] = [
    { timestamp: iso(start), type: 'session_meta', payload: { id: 'thread-private', cwd: '/home/daniel/secret-project', source: 'cli' } },
    { timestamp: iso(start + 1), type: 'turn_context', payload: { model: 'gpt-5.6-sol' } },
    { timestamp: iso(start + 2), type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
    { timestamp: iso(start + 3), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: PROMPT }] } }
  ];
  for (let index = 0; index < 4; index += 1) {
    lines.push({
      timestamp: iso(start + 10 + index * 30),
      type: 'event_msg',
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 1_000, output_tokens: 100, total_tokens: 1_100 } } }
    });
  }
  lines.push({ timestamp: iso(start + 200), type: 'event_msg', payload: { type: 'task_complete' } });
  const file = path.join(directory, 'rollout-2026-11-20T10-00-00-private.jsonl');
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return file;
}

async function setup(name: string) {
  const root = tempDir(name);
  const central = await startCentral(path.join(root, 'server'));
  const collector = createUsageStore({
    file: 'codex-usage.sqlite',
    provider: 'codex',
    dataDir: path.join(root, 'laptop'),
    deviceId: 'laptop',
    outbox: true
  });
  const usageOnly = createUsageOnlyRedactor(SECRET, 'laptop:codex');
  const sync = createSyncClient({
    centralUrl: central.url,
    secret: SECRET,
    deviceId: 'laptop',
    deviceLabel: 'Laptop',
    installId: 'install-1',
    version: 'test',
    sources: [{ provider: 'codex', store: collector, enabled: true, scannedThrough: () => baseTime(0) }],
    batchSize: 50,
    debounceMs: 10,
    heartbeatMs: 60_000,
    maxBackoffMs: 200,
    log: () => {}
  });
  const start = baseTime(1);
  const home = path.join(root, 'codex-home');
  const index = async () => {
    await indexSessionFile(collector, codexSessionSource(home), writeRollout(home, start));
    collector.upsertThreadMetadata([{
      threadId: 'thread-private',
      displayName: 'Payroll key rotation',
      preview: PROMPT,
      updatedAt: start + 200,
      gitBranch: 'secret-branch',
      projectName: 'secret-project'
    }]);
  };
  return {
    central,
    collector,
    usageOnly,
    sync,
    index,
    async cleanup() {
      sync.stop();
      collector.close();
      await central.close();
      removeDir(root);
    }
  };
}

/** Every row the server stored, flattened for a leak check. */
function serverText(store: UsageStore): string {
  const db = new DatabaseSync(store.filePath, { readOnly: true });
  try {
    const tables = ['session_parts', 'session_part_token_events', 'prompt_metrics', 'thread_metadata', 'rate_limit_snapshots'];
    return JSON.stringify(store.getThreadSummaries()) +
      tables.map((table) => JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all())).join('');
  } finally {
    db.close();
  }
}

function assertNothingIdentifying(store: UsageStore): void {
  const text = serverText(store);
  for (const secret of ['thread-private', 'Payroll', 'payroll', 'secret-project', 'secret-branch', 'rollout-2026-11-20']) {
    assert.ok(!text.includes(secret), `the server holds "${secret}"`);
  }
}

test('usage-only sync sends numbers and opaque ids, nothing a person typed or named', async () => {
  const env = await setup('privacy-usage-only');
  try {
    assert.deepEqual(env.collector.configureSyncPrivacy('usage-only', env.usageOnly), { migrated: false });
    await env.index();
    assert.equal(await env.sync.flush(), true);

    const [thread] = env.central.store.getThreadSummaries();
    assert.match(thread.threadId, /^anon-[0-9a-f]{32}$/);
    assert.equal(thread.totalTokens, 4 * 1_100);
    assert.equal(thread.prompts.length, 1);
    assert.equal(thread.prompts[0].prompt, '');
    assert.equal(thread.prompts[0].totalTokens, 4 * 1_100);
    assert.ok((thread.estimatedApiCostUsd ?? 0) > 0);
    assertNothingIdentifying(env.central.store);
    // The collector's own dashboard data is untouched.
    assert.equal(env.collector.getThreadSummaries()[0].threadId, 'thread-private');
  } finally {
    await env.cleanup();
  }
});

test('switching an existing collector to usage-only withdraws what the server already has', async () => {
  const env = await setup('privacy-switch');
  try {
    env.collector.configureSyncPrivacy('full', env.usageOnly);
    await env.index();
    assert.equal(await env.sync.flush(), true);
    assert.equal(env.central.store.getThreadSummaries()[0].threadId, 'thread-private');
    assert.ok(serverText(env.central.store).includes('Payroll key rotation'));

    assert.deepEqual(env.collector.configureSyncPrivacy('usage-only', env.usageOnly), { migrated: true });
    assert.equal(await env.sync.flush(), true);
    const threads = env.central.store.getThreadSummaries();
    assert.equal(threads.length, 1, 'the old copy is removed, not left beside the new one');
    assert.match(threads[0].threadId, /^anon-/);
    assert.equal(env.central.store.getTokenTotals().totalTokens, 4 * 1_100);
    assertNothingIdentifying(env.central.store);

    // And back: the anonymous copy is replaced by the full one.
    assert.deepEqual(env.collector.configureSyncPrivacy('full', env.usageOnly), { migrated: true });
    assert.equal(await env.sync.flush(), true);
    const restored = env.central.store.getThreadSummaries();
    assert.deepEqual(restored.map((thread) => thread.threadId), ['thread-private']);
    assert.equal(restored[0].title, 'Payroll key rotation');
    assert.equal(env.central.store.getTokenTotals().totalTokens, 4 * 1_100);
    assert.ok(!serverText(env.central.store).includes('anon-'));

    // An unchanged mode is not a switch.
    assert.deepEqual(env.collector.configureSyncPrivacy('full', env.usageOnly), { migrated: false });
  } finally {
    await env.cleanup();
  }
});

test('an offline export is valid sync records, redacted when asked', async () => {
  const env = await setup('privacy-offline');
  try {
    await env.index();
    const full = env.collector.exportLocalRecords(null);
    const redacted = env.collector.exportLocalRecords(env.usageOnly);
    assert.equal(full.length, redacted.length);
    assert.ok(JSON.stringify(full).includes('Payroll'));
    assert.ok(!JSON.stringify(redacted).includes('Payroll'));
    assert.ok(!JSON.stringify(redacted).includes('secret-project'));

    const parsed = redacted.map((record) => parseSyncRecord(record));
    assert.ok(parsed.every((record) => typeof record !== 'string'), String(parsed.find((record) => typeof record === 'string')));
    env.central.store.ingestRemoteRecords('laptop', parsed.filter((record) => typeof record !== 'string'));
    assert.equal(env.central.store.getTokenTotals().totalTokens, 4 * 1_100);
    assertNothingIdentifying(env.central.store);
  } finally {
    await env.cleanup();
  }
});
