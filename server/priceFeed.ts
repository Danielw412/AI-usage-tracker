import fs from 'node:fs';
import path from 'node:path';
import { debugEnabled } from './providers.js';
import { normalizeModelName, setDownloadedPricing, type ModelPricing } from './pricing.js';

/**
 * Prices for models `config/pricing.json` does not list, from LiteLLM's public
 * price list. New models appear there within a day or so of their release, and
 * until a model has a price its usage is weighted like an average one.
 *
 * The request is a plain download of a public file: it says nothing about this
 * installation or its usage. The parts that matter are kept in
 * `<data>/model-prices.json`, so a restart without a network has prices too.
 */
export const PRICE_LIST_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

const CACHE_FILE = 'model-prices.json';
const CACHE_VERSION = 1;
const MAX_AGE_MS = 24 * 60 * 60_000;
/** How often to look whether the list is due, which is also the retry interval after a failure. */
const CHECK_INTERVAL_MS = 60 * 60_000;
const REQUEST_TIMEOUT_MS = 60_000;
/** Codex and Claude Code are billed by these two; resellers list other prices for the same names. */
const PROVIDERS = new Set(['openai', 'anthropic']);
const TEXT_MODES = new Set(['chat', 'responses', 'completion']);
const LONG_CONTEXT_INPUT = /^input_cost_per_token_above_(\d+)k_tokens$/;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Dollars per token to dollars per million, without floating-point dust. */
function perMillion(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Number((value * 1_000_000).toFixed(6));
}

function pricingFrom(name: string, entry: JsonRecord): ModelPricing | null {
  const input = perMillion(entry.input_cost_per_token);
  const output = perMillion(entry.output_cost_per_token);
  // Zero is a placeholder for a price that is not known yet.
  if (!input || !output) return null;
  const cacheWrite = perMillion(entry.cache_creation_input_token_cost);
  const cacheWrite1h = perMillion(entry.cache_creation_input_token_cost_above_1hr);
  const pricing: ModelPricing = {
    id: name,
    aliases: [],
    provider: entry.litellm_provider as 'openai' | 'anthropic',
    inputPerMillion: input,
    cachedInputPerMillion: perMillion(entry.cache_read_input_token_cost) ?? input,
    outputPerMillion: output,
    ...(cacheWrite === null ? {} : { cacheWritePerMillion: cacheWrite }),
    ...(cacheWrite1h === null ? {} : { cacheWrite1hPerMillion: cacheWrite1h })
  };

  const threshold = Object.keys(entry)
    .map((key) => Number(LONG_CONTEXT_INPUT.exec(key)?.[1] ?? NaN))
    .filter(Number.isFinite)
    .sort((a, b) => a - b)[0];
  if (threshold !== undefined) {
    const longInput = perMillion(entry[`input_cost_per_token_above_${threshold}k_tokens`]);
    const longOutput = perMillion(entry[`output_cost_per_token_above_${threshold}k_tokens`]) ?? output;
    if (longInput) {
      pricing.longContext = {
        thresholdTokens: threshold * 1_000,
        inputMultiplier: longInput / input,
        outputMultiplier: longOutput / output
      };
    }
  }
  return pricing;
}

/** The OpenAI and Anthropic text models in a LiteLLM price list. */
export function parsePriceList(document: unknown): ModelPricing[] {
  if (!isRecord(document)) return [];
  const models: ModelPricing[] = [];
  for (const [key, entry] of Object.entries(document)) {
    if (!isRecord(entry) || key.includes('/')) continue;
    if (!PROVIDERS.has(String(entry.litellm_provider)) || !TEXT_MODES.has(String(entry.mode))) continue;
    const pricing = pricingFrom(normalizeModelName(key), entry);
    if (pricing) models.push(pricing);
  }
  return models;
}

interface CachedPrices {
  version: number;
  /** When the list was last confirmed to be current, in milliseconds. */
  checkedAt: number;
  etag: string | null;
  models: ModelPricing[];
}

function readCache(file: string): CachedPrices | null {
  try {
    const cached = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<CachedPrices>;
    if (cached.version !== CACHE_VERSION || !Array.isArray(cached.models) || typeof cached.checkedAt !== 'number') {
      return null;
    }
    return cached as CachedPrices;
  } catch {
    return null;
  }
}

export interface PriceFeedOptions {
  dataDir: string;
  /** Prices changed; stored usage without a price may have one now. */
  onUpdate: () => void;
  url?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

export interface PriceFeed {
  /** Use the saved list right away, then keep it current. */
  start(): void;
  stop(): void;
  /** Download the list if it is older than a day. Resolves true when prices changed. */
  refresh(): Promise<boolean>;
}

export function createPriceFeed(options: PriceFeedOptions): PriceFeed {
  const file = path.join(options.dataDir, CACHE_FILE);
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  let cached = readCache(file);
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<boolean> | null = null;
  let failing = false;
  if (cached) setDownloadedPricing(cached.models);

  function save(value: CachedPrices): void {
    cached = value;
    // Written beside the old file and renamed, so a crash cannot leave half a list.
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, 'utf8');
    fs.renameSync(temporary, file);
  }

  async function download(): Promise<boolean> {
    const response = await fetchImpl(options.url ?? PRICE_LIST_URL, {
      headers: cached?.etag ? { 'if-none-match': cached.etag } : {},
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    if (response.status === 304 && cached) {
      save({ ...cached, checkedAt: now() });
      return false;
    }
    if (!response.ok) throw new Error(`the server answered ${response.status}`);
    const models = parsePriceList(await response.json());
    // An empty result means the format changed; the prices we have are better.
    if (models.length === 0) throw new Error('it lists no usable prices');
    const changed = JSON.stringify(models) !== JSON.stringify(cached?.models);
    save({ version: CACHE_VERSION, checkedAt: now(), etag: response.headers.get('etag'), models });
    if (changed) {
      setDownloadedPricing(models);
      options.onUpdate();
    }
    return changed;
  }

  function refresh(): Promise<boolean> {
    const age = cached ? now() - cached.checkedAt : Number.POSITIVE_INFINITY;
    // A clock that was set back must not freeze the list.
    if (age >= 0 && age < MAX_AGE_MS) return Promise.resolve(false);
    running ??= download().then(
      (changed) => {
        failing = false;
        return changed;
      },
      (error: Error) => {
        // Said once; the hourly retry stays quiet until it works again.
        if (!failing || debugEnabled()) {
          console.warn(`Could not download model prices (${error.message}); using the ones already known.`);
        }
        failing = true;
        return false;
      }
    ).finally(() => {
      running = null;
    });
    return running;
  }

  return {
    start() {
      if (timer) return;
      void refresh();
      timer = setInterval(() => void refresh(), CHECK_INTERVAL_MS);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    refresh
  };
}
