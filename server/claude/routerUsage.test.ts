import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { accountKeyFor } from '../accounts.js';
import { createUsageStore } from '../db.js';
import { standaloneRuntime } from '../providers.js';
import { removeDir, tempDir } from '../testSupport.js';
import { createClaudeProvider } from './provider.js';
import { createRouterUsageSource } from './routerUsage.js';
import { ClaudeUsageError } from './usageApi.js';

const KEY = 'management-key';
const HOUR = 3_600_000;
const inHours = (hours: number) => new Date(Math.ceil(Date.now() / HOUR) * HOUR + hours * HOUR).toISOString();

const ACCOUNT = { id: 'claude-one.json', auth_index: 'a1', name: 'claude-one.json', provider: 'claude', email: 'One@example.com', account_type: 'oauth', disabled: false };
const SECOND = { ...ACCOUNT, id: 'claude-two.json', auth_index: 'a2', name: 'claude-two.json', email: 'two@example.com' };
const CODEX = { ...ACCOUNT, id: 'codex.json', auth_index: 'c1', name: 'codex.json', provider: 'codex' };
const API_KEY = { ...ACCOUNT, id: 'key.json', auth_index: 'k1', name: 'key.json', account_type: 'api_key' };

interface Upstream { status: number; header?: Record<string, string[]>; body: unknown }

/** The two management endpoints the tracker uses, as CLIProxyAPI answers them. */
async function startRouter() {
  const state = {
    files: [ACCOUNT, CODEX] as unknown[],
    uuid: 'uuid-one',
    usage: { status: 200, body: { five_hour: { utilization: 7, resets_at: inHours(2) }, seven_day: { utilization: 19, resets_at: inHours(60) } } } as Upstream,
    requests: [] as string[],
    calls: [] as Array<{ auth_index: string; url: string; method: string; header: Record<string, string> }>,
    answer: null as null | ((response: http.ServerResponse) => void)
  };
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      state.requests.push(`${request.method} ${request.url}`);
      const json = (status: number, value: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
      };
      if (state.answer) return state.answer(response);
      if (request.headers.authorization !== `Bearer ${KEY}`) return json(401, { error: 'invalid management key' });
      if (request.url === '/v0/management/auth-files') return json(200, { files: state.files });
      const call = JSON.parse(body) as (typeof state.calls)[number];
      state.calls.push(call);
      const upstream: Upstream = call.url.endsWith('/profile')
        ? { status: 200, body: { account: { uuid: state.uuid }, organization: { organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_5x' } } }
        : state.usage;
      json(200, { status_code: upstream.status, header: upstream.header ?? {}, body: JSON.stringify(upstream.body) });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    state,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    }
  };
}

test('reads usage with the router\'s own credential, and looks the account up once', async () => {
  const router = await startRouter();
  try {
    const source = createRouterUsageSource({ url: router.url, key: KEY, account: null });
    const reading = await source.read();
    assert.equal(reading.accountId, 'uuid-one');
    assert.equal(reading.rateLimitTier, 'default_claude_max_5x');
    assert.deepEqual(reading.usage, router.state.usage.body);
    for (const call of router.state.calls) {
      assert.equal(call.auth_index, 'a1');
      assert.equal(call.method, 'GET');
      assert.equal(call.header.Authorization, 'Bearer $TOKEN$', 'the router fills in the token');
      assert.equal(new URL(call.url).origin, 'https://api.anthropic.com');
      assert.ok(!JSON.stringify(call).includes(KEY));
    }
    assert.equal(router.state.calls.length, 2);

    await source.read();
    assert.equal(router.state.calls.length, 3, 'the profile is not read again');

    // Somebody else signs in under the same file.
    router.state.files = [{ ...ACCOUNT, email: 'new@example.com' }];
    router.state.uuid = 'uuid-new';
    assert.equal((await source.read()).accountId, 'uuid-new');
  } finally {
    await router.close();
  }
});

test('follows exactly one Claude subscription account', async () => {
  const router = await startRouter();
  const read = (account: string | null = null) => createRouterUsageSource({ url: router.url, key: KEY, account }).read();
  const followed = async (account: string | null = null) => {
    await read(account);
    return router.state.calls.at(-1)?.auth_index;
  };
  try {
    router.state.files = [CODEX, API_KEY];
    await assert.rejects(read(), /no active Claude subscription account/);
    router.state.files = [CODEX, API_KEY, ACCOUNT, { ...SECOND, disabled: true }];
    assert.equal(await followed(), 'a1');

    router.state.files = [ACCOUNT, SECOND];
    await assert.rejects(read(), /has 2 Claude accounts; set CLAUDE_USAGE_ROUTER_ACCOUNT/);
    assert.equal(await followed('TWO@example.com'), 'a2');
    assert.equal(await followed('claude-one.json'), 'a1');
    await assert.rejects(read('three@example.com'), /no Claude account that matches/);

    router.state.files = [ACCOUNT, { ...SECOND, email: ACCOUNT.email }];
    await assert.rejects(read('one@example.com'), /matches several accounts/);
    router.state.files = [ACCOUNT, { ...SECOND, disabled: true }];
    await assert.rejects(read('two@example.com'), /turned off in the router/);
  } finally {
    await router.close();
  }
});

test('a wrong key is tried once, so the router does not lock this machine out', async () => {
  const router = await startRouter();
  try {
    const source = createRouterUsageSource({ url: router.url, key: 'wrong', account: null });
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await assert.rejects(source.read(), (error: Error) => {
        assert.match(error.message, /rejected CLAUDE_USAGE_ROUTER_KEY.*restart/);
        assert.ok(!error.message.includes('wrong'));
        return true;
      });
    }
    assert.deepEqual(router.state.requests, ['GET /v0/management/auth-files']);
  } finally {
    await router.close();
  }
});

test('says what went wrong between the tracker, the router, and Anthropic', async () => {
  const router = await startRouter();
  const source = createRouterUsageSource({ url: router.url, key: KEY, account: null });
  let stolen: string | undefined;
  const other = http.createServer((request, response) => {
    stolen = request.headers.authorization;
    response.end('{}');
  });
  other.listen(0, '127.0.0.1');
  await once(other, 'listening');
  try {
    router.state.usage = { status: 429, header: { 'Retry-After': ['600'] }, body: { error: {} } };
    await assert.rejects(source.read(), (error) => error instanceof ClaudeUsageError && error.status === 429 && error.retryAfterMs === 600_000);
    router.state.usage = { status: 401, body: {} };
    await assert.rejects(source.read(), /sign in to that account again in the router/);
    router.state.usage = { status: 500, body: {} };
    await assert.rejects(source.read(), /status 500/);

    router.state.answer = (response) => {
      response.writeHead(403, { 'content-type': 'application/json' }).end('{"error":"IP banned due to too many failed attempts. Try again in 12m"}');
    };
    await assert.rejects(source.read(), /router answered 403: IP banned/);
    router.state.answer = (response) => { response.writeHead(200).end('<html>'); };
    await assert.rejects(source.read(), /account list the tracker does not understand/);

    // The key must not follow a redirect to another address.
    const { port } = other.address() as AddressInfo;
    router.state.answer = (response) => { response.writeHead(302, { location: `http://127.0.0.1:${port}/` }).end(); };
    await assert.rejects(source.read(), /Cannot reach the router/);
    assert.equal(stolen, undefined);
  } finally {
    other.close();
    await router.close();
  }
  await assert.rejects(source.read(), /Cannot reach the router at http:\/\/127\.0\.0\.1:\d+ \(\w+\)/);
});

test('a machine that is signed out shows the router\'s quota, without mixing accounts', async () => {
  const directory = tempDir('router-provider');
  const router = await startRouter();
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = directory;
  const store = createUsageStore({ file: 'claude.sqlite', provider: 'claude', dataDir: directory, deviceId: 'local' });
  const cachedAt = Math.floor(Date.now() / 1000) - 600;
  const signedInAs = (accountUuid: string, usedHere = true) => fs.writeFileSync(path.join(directory, '.claude.json'), JSON.stringify({
    oauthAccount: { accountUuid },
    // What Claude Code remembers from the last /usage on this machine.
    cachedUsageUtilization: !usedHere ? undefined : { fetchedAtMs: cachedAt * 1000, utilization: { five_hour: { utilization: 88, resets_at: inHours(2) } } }
  }));
  try {
    fs.writeFileSync(path.join(directory, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: '', refreshToken: '', expiresAt: 0, loginEnded: 'time_limit' }
    }));
    signedInAs('uuid-somebody-else', false);
    const base = { enabled: true, usagePollMs: 60_000, sessionScanMs: 60_000, store, runtime: standaloneRuntime({ dataDir: directory }) };

    const direct = createClaudeProvider(base);
    await direct.refresh();
    assert.match(direct.health().error ?? '', /signed out on this machine.*CLAUDE_USAGE_ROUTER_URL/);
    direct.stop();
    assert.equal(store.currentAccount(), accountKeyFor('claude', 'uuid-somebody-else'));

    signedInAs('uuid-somebody-else');
    const provider = createClaudeProvider({ ...base, router: createRouterUsageSource({ url: router.url, key: KEY, account: null }) });
    await provider.refresh();
    assert.deepEqual(provider.health(), { connected: true, error: null });
    const overview = provider.overview();
    assert.equal(overview.limits.fiveHour?.usedPercent, 7);
    assert.equal(overview.limits.sevenDay?.usedPercent, 19);
    assert.equal(overview.connection.authType, 'router');
    assert.equal(overview.account.planType, 'max 5x');
    assert.equal(store.currentAccount(), accountKeyFor('claude', 'uuid-one'));
    const history = () => store.getRateLimitHistory(300, undefined, 1).map((sample) => sample.usedPercent);
    assert.deepEqual(history(), [7], 'the other account\'s 88% is not part of this history');

    // Signed in to the same account here: its local samples are welcome.
    store.setMeta('claude_cached_utilization_at', '0');
    signedInAs('uuid-one');
    await provider.refresh();
    assert.ok(history().includes(88));

    // The router going away is reported as such, and the last reading stays.
    router.state.answer = (response) => { response.writeHead(503).end(); };
    await provider.refresh();
    assert.equal(provider.health().connected, false);
    assert.match(provider.health().error ?? '', /router answered 503/);
    assert.ok(provider.overview().limits.sevenDay);
    provider.stop();
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    store.close();
    await router.close();
    removeDir(directory);
  }
});
