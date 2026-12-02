import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import express from 'express';
import {
  apiRequestAllowed,
  hostAllowed,
  hostnameOf,
  listenPlan,
  parseAllowedHosts,
  requestGuards
} from './security.js';

const none = { allowedHosts: [] };

/** fetch() will not send a custom Host header, so use http.request for that. */
function statusWithHost(port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: '/', headers: { host } }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on('error', reject);
    request.end();
  });
}

test('host names are parsed without ports or brackets', () => {
  assert.equal(hostnameOf('localhost:8893'), 'localhost');
  assert.equal(hostnameOf('[::1]:8893'), '::1');
  assert.equal(hostnameOf('::1'), '::1');
  assert.equal(hostnameOf('Latitude7370.Tail789481.ts.net.:8893'), 'latitude7370.tail789481.ts.net');
});

test('only names an attacker cannot register publicly pass the Host check by default', () => {
  for (const host of [
    undefined,
    'localhost:8893',
    '127.0.0.1:8893',
    '[::1]:8893',
    '100.87.157.44:8893',
    'latitude7370:8893',
    'latitude7370.tail789481.ts.net:8893',
    'nas.local',
    'box.lan',
    'tracker.home.arpa',
    'app.localhost:5173'
  ]) {
    assert.equal(hostAllowed(host, none), true, `${host} should be allowed`);
  }
  for (const host of ['evil.example.com', 'latitude7370.evil.com', '127.0.0.1.nip.io', 'ts.net.evil.com']) {
    assert.equal(hostAllowed(host, none), false, `${host} should be refused`);
  }
});

test('ALLOWED_HOSTS adds exact names, suffixes, or everything', () => {
  const policy = { allowedHosts: parseAllowedHosts(' Dash.Example.com , .corp.example ') };
  assert.deepEqual(policy.allowedHosts, ['dash.example.com', '.corp.example']);
  assert.equal(hostAllowed('dash.example.com:443', policy), true);
  assert.equal(hostAllowed('a.corp.example', policy), true);
  assert.equal(hostAllowed('corp.example', policy), true);
  assert.equal(hostAllowed('other.example.com', policy), false);
  assert.equal(hostAllowed('anything.example.net', { allowedHosts: ['*'] }), true);
});

test('cross-site and foreign-origin API requests are refused', () => {
  const host = 'latitude7370.tail789481.ts.net:8893';
  assert.equal(apiRequestAllowed({ host }, none), true, 'no Origin: curl, collectors, same-origin GET');
  assert.equal(apiRequestAllowed({ host, origin: `http://${host}`, secFetchSite: 'same-origin' }, none), true);
  assert.equal(apiRequestAllowed({ host: '127.0.0.1:8893', origin: 'http://localhost:5173' }, none), true, 'Vite dev proxy');
  assert.equal(apiRequestAllowed({ host, secFetchSite: 'cross-site' }, none), false);
  assert.equal(apiRequestAllowed({ host, origin: 'https://evil.example.com' }, none), false);
  assert.equal(apiRequestAllowed({ host, origin: 'http://203.0.113.5' }, none), false);
  assert.equal(apiRequestAllowed({ host, origin: 'null' }, none), false);
});

test('the guard middleware answers 421 for foreign hosts and 403 for cross-site API calls', async () => {
  const app = express();
  app.use(requestGuards(none));
  app.post('/api/refresh', (_request, response) => response.json({ ok: true }));
  app.get('/', (_request, response) => response.send('page'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as { port: number };
  const url = `http://127.0.0.1:${port}`;
  try {
    assert.equal((await fetch(`${url}/`)).status, 200);
    assert.equal(await statusWithHost(port, 'rebind.attacker.example'), 421);
    assert.equal(await statusWithHost(port, 'latitude7370.tail789481.ts.net:8893'), 200);
    assert.equal((await fetch(`${url}/api/refresh`, { method: 'POST' })).status, 200);
    assert.equal(
      (await fetch(`${url}/api/refresh`, { method: 'POST', headers: { origin: 'https://evil.example.com' } })).status,
      403
    );
  } finally {
    server.close();
  }
});

test('listening defaults to loopback and keeps loopback next to a private address', () => {
  assert.deepEqual(listenPlan(''), { primary: '127.0.0.1', secondary: null });
  assert.deepEqual(listenPlan('127.0.0.1'), { primary: '127.0.0.1', secondary: null });
  assert.deepEqual(listenPlan('::1'), { primary: '::1', secondary: null });
  assert.deepEqual(listenPlan('0.0.0.0'), { primary: '0.0.0.0', secondary: null });
  assert.deepEqual(listenPlan('*'), { primary: '::', secondary: null });
  assert.deepEqual(listenPlan('100.87.157.44'), { primary: '127.0.0.1', secondary: '100.87.157.44' });
});
