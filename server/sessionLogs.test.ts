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

for (const { name, metadata, threadId } of [
  {
    name: 'attributes a fork to its native thread instead of its root session or seed',
    metadata: {
      id: '11111111-1111-4111-8111-111111111111',
      session_id: '22222222-2222-4222-8222-222222222222',
      forked_from_id: '33333333-3333-4333-8333-333333333333'
    },
    threadId: '11111111-1111-4111-8111-111111111111'
  },
  {
    name: 'keeps native id-only session headers working',
    metadata: { id: '11111111-1111-4111-8111-111111111111' },
    threadId: '11111111-1111-4111-8111-111111111111'
  },
  {
    name: 'keeps session_id-only legacy headers working',
    metadata: { session_id: '22222222-2222-4222-8222-222222222222' },
    threadId: '22222222-2222-4222-8222-222222222222'
  }
]) {
  test(name, async () => {
    const tmp_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-session-identity-'));
    const source_file = path.join(tmp_dir, 'rollout.jsonl');
    const records = [
      { type: 'session_meta', payload: metadata },
      { type: 'turn_context', payload: { model: 'gpt-5.6-sol' } },
      {
        timestamp: '2026-12-03T00:00:00.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } }
        }
      }
    ];
    fs.writeFileSync(source_file, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
    try {
      const parsed = await parseSessionFile(source_file);
      assert.ok(parsed);
      assert.equal(parsed.summary.threadId, threadId);
      assert.equal(parsed.summary.totalTokens, 12);
      assert.equal(parsed.events.length, 1);
      assert.equal(parsed.events[0].threadId, threadId);
      assert.equal(parsed.events[0].totalTokens, 12);
    } finally {
      fs.rmSync(tmp_dir, { recursive: true, force: true });
    }
  });
}
