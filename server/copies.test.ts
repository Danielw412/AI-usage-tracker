import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { claudeSessionSource } from './claude/sessionLogs.js';
import { createUsageStore, type StoredThreadEvent, type UsageStore } from './db.js';
import { indexSessionFile, scanAllSessions } from './sessionScan.js';
import { baseTime, eventRecords, parsed, partSummary, remoteEvent, removeDir, tempDir } from './testSupport.js';

const ORIGINAL = '11111111-2222-4333-8444-555555555555';
const FORK = '99999999-8888-4777-8666-555555555555';
const PER_MESSAGE = 21_005 + 300;
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

function claudeStore(directory: string, options: { outbox?: boolean; deviceId?: string; file?: string } = {}): UsageStore {
  return createUsageStore({
    file: options.file ?? 'claude.sqlite',
    provider: 'claude',
    dataDir: directory,
    deviceId: options.deviceId ?? 'laptop',
    outbox: options.outbox
  });
}

/** One prompt and its response per message id, as Claude Code writes them. */
function transcript(sessionId: string, start: number, messages: number[]): unknown[] {
  return messages.flatMap((message) => [
    {
      type: 'user', uuid: `${sessionId}-u${message}`, sessionId, cwd: '/repo', entrypoint: 'cli', promptId: `turn-${message}`,
      timestamp: iso(start + message * 60), message: { role: 'user', content: `Request ${message}` }
    },
    {
      type: 'assistant', uuid: `${sessionId}-a${message}`, sessionId, cwd: '/repo', entrypoint: 'cli',
      timestamp: iso(start + message * 60 + 5),
      message: {
        id: `msg_${message}`, model: 'claude-fable-5-1', role: 'assistant', content: [{ type: 'text' }],
        usage: { input_tokens: 5, cache_creation_input_tokens: 1_000, cache_read_input_tokens: 20_000, output_tokens: 300 }
      }
    }
  ]);
}

function write(file: string, records: unknown[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
}

function tokensByThread(store: UsageStore): Record<string, number> {
  return Object.fromEntries(store.getThreadSummaries().map((thread) => [thread.threadId, thread.totalTokens / PER_MESSAGE]));
}

function eventCount(store: UsageStore): number {
  return store.getTokenEventsBetween(0, Number.MAX_SAFE_INTEGER).length;
}

test('messages copied into a forked session count once, for the chat that had them first', async () => {
  const directory = tempDir('copies-fork');
  const store = claudeStore(directory);
  try {
    const projects = path.join(directory, 'projects');
    const source = claudeSessionSource(projects);
    const start = baseTime(1);
    // Names sort the other way round: the older file must win, not the first name.
    const original = path.join(projects, '-repo', `${FORK}.jsonl`);
    const fork = path.join(projects, '-repo', `${ORIGINAL}.jsonl`);
    write(original, transcript(FORK, start, [1, 2, 3]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    write(fork, transcript(ORIGINAL, start, [1, 2, 3, 4]));
    assert.deepEqual(await source.listFiles(), [original, fork]);

    await scanAllSessions(store, source);
    assert.equal(eventCount(store), 4);
    assert.deepEqual(tokensByThread(store), { [FORK]: 3, [ORIGINAL]: 1 });

    // Both keep growing on their own.
    fs.appendFileSync(original, `${transcript(FORK, start, [5]).map((record) => JSON.stringify(record)).join('\n')}\n`);
    fs.appendFileSync(fork, `${transcript(ORIGINAL, start, [6]).map((record) => JSON.stringify(record)).join('\n')}\n`);
    const result = await scanAllSessions(store, source);
    assert.equal(result.incremental, 2);
    assert.deepEqual(tokensByThread(store), { [FORK]: 4, [ORIGINAL]: 2 });
  } finally {
    store.close();
    removeDir(directory);
  }
});

test('a copy takes over when the chat that owned the messages goes away', async () => {
  const directory = tempDir('copies-takeover');
  const store = claudeStore(directory);
  try {
    const projects = path.join(directory, 'projects');
    const source = claudeSessionSource(projects);
    const start = baseTime(1);
    const original = path.join(projects, '-repo', `${ORIGINAL}.jsonl`);
    const fork = path.join(projects, '-repo', `${FORK}.jsonl`);
    write(original, transcript(ORIGINAL, start, [1, 2, 3]));
    await indexSessionFile(store, source, original);
    write(fork, transcript(FORK, start, [1, 2, 3, 4]));
    await indexSessionFile(store, source, fork);
    assert.deepEqual(tokensByThread(store), { [ORIGINAL]: 3, [FORK]: 1 });

    // The original loses its last message: the fork still has it.
    write(original, transcript(ORIGINAL, start, [1, 2]));
    assert.equal(await indexSessionFile(store, source, original), 'full');
    assert.deepEqual(tokensByThread(store), { [ORIGINAL]: 2, [FORK]: 2 });

    // Claude Code marks the original as continued in the fork, which is already
    // indexed and does not change: nothing may be lost with the original.
    fs.appendFileSync(original, `${JSON.stringify({ type: 'continued-in', sessionId: ORIGINAL, continuedInSessionId: FORK, timestamp: iso(start + 900) })}\n`);
    await indexSessionFile(store, source, original);
    assert.deepEqual(tokensByThread(store), { [FORK]: 4 });
    assert.equal(eventCount(store), 4);
  } finally {
    store.close();
    removeDir(directory);
  }
});

test('a takeover on a collector reaches the server, whatever the upload order', async () => {
  const directory = tempDir('copies-sync');
  const collector = claudeStore(path.join(directory, 'laptop'), { outbox: true });
  const server = claudeStore(path.join(directory, 'server'), { deviceId: 'server' });
  const sync = () => {
    const records = collector.readOutbox(10_000);
    server.ingestRemoteRecords('laptop', parsed(records.map(({ kind, key, data }) => ({ kind, key, data }))));
    collector.ackOutbox(records.map((record) => record.seq));
  };
  try {
    collector.exportAllToOutbox('server-instance');
    const projects = path.join(directory, 'projects');
    const source = claudeSessionSource(projects);
    const start = baseTime(1);
    const original = path.join(projects, '-repo', `${ORIGINAL}.jsonl`);
    const fork = path.join(projects, '-repo', `${FORK}.jsonl`);
    write(original, transcript(ORIGINAL, start, [1, 2, 3]));
    await indexSessionFile(collector, source, original);
    write(fork, transcript(FORK, start, [1, 2, 3, 4]));
    await indexSessionFile(collector, source, fork);
    sync();
    assert.deepEqual(tokensByThread(server), { [ORIGINAL]: 3, [FORK]: 1 });

    // One message changes hands (an upload of the same id under another part)...
    write(original, transcript(ORIGINAL, start, [1, 2]));
    await indexSessionFile(collector, source, original);
    sync();
    assert.deepEqual(tokensByThread(server), { [ORIGINAL]: 2, [FORK]: 2 });

    // ...and then the rest, with the original.
    collector.removeSessionParts([`-repo/${ORIGINAL}.jsonl`]);
    sync();
    assert.deepEqual(tokensByThread(collector), { [FORK]: 4 });
    assert.deepEqual(tokensByThread(server), { [FORK]: 4 });
  } finally {
    collector.close();
    server.close();
    removeDir(directory);
  }
});

test('a transcript on two devices moves to the other one when the first withdraws it', () => {
  const directory = tempDir('copies-devices');
  const server = claudeStore(directory, { deviceId: 'server' });
  try {
    const at = baseTime(1);
    const events = [remoteEvent('e1', 'chat', at, 0.5), remoteEvent('e2', 'chat', at + 60, 0.5)];
    server.ingestRemoteRecords('laptop', eventRecords(events));
    server.ingestRemoteRecords('desktop', eventRecords(events));
    assert.deepEqual(server.getDeviceUsage().map((row) => [row.deviceId, row.events]), [['laptop', 2]]);

    server.ingestRemoteRecords('laptop', parsed([{ kind: 'remove-part', key: 'chat.jsonl', data: { partId: 'chat.jsonl' } }]));
    assert.deepEqual(server.getDeviceUsage().map((row) => [row.deviceId, row.events]), [['desktop', 2]]);

    // The desktop drops one itself, and nobody else is left to take it.
    server.ingestRemoteRecords('desktop', parsed([{ kind: 'remove-event', key: 'e1', data: { eventId: 'e1' } }]));
    assert.equal(eventCount(server), 1);
  } finally {
    server.close();
    removeDir(directory);
  }
});

test('old rows of a deleted transcript are removed only where a continuation really repeats them', () => {
  const directory = tempDir('copies-orphans');
  const store = claudeStore(directory);
  try {
    const at = baseTime(3);
    const event = (key: string, threadId: string, index: number, tokens = 1_000 + index): StoredThreadEvent => ({
      // The last message before a copy is logged a moment later in the old file.
      eventKey: key, threadId, sourceFile: `/logs/${threadId}.jsonl`,
      observedAt: at + index * 60 + (threadId === 'mostly-copied' && index === 4 ? 2 : 0), model: 'claude-fable-5-1',
      inputTokens: tokens, cachedInputTokens: 0, outputTokens: 50, reasoningOutputTokens: 0, totalTokens: tokens + 50,
      estimatedApiCostUsd: 0.01
    });
    const add = (threadId: string, indexes: number[]) => store.replaceThreadData(
      partSummary(threadId, `${threadId}.jsonl`, { sourceFile: `/logs/${threadId}.jsonl` }),
      indexes.map((index) => event(`${threadId}-${index}`, threadId, index)),
      []
    );
    add('continued', [1, 2, 3, 4, 5, 6]); // file still there
    add('mostly-copied', [1, 2, 3, 4, 20]); // gone; one message of its own
    add('all-copied', [3, 4, 5]); // gone; nothing of its own
    add('coincidence', [5, 6, 30]); // gone; two matches are not enough
    add('also-on-disk', [1, 2, 3]); // file still there: re-indexing handles it, not this
    const onDisk = new Set(['/logs/continued.jsonl', '/logs/also-on-disk.jsonl']);

    assert.deepEqual(store.removeOrphanedCopies((file) => onDisk.has(file)), { events: 7, parts: 1 });
    const left = Object.fromEntries(store.getThreadSummaries().map((thread) => {
      const count = store.getTokenEventsBetween(0, Number.MAX_SAFE_INTEGER).filter((row) => row.threadId === thread.threadId).length;
      return [thread.threadId, count];
    }));
    assert.deepEqual(left, { continued: 6, 'mostly-copied': 1, coincidence: 3, 'also-on-disk': 3 });
    assert.deepEqual(store.removeOrphanedCopies((file) => onDisk.has(file)), { events: 0, parts: 0 });
  } finally {
    store.close();
    removeDir(directory);
  }
});
