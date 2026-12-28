import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { StoredThreadEvent } from './db.js';
import { createPriceFeed, parsePriceList } from './priceFeed.js';
import { effectivePricing, estimateUsageCost, findPricing, setDownloadedPricing } from './pricing.js';
import { baseTime, eventRecords, openStore, parsed, partSummary, remoteEvent, removeDir, tempDir } from './testSupport.js';
import type { PromptMetric } from './types.js';

const NEW_MODEL = 'gpt-9-nova';

/** Entries as LiteLLM writes them, in dollars per token. */
const LIST = {
  sample_spec: { litellm_provider: 'one of the supported providers', mode: 'chat', input_cost_per_token: 0 },
  [NEW_MODEL]: {
    litellm_provider: 'openai', mode: 'responses', input_cost_per_token: 8e-6, cache_read_input_token_cost: 4e-7,
    cache_creation_input_token_cost: 1e-5, output_cost_per_token: 4e-5,
    input_cost_per_token_above_272k_tokens: 1.6e-5, output_cost_per_token_above_272k_tokens: 6e-5
  },
  'claude-saga-9': {
    litellm_provider: 'anthropic', mode: 'chat', input_cost_per_token: 4e-6, cache_read_input_token_cost: 2e-7,
    cache_creation_input_token_cost: 5e-6, cache_creation_input_token_cost_above_1hr: 8e-6, output_cost_per_token: 2e-5
  },
  // A different price for a model config/pricing.json lists.
  'claude-opus-5-5': { litellm_provider: 'anthropic', mode: 'chat', input_cost_per_token: 1e-3, output_cost_per_token: 1e-3 },
  'gpt-9-unpriced': { litellm_provider: 'openai', mode: 'chat', input_cost_per_token: 0, output_cost_per_token: 0 },
  'gpt-9-image': { litellm_provider: 'openai', mode: 'image_generation', input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 },
  'azure/gpt-9-reseller': { litellm_provider: 'azure', mode: 'chat', input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 }
};

const usage = {
  inputTokens: 100_000, cachedInputTokens: 60_000, cacheWriteInputTokens: 10_000, cacheWrite1hInputTokens: 10_000,
  outputTokens: 1_000, reasoningOutputTokens: 0, totalTokens: 101_000
};

function near(actual: number | null | undefined, expected: number): void {
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) < 1e-9, `expected ${expected}, got ${actual}`);
}

test('downloaded prices fill the gaps, and config/pricing.json always wins', () => {
  try {
    assert.equal(findPricing(NEW_MODEL), null);
    const models = parsePriceList(LIST);
    assert.deepEqual(models.map((model) => model.id), [NEW_MODEL, 'claude-saga-9', 'claude-opus-5-5']);
    setDownloadedPricing(models);

    near(estimateUsageCost(NEW_MODEL, usage), (30_000 * 8 + 60_000 * 0.4 + 10_000 * 10 + 1_000 * 40) / 1e6);
    near(estimateUsageCost('claude-saga-9[1m]', usage), (30_000 * 4 + 60_000 * 0.2 + 10_000 * 8 + 1_000 * 20) / 1e6);
    // Above the threshold every token of the request bills at the higher rate.
    near(
      estimateUsageCost(NEW_MODEL, { ...usage, inputTokens: 300_000, cachedInputTokens: 0, cacheWriteInputTokens: 0 }),
      (300_000 * 16 + 1_000 * 60) / 1e6
    );
    assert.equal(findPricing(`${NEW_MODEL}-2026-12-01`)?.id, NEW_MODEL);
    assert.equal(findPricing(`${NEW_MODEL}-mini`), null);
    assert.equal(findPricing('claude-opus-5-5')?.inputPerMillion, 4);
    const listed = effectivePricing().models.filter((model) => model.id === 'claude-opus-5-5');
    assert.deepEqual(listed.map((model) => model.inputPerMillion), [4]);
    assert.ok(effectivePricing().models.some((model) => model.id === NEW_MODEL));
  } finally {
    setDownloadedPricing([]);
  }
});

test('the price list is downloaded once a day, kept across restarts, and survives a bad answer', async () => {
  const directory = tempDir('price-feed');
  let clock = Date.UTC(2026, 11, 28);
  let updates = 0;
  const requests: Array<string | null> = [];
  let answer: () => Response = () => new Response(JSON.stringify(LIST), { status: 200, headers: { etag: '"v1"' } });
  const feed = () => createPriceFeed({
    dataDir: directory,
    now: () => clock,
    onUpdate: () => { updates += 1; },
    fetch: (async (_url: unknown, init?: RequestInit) => {
      requests.push(new Headers(init?.headers).get('if-none-match'));
      return answer();
    }) as typeof fetch
  });
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (message: string) => { warnings.push(message); };
  try {
    const first = feed();
    assert.equal(await first.refresh(), true);
    assert.equal(updates, 1);
    assert.equal(findPricing(NEW_MODEL)?.inputPerMillion, 8);
    assert.equal(await first.refresh(), false);
    assert.equal(requests.length, 1, 'the list is still fresh');

    // A restart has prices before it reaches the network.
    setDownloadedPricing([]);
    const second = feed();
    assert.equal(findPricing(NEW_MODEL)?.inputPerMillion, 8);
    clock += 25 * 3_600_000;
    answer = () => new Response(null, { status: 304 });
    assert.equal(await second.refresh(), false);
    assert.deepEqual(requests, [null, '"v1"']);
    assert.equal(updates, 1);

    // Errors and a changed format keep the prices we have, and are said once.
    clock += 25 * 3_600_000;
    for (const bad of [
      () => new Response('nope', { status: 503 }),
      () => new Response('{"models": []}', { status: 200 }),
      () => { throw new Error('offline'); }
    ]) {
      answer = bad;
      assert.equal(await second.refresh(), false);
      assert.equal(findPricing(NEW_MODEL)?.inputPerMillion, 8);
    }
    assert.equal(warnings.length, 1);

    // It is retried until it works, without waiting another day.
    answer = () => new Response(JSON.stringify({ ...LIST, [NEW_MODEL]: { ...LIST[NEW_MODEL], input_cost_per_token: 6e-6 } }));
    assert.equal(await second.refresh(), true);
    assert.equal(updates, 2);
    assert.equal(findPricing(NEW_MODEL)?.inputPerMillion, 6);
    assert.deepEqual(fs.readdirSync(directory), ['model-prices.json']);
  } finally {
    console.warn = warn;
    setDownloadedPricing([]);
    removeDir(directory);
  }
});

function promptMetric(promptId: string, threadId: string, startedAt: number, completedAt: number, totalTokens: number): PromptMetric {
  return {
    promptId, sourceFile: `/logs/${threadId}.jsonl`, threadId, turnId: promptId, sequence: 1, prompt: 'Do it', startedAt, completedAt,
    durationMs: 1_000, timeToFirstTokenMs: null, timingEstimated: false, primaryModel: NEW_MODEL, models: [NEW_MODEL],
    inputTokens: totalTokens, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens,
    estimatedApiCostUsd: null, pricingStatus: 'unknown'
  };
}

test('usage stored without a price gets one, with its prompts, on every device', () => {
  const directory = tempDir('price-stored');
  const store = openStore(directory, 'server');
  try {
    const at = baseTime(1);
    const event = (key: string, observedAt: number, model = NEW_MODEL): StoredThreadEvent => ({
      eventKey: key, threadId: 'chat', sourceFile: '/logs/chat.jsonl', observedAt, model, ...usage, estimatedApiCostUsd: null
    });
    store.replaceThreadData(
      partSummary('chat', 'chat.jsonl', { primaryModel: NEW_MODEL }),
      [event('a', at), event('b', at + 60), event('c', at + 600), event('d', at + 700, 'codex-auto-review')],
      [
        promptMetric('whole', 'chat', at - 5, at + 60, 2 * usage.totalTokens),
        // Its tokens do not add up (some belong to another chat): no guess.
        promptMetric('unclear', 'chat', at + 590, at + 610, 5)
      ]
    );
    store.ingestRemoteRecords('laptop', eventRecords([{ ...remoteEvent('r', 'laptop-chat', at + 30, null), model: NEW_MODEL }]));
    const attribution = { scope: 'all', durationMins: 300, signature: 's', resultJson: '{}' };
    store.putWindowAttribution({ ...attribution, resetsAt: at + 18_000, bankStart: at - 100, bankEnd: at + 18_000 });
    store.putWindowAttribution({ ...attribution, resetsAt: at - 1_000, bankStart: at - 19_000, bankEnd: at - 1_000 });

    assert.deepEqual(store.repriceUnpriced(), { events: 0, prompts: 0 });
    assert.equal(store.countWindowAttribution(), 2);

    setDownloadedPricing(parsePriceList(LIST));
    assert.deepEqual(store.repriceUnpriced(), { events: 4, prompts: 1 });
    const cost = estimateUsageCost(NEW_MODEL, usage)!;
    const threads = new Map(store.getThreadSummaries().map((thread) => [thread.threadId, thread]));
    near(threads.get('chat')?.estimatedApiCostUsd, 3 * cost);
    // Auto-review has no public price and does not make a chat "partly priced".
    assert.equal(threads.get('chat')?.pricingStatus, 'exact-model-match');
    near(threads.get('laptop-chat')?.estimatedApiCostUsd, (900 * 8 + 100 * 40) / 1e6);
    const prompts = new Map(threads.get('chat')?.prompts.map((prompt) => [prompt.promptId, prompt]));
    near(prompts.get('whole')?.estimatedApiCostUsd, 2 * cost);
    assert.equal(prompts.get('whole')?.pricingStatus, 'exact-model-match');
    assert.equal(prompts.get('unclear')?.estimatedApiCostUsd, null);
    // Only the window the usage falls in has to be split again.
    assert.equal(store.countWindowAttribution(), 1);
    assert.deepEqual(store.repriceUnpriced(), { events: 0, prompts: 0 });
  } finally {
    setDownloadedPricing([]);
    store.close();
    removeDir(directory);
  }
});

test('the server prices what a collector without a price list sends', () => {
  const directory = tempDir('price-ingest');
  const collector = openStore(path.join(directory, 'laptop'), 'laptop', { outbox: true });
  const server = openStore(path.join(directory, 'server'), 'server');
  try {
    const at = baseTime(1);
    collector.exportAllToOutbox('server-instance');
    collector.replaceThreadData(
      partSummary('chat', 'chat.jsonl', { primaryModel: NEW_MODEL }),
      [{ eventKey: 'a', threadId: 'chat', sourceFile: '/logs/chat.jsonl', observedAt: at, model: NEW_MODEL, ...usage, estimatedApiCostUsd: null }],
      [promptMetric('p', 'chat', at - 5, at, usage.totalTokens)]
    );
    setDownloadedPricing(parsePriceList(LIST));
    const upload = () => server.ingestRemoteRecords(
      'laptop',
      parsed(collector.readOutbox(100).map(({ kind, key, data }) => ({ kind, key, data })))
    );
    upload();
    const [thread] = server.getThreadSummaries();
    near(thread.estimatedApiCostUsd, estimateUsageCost(NEW_MODEL, usage)!);
    near(thread.prompts[0].estimatedApiCostUsd, estimateUsageCost(NEW_MODEL, usage)!);

    // Sending the same records again changes nothing.
    const version = server.eventVersion();
    upload();
    assert.equal(server.eventVersion(), version);
  } finally {
    setDownloadedPricing([]);
    collector.close();
    server.close();
    removeDir(directory);
  }
});
