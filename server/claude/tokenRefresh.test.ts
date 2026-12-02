import assert from 'node:assert/strict';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { ClaudeCredentialStatus } from './credentials.js';
import {
  claudeSignInMessage,
  createTokenRefresher,
  redactedTail,
  REFRESH_MIN_INTERVAL_MS,
  type SpawnFn
} from './tokenRefresh.js';

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 4242;
  killed = false;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

interface SpawnCall {
  command: string;
  args: string[];
  options: SpawnOptions;
  child: FakeChild;
}

/** A spawn that records its calls; `behave` decides how each fake child ends. */
function fakeSpawn(behave: (child: FakeChild, call: number) => void = (child) => {
  setImmediate(() => child.emit('close', 0, null));
}) {
  const calls: SpawnCall[] = [];
  const spawn: SpawnFn = (command, args, options) => {
    const child = new FakeChild();
    calls.push({ command, args, options, child });
    behave(child, calls.length);
    return child as unknown as ChildProcess;
  };
  return { spawn, calls };
}

function clock(start = 1_000_000) {
  let current = start;
  return { now: () => current, advance: (ms: number) => { current += ms; } };
}

const quiet = () => {};

test('nothing runs when CLAUDE_REFRESH_COMMAND is unset or blank', async () => {
  for (const command of [undefined, null, '', '   ']) {
    const { spawn, calls } = fakeSpawn();
    const refresher = createTokenRefresher({ command, spawn, log: quiet });
    assert.equal(refresher.enabled, false);
    assert.deepEqual(await refresher.maybeRefresh('expired'), { status: 'disabled' });
    assert.equal(calls.length, 0);
  }
});

test('runs only for an expired sign-in, never for signed-out or missing', async () => {
  const { spawn, calls } = fakeSpawn();
  const refresher = createTokenRefresher({ command: 'claude auth status', spawn, log: quiet });
  for (const state of ['ok', 'signed-out', 'missing'] as const) {
    assert.deepEqual(await refresher.maybeRefresh(state), { status: 'not-needed' });
  }
  assert.equal(calls.length, 0);

  const outcome = await refresher.maybeRefresh('expired');
  assert.equal(outcome.status, 'ran');
  assert.equal(outcome.status === 'ran' && outcome.attempt.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'claude auth status');
  assert.deepEqual(calls[0].args, []);
  assert.equal(calls[0].options.shell, true);
  assert.equal(calls[0].options.windowsHide, true);
  assert.deepEqual(calls[0].options.stdio, ['ignore', 'pipe', 'pipe']);
});

test('at most one run per 30 minutes, failed runs included', async () => {
  const time = clock();
  const { spawn, calls } = fakeSpawn((child) => setImmediate(() => child.emit('close', 1, null)));
  const refresher = createTokenRefresher({ command: 'renew', spawn, now: time.now, log: quiet });

  const first = await refresher.maybeRefresh('expired');
  assert.equal(first.status === 'ran' && first.attempt.detail, 'exit code 1');
  assert.equal(refresher.lastAttempt()?.ok, false);

  time.advance(10 * 60_000);
  const limited = await refresher.maybeRefresh('expired');
  assert.deepEqual(limited, { status: 'rate-limited', nextAttemptAt: 1_000_000 + REFRESH_MIN_INTERVAL_MS });
  assert.equal(calls.length, 1);

  time.advance(20 * 60_000);
  assert.equal((await refresher.maybeRefresh('expired')).status, 'ran');
  assert.equal(calls.length, 2);
});

test('overlapping polls share one run', async () => {
  const { spawn, calls } = fakeSpawn((child) => setTimeout(() => child.emit('close', 0, null), 10));
  const refresher = createTokenRefresher({ command: 'renew', spawn, log: quiet });
  const [a, b] = await Promise.all([refresher.maybeRefresh('expired'), refresher.maybeRefresh('expired')]);
  assert.equal(calls.length, 1);
  assert.equal(a, b);
});

test('a hung command is killed after the timeout', async () => {
  const { spawn, calls } = fakeSpawn(() => {});
  const killed: ChildProcess[] = [];
  const refresher = createTokenRefresher({
    command: 'renew',
    spawn,
    timeoutMs: 20,
    killTree: (child) => killed.push(child),
    log: quiet
  });
  const outcome = await refresher.maybeRefresh('expired');
  assert.equal(outcome.status === 'ran' && outcome.attempt.ok, false);
  assert.equal(outcome.status === 'ran' && outcome.attempt.detail, 'timed out after 0 s');
  assert.equal(killed.length, 1);
  assert.equal(killed[0], calls[0].child as unknown as ChildProcess);
});

test('spawn failures are reported, not thrown', async () => {
  const throwing = createTokenRefresher({
    command: 'renew',
    spawn: () => { throw new Error('spawn EPERM'); },
    log: quiet
  });
  const thrown = await throwing.maybeRefresh('expired');
  assert.deepEqual(thrown.status === 'ran' && thrown.attempt.ok, false);
  assert.equal(thrown.status === 'ran' && thrown.attempt.detail, 'spawn EPERM');

  const { spawn } = fakeSpawn((child) => setImmediate(() => child.emit('error', new Error('spawn renew ENOENT'))));
  const erroring = createTokenRefresher({ command: 'renew', spawn, log: quiet });
  const errored = await erroring.maybeRefresh('expired');
  assert.equal(errored.status === 'ran' && errored.attempt.detail, 'spawn renew ENOENT');
});

test('stderr is reduced to one redacted line', () => {
  assert.equal(redactedTail('first\n  token sk-ant-oat01-abcDEF_123-xyz refreshed  \n\n'), 'token [redacted] refreshed');
  assert.equal(redactedTail(`Bearer ${'a'.repeat(48)}`), 'Bearer [redacted]');
  assert.equal(redactedTail('x'.repeat(10) + ' ' + 'y '.repeat(200)).length, 200);
  assert.equal(redactedTail(''), '');
});

test('each sign-in state has its own dashboard message', async () => {
  const missing: ClaudeCredentialStatus = { state: 'missing', credentials: null, source: null };
  const signedOut: ClaudeCredentialStatus = { state: 'signed-out', credentials: null, source: 'file' };
  const expired: ClaudeCredentialStatus = {
    state: 'expired',
    source: 'file',
    credentials: {
      accessToken: 'test-access-value',
      expiresAt: 1_800_000_000,
      hasRefreshToken: true,
      subscriptionType: null,
      rateLimitTier: null,
      source: 'file'
    }
  };
  assert.match(claudeSignInMessage(missing), /sign-in not found.*claude auth login/);
  assert.match(claudeSignInMessage(signedOut), /signed out on this machine.*claude auth login/);
  assert.doesNotMatch(claudeSignInMessage(signedOut), /expired/);
  assert.match(claudeSignInMessage(expired), /expired .*set CLAUDE_REFRESH_COMMAND/);
  assert.doesNotMatch(claudeSignInMessage(expired), /test-access-value/);

  const time = clock(5_000_000);
  const { spawn } = fakeSpawn((child) => setImmediate(() => child.emit('close', 2, null)));
  const refresher = createTokenRefresher({ command: 'renew', spawn, now: time.now, log: quiet });
  await refresher.maybeRefresh('expired');
  time.advance(5 * 60_000);
  const message = claudeSignInMessage(expired, refresher, time.now());
  assert.match(message, /CLAUDE_REFRESH_COMMAND ran at .*\(exit code 2\) but the token is still expired; trying again in 25 min/);
});
