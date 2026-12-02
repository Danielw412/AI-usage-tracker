import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { accountKeyFor, claudeAccountId, readCodexAccountId } from './accounts.js';
import { parseSyncRecord } from './sync/protocol.js';
import { baseTime, openStore, removeDir, sample, tempDir } from './testSupport.js';

test('account ids are read without tokens and reduced to a short hash', () => {
  const home = tempDir('accounts');
  try {
    assert.equal(readCodexAccountId(home), null, 'no auth.json');
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-test', tokens: null }));
    assert.equal(readCodexAccountId(home), null, 'API-key sign-in has no ChatGPT account');
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'x', account_id: 'acct-123' } }));
    assert.equal(readCodexAccountId(home), 'acct-123');
  } finally {
    removeDir(home);
  }
  assert.equal(claudeAccountId({ oauthAccount: { accountUuid: 'uuid-1', emailAddress: 'a@b' } }), 'uuid-1');
  assert.equal(claudeAccountId({}), null);
  assert.match(accountKeyFor('codex', 'acct-123')!, /^[0-9a-f]{16}$/);
  assert.notEqual(accountKeyFor('codex', 'acct-123'), accountKeyFor('claude', 'acct-123'));
  assert.equal(accountKeyFor('codex', '  '), null);
});

test('quota history follows the signed-in account', () => {
  const directory = tempDir('accounts-history');
  const store = openStore(directory, 'laptop', { outbox: true });
  try {
    const start = baseTime(1);
    const resetsA = start + 4 * 3600;
    const resetsB = start + 5 * 3600;
    // Samples from before accounts were tracked stay visible to everyone.
    store.insertRateLimitSnapshots([sample(start - 600, 5, resetsA)]);

    assert.equal(store.setAccount('account-a', start), true);
    assert.equal(store.setAccount('account-a', start + 10), false, 'same account is not a switch');
    store.insertRateLimitSnapshots([sample(start + 60, 10, resetsA), sample(start + 120, 20, resetsA)]);

    assert.equal(store.setAccount('account-b', start + 1_000), true);
    store.insertRateLimitSnapshots([sample(start + 1_060, 3, resetsB)]);
    // A rescan of an old log line during account B is not claimed for B.
    store.insertRateLimitSnapshots([sample(start + 180, 25, resetsA)]);

    const visible = store.getRateLimitHistory(300, undefined, 8).map((row) => [row.observedAt - start, row.usedPercent]);
    assert.deepEqual(visible, [[-600, 5], [180, 25], [1_060, 3]]);
    assert.equal(store.getLatestRateLimitSnapshot('five-hour')?.usedPercent, 3);

    store.setAccount('account-a', start + 2_000);
    assert.deepEqual(
      store.getRateLimitHistory(300, undefined, 8).map((row) => row.usedPercent),
      [5, 10, 20, 25]
    );

    // The tag travels to the central server with each sample.
    const samples = store.readOutbox(100).filter((record) => record.kind === 'sample');
    const tags = samples.map((record) => (record.data as { accountKey: string | null }).accountKey);
    assert.deepEqual(tags, [null, 'account-a', 'account-a', 'account-b', null]);
    const parsed = parseSyncRecord(samples[1]);
    assert.ok(typeof parsed !== 'string' && parsed.kind === 'sample');
    assert.equal(parsed.data.accountKey, 'account-a');
  } finally {
    store.close();
    removeDir(directory);
  }
});
