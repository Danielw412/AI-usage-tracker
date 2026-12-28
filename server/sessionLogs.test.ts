import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cleanDisplayText, cleanUserMessage, extractRawUserMessage } from './messageText.js';
import { parseSessionFile } from './sessionLogs.js';

test('extracts user messages from the current response item format', () => {
  const record = {
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: 'Fix the dashboard' },
        { type: 'input_image', image_url: 'data:image/png;base64,ignored' }
      ]
    }
  };
  assert.equal(extractRawUserMessage(record), 'Fix the dashboard');
});

test('cleans request wrappers, escaped markdown, and HTML entities', () => {
  assert.equal(
    cleanUserMessage(
      '# Files mentioned by the user:\nfile.png\n## My request: Build the \\*\\*usage view\\*\\*.&#x20;'
    ),
    'Build the **usage view**.'
  );
  assert.equal(cleanDisplayText('Use the \\`Codex SDK\\`'), 'Use the `Codex SDK`');
  assert.equal(cleanUserMessage('<environment_context>private runtime state</environment_context>'), null);
});

test('parses prompt metrics from current Codex session records', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-dashboard-session-'));
  const sourceFile = path.join(temporaryDirectory, 'rollout.jsonl');
  const records = [
    {
      timestamp: '2026-08-29T00:00:00.000Z',
      type: 'session_meta',
      payload: { id: 'thread-current-format', cwd: 'C:/repo', thread_source: 'main' }
    },
    {
      timestamp: '2026-08-29T00:00:01.000Z',
      type: 'turn_context',
      payload: { model: 'gpt-5.6-sol', turn_id: 'turn-1' }
    },
    {
      timestamp: '2026-08-29T00:00:02.000Z',
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: 'turn-1', started_at: 1_787_961_602 }
    },
    {
      timestamp: '2026-08-29T00:00:02.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '<environment_context>ignored</environment_context>' }]
      }
    },
    {
      timestamp: '2026-08-29T00:00:03.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '## My request: Fix search and filters' }]
      }
    },
    {
      timestamp: '2026-08-29T00:00:04.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 100,
            cached_input_tokens: 60,
            output_tokens: 20,
            total_tokens: 120
          }
        }
      }
    },
    {
      timestamp: '2026-08-29T00:00:06.000Z',
      type: 'event_msg',
      payload: {
        type: 'task_complete',
        completed_at: 1_787_961_606,
        duration_ms: 4_000,
        time_to_first_token_ms: 2_000
      }
    }
  ];

  fs.writeFileSync(sourceFile, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  try {
    const parsed = await parseSessionFile(sourceFile);
    assert.ok(parsed);
    assert.equal(parsed.summary.title, 'Fix search and filters');
    assert.equal(parsed.summary.userMessageCount, 1);
    assert.equal(parsed.prompts.length, 1);
    assert.equal(parsed.prompts[0].totalTokens, 120);
    assert.equal(parsed.prompts[0].durationMs, 4_000);
    assert.equal(parsed.prompts[0].timeToFirstTokenMs, 2_000);
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('keeps plugin mentions readable in cleaned prompts', () => {
  assert.equal(
    cleanUserMessage('[@Chrome](plugin://browser@openai-bundled?browserFamily=chrome)&#x20;\n\nGo through my Gmail'),
    '@Chrome Go through my Gmail'
  );
});

function writeRollout(records: unknown[]): { file: string; cleanup: () => void } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-dashboard-session-'));
  const file = path.join(directory, 'rollout.jsonl');
  fs.writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  return { file, cleanup: () => fs.rmSync(directory, { recursive: true, force: true }) };
}

function turn(turnId: string, second: number, text: string): unknown[] {
  const at = (offset: number) => new Date(Date.UTC(2026, 10, 27, 1, 0, second + offset)).toISOString();
  return [
    { timestamp: at(0), type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } },
    { timestamp: at(0), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } },
    {
      timestamp: at(0),
      type: 'event_msg',
      payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text }] } }
    },
    {
      timestamp: at(1),
      type: 'event_msg',
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } }
    },
    { timestamp: at(2), type: 'event_msg', payload: { type: 'task_complete', duration_ms: 2_000 } }
  ];
}

test('counts a prompt repeated in a later turn, but not its duplicate copy in the same turn', async () => {
  const { file, cleanup } = writeRollout([
    { timestamp: '2026-11-27T01:00:00.000Z', type: 'session_meta', payload: { id: 'thread-repeat', cwd: 'C:/repo' } },
    { timestamp: '2026-11-27T01:00:00.000Z', type: 'turn_context', payload: { model: 'gpt-5.6-sol' } },
    ...turn('turn-1', 1, 'Fix the tests'),
    ...turn('turn-2', 10, 'continue'),
    ...turn('turn-3', 20, 'continue')
  ]);
  try {
    const parsed = await parseSessionFile(file);
    assert.ok(parsed);
    assert.deepEqual(parsed.prompts.map((prompt) => prompt.prompt), ['Fix the tests', 'continue', 'continue']);
    assert.equal(parsed.summary.userMessageCount, 3);
    assert.deepEqual(parsed.prompts.map((prompt) => prompt.totalTokens), [15, 15, 15]);
  } finally {
    cleanup();
  }
});

test('keeps quota samples from records that carry no token usage', async () => {
  const rateLimits = {
    limit_id: 'codex',
    primary: { used_percent: 12, window_minutes: 300, resets_at: 1_795_000_000 },
    secondary: { used_percent: 40, window_minutes: 10_080, resets_at: 1_795_500_000 }
  };
  const { file, cleanup } = writeRollout([
    { timestamp: '2026-11-27T01:00:00.000Z', type: 'session_meta', payload: { id: 'thread-limits', cwd: 'C:/repo' } },
    // The first token_count of a session has no usage yet, only the quota state.
    { timestamp: '2026-11-27T01:00:01.000Z', type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: rateLimits } },
    ...turn('turn-1', 2, 'Fix the tests')
  ]);
  try {
    const parsed = await parseSessionFile(file);
    assert.ok(parsed);
    assert.deepEqual(
      parsed.limits.map((limit) => [limit.windowDurationMins, limit.usedPercent, limit.observedAt]),
      [[300, 12, Date.parse('2026-11-27T01:00:01Z') / 1000], [10_080, 40, Date.parse('2026-11-27T01:00:01Z') / 1000]]
    );
  } finally {
    cleanup();
  }
});

test('counts a token_count logged twice once, and ignores one that only reports the context size', async () => {
  const at = (second: number) => `2026-11-27T01:00:${String(second).padStart(2, '0')}.000Z`;
  const count = (second: number, last: Record<string, number>, total: Record<string, number>, usedPercent: number) => ({
    timestamp: at(second),
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { last_token_usage: last, total_token_usage: total },
      rate_limits: { limit_id: 'codex', primary: { used_percent: usedPercent, window_minutes: 300, resets_at: 1_795_760_000 } }
    }
  });
  const request = { input_tokens: 1_000, cached_input_tokens: 400, output_tokens: 100, total_tokens: 1_100 };
  const twice = { input_tokens: 2_000, cached_input_tokens: 800, output_tokens: 200, total_tokens: 2_200 };
  const { file, cleanup } = writeRollout([
    { timestamp: at(0), type: 'session_meta', payload: { id: 'thread-counts', cwd: 'C:/repo' } },
    { timestamp: at(0), type: 'turn_context', payload: { model: 'gpt-5.6-sol' } },
    count(1, request, request, 10),
    // Logged again at the start of the next turn: same totals, newer quota.
    { timestamp: at(2), type: 'turn_context', payload: { model: 'gpt-5.6-sol' } },
    count(2, request, request, 11),
    // A second request that happens to use exactly as many tokens is real.
    count(3, request, twice, 12),
    // After a compaction only the new context size is reported.
    count(4, { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 24_000 }, twice, 12)
  ]);
  try {
    const parsed = await parseSessionFile(file);
    assert.ok(parsed);
    assert.deepEqual(parsed.events.map((event) => event.observedAt), [Date.parse(at(1)) / 1000, Date.parse(at(3)) / 1000]);
    assert.equal(parsed.summary.totalTokens, 2_200);
    // The repeated record still carries a quota sample worth keeping.
    assert.deepEqual(parsed.limits.map((limit) => limit.usedPercent), [10, 11, 12, 12]);
  } finally {
    cleanup();
  }
});
