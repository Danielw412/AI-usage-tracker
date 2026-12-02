import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyClaudeCredentials,
  credentialsExpired,
  readClaudeCredentialStatus,
  type ClaudeCredentials
} from './credentials.js';

const NOW = 1_800_000_000;
const FAKE = 'test-access-value';

function file(oauth: Record<string, unknown>): Record<string, unknown> {
  return { mcpOAuth: { 'server|1': { accessToken: 'mcp-value' } }, claudeAiOauth: oauth };
}

test('a cleared sign-in record is signed out, not expired', () => {
  // The shape a signed-out Claude Code CLI leaves behind.
  const cleared = file({
    accessToken: '',
    refreshToken: '',
    expiresAt: 0,
    refreshTokenExpiresAt: (NOW - 86_400) * 1000,
    scopes: ['user:inference'],
    subscriptionType: 'max'
  });
  assert.deepEqual(classifyClaudeCredentials(cleared, 'file', NOW), { state: 'signed-out', credentials: null, source: 'file' });

  // expiresAt 0 is the sign-out marker even if a stale token survived.
  assert.equal(classifyClaudeCredentials(file({ accessToken: FAKE, refreshToken: 'r', expiresAt: 0 }), 'file', NOW).state, 'signed-out');
  // An empty access token cannot be used whatever the expiry says.
  assert.equal(classifyClaudeCredentials(file({ accessToken: '  ', expiresAt: (NOW + 3600) * 1000 }), 'file', NOW).state, 'signed-out');
  assert.equal(classifyClaudeCredentials(file({ expiresAt: (NOW + 3600) * 1000 }), 'file', NOW).state, 'signed-out');
  // Expired with the refresh token explicitly cleared: only a new login helps.
  assert.equal(
    classifyClaudeCredentials(file({ accessToken: FAKE, refreshToken: '', expiresAt: (NOW - 60) * 1000 }), 'file', NOW).state,
    'signed-out'
  );
});

test('no Claude sign-in record at all is missing', () => {
  assert.equal(classifyClaudeCredentials({ mcpOAuth: {} }, 'file', NOW).state, 'missing');
  assert.equal(classifyClaudeCredentials(null, 'file', NOW).state, 'missing');
  assert.equal(classifyClaudeCredentials([], 'keychain', NOW).state, 'missing');
});

test('a past expiry with a token is expired; ms and seconds both understood', () => {
  const expiredMs = classifyClaudeCredentials(
    file({ accessToken: FAKE, refreshToken: 'refresh', expiresAt: (NOW - 60) * 1000, subscriptionType: 'pro' }),
    'file',
    NOW
  );
  assert.equal(expiredMs.state, 'expired');
  assert.equal(expiredMs.credentials?.expiresAt, NOW - 60);
  assert.equal(expiredMs.credentials?.hasRefreshToken, true);
  assert.equal(expiredMs.credentials?.subscriptionType, 'pro');

  const expiredSeconds = classifyClaudeCredentials(file({ accessToken: FAKE, expiresAt: NOW }), 'file', NOW);
  assert.equal(expiredSeconds.state, 'expired');
  assert.equal(expiredSeconds.credentials?.hasRefreshToken, false);

  const okMs = classifyClaudeCredentials(file({ accessToken: FAKE, refreshToken: 'r', expiresAt: (NOW + 600) * 1000 }), 'file', NOW);
  assert.equal(okMs.state, 'ok');
  assert.equal(okMs.credentials?.expiresAt, NOW + 600);
  assert.equal(classifyClaudeCredentials(file({ accessToken: FAKE, expiresAt: NOW + 600 }), 'file', NOW).state, 'ok');
  assert.equal(classifyClaudeCredentials(file({ accessToken: FAKE, expiresAt: String((NOW + 600) * 1000) }), 'file', NOW).state, 'ok');
});

test('a token without a recorded expiry is used as is', () => {
  const status = classifyClaudeCredentials({ claudeAiOauth: { accessToken: FAKE } }, 'keychain', NOW);
  assert.equal(status.state, 'ok');
  assert.equal(status.credentials?.expiresAt, null);
  assert.equal(status.credentials?.source, 'keychain');
  // Older payloads keep the token at the top level.
  assert.equal(classifyClaudeCredentials({ accessToken: FAKE, expiresAt: NOW + 60 }, 'keychain', NOW).state, 'ok');
});

test('CLAUDE_CODE_OAUTH_TOKEN wins over every other source', async () => {
  const status = await readClaudeCredentialStatus({
    env: { CLAUDE_CODE_OAUTH_TOKEN: ` ${FAKE} ` },
    nowSeconds: NOW,
    readFile: async () => JSON.stringify(file({ accessToken: '', expiresAt: 0 })),
    readKeychain: async () => null
  });
  assert.equal(status.state, 'ok');
  assert.equal(status.source, 'env');
  assert.equal(status.credentials?.accessToken, FAKE);
  assert.equal(status.credentials?.expiresAt, null);

  const blank = await readClaudeCredentialStatus({
    env: { CLAUDE_CODE_OAUTH_TOKEN: '   ' },
    nowSeconds: NOW,
    readFile: async () => null,
    readKeychain: async () => null
  });
  assert.equal(blank.state, 'missing');
});

test('file, then keychain: a token beats a cleared record, a cleared record beats nothing', async () => {
  const signedOutFile = JSON.stringify(file({ accessToken: '', refreshToken: '', expiresAt: 0 }));
  const keychainOk = JSON.stringify({ claudeAiOauth: { accessToken: FAKE, expiresAt: (NOW + 60) * 1000 } });
  const read = (fileRaw: string | null, keychainRaw: string | null) => readClaudeCredentialStatus({
    env: {},
    nowSeconds: NOW,
    readFile: async () => fileRaw,
    readKeychain: async () => keychainRaw
  });

  assert.equal((await read(signedOutFile, null)).state, 'signed-out');
  assert.equal((await read(signedOutFile, keychainOk)).source, 'keychain');
  assert.equal((await read(null, keychainOk)).state, 'ok');
  assert.equal((await read(null, null)).state, 'missing');
  assert.equal((await read('{"claudeAiOauth": {"accessT', null)).state, 'missing');

  const expiredFile = JSON.stringify(file({ accessToken: FAKE, refreshToken: 'r', expiresAt: (NOW - 1) * 1000 }));
  const fromExpiredFile = await read(expiredFile, keychainOk);
  assert.equal(fromExpiredFile.state, 'expired');
  assert.equal(fromExpiredFile.source, 'file');

  const unreadable = await readClaudeCredentialStatus({
    env: {},
    nowSeconds: NOW,
    readFile: async () => { throw new Error('EBUSY'); },
    readKeychain: async () => null
  });
  assert.equal(unreadable.state, 'missing');
});

test('credentialsExpired ignores the expiresAt 0 marker', () => {
  const base: ClaudeCredentials = {
    accessToken: FAKE,
    expiresAt: null,
    hasRefreshToken: true,
    subscriptionType: null,
    rateLimitTier: null,
    source: 'file'
  };
  assert.equal(credentialsExpired(base, NOW), false);
  assert.equal(credentialsExpired({ ...base, expiresAt: 0 }, NOW), false);
  assert.equal(credentialsExpired({ ...base, expiresAt: NOW }, NOW), true);
  assert.equal(credentialsExpired({ ...base, expiresAt: NOW + 1 }, NOW), false);
});
