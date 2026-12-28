import fs from 'node:fs';
import path from 'node:path';
import { readClaudeCredentialStatus } from './credentials.js';
import { readClaudeConfigJson, readLiveClaudeSessions, readStatuslineSamples } from './localState.js';
import {
  CLAUDE_FIVE_HOUR_KEY,
  CLAUDE_SEVEN_DAY_KEY,
  normalizeCachedUtilization,
  normalizeClaudeAccount,
  normalizeClaudeUsage,
  planLabelFromTier,
  type ClaudeAccountInfo,
  type ClaudeUsageSnapshot
} from './normalize.js';
import type { RouterUsageSource } from './routerUsage.js';
import { claudeLegacyPartId, claudeSessionSource } from './sessionLogs.js';
import { claudeSignInMessage, createTokenRefresher } from './tokenRefresh.js';
import { ClaudeUsageError, fetchClaudeUsage } from './usageApi.js';
import { accountKeyFor, claudeAccountId } from '../accounts.js';
import { createUsageStore, type UsageStore } from '../db.js';
import { buildProviderOverview } from '../overview.js';
import {
  SCAN_MARGIN_SECONDS,
  debugEnabled,
  standaloneRuntime,
  type Provider,
  type ProviderRuntime
} from '../providers.js';
import { createSessionScanner, type ScanResult } from '../sessionScan.js';
import type { AccountSummary, DashboardOverview, RateLimitWindow } from '../types.js';
import { listWindows, windowDetail } from '../windows.js';

export interface ClaudeProviderConfig {
  enabled: boolean;
  usagePollMs: number;
  sessionScanMs: number;
  /** JSONL file the optional status-line hook appends samples to. */
  statuslineSampleFile?: string;
  /** Role, device, and polling switches; single-machine defaults when omitted. */
  runtime?: ProviderRuntime;
  store?: UsageStore;
  /**
   * Opt-in command that makes Claude Code renew an expired sign-in; defaults
   * to `CLAUDE_REFRESH_COMMAND`. Unset or blank keeps the feature off.
   */
  refreshCommand?: string | null;
  /** Read quota through a router's Claude account instead of the sign-in on this machine. */
  router?: RouterUsageSource | null;
}

const HISTORY_KEYS = { fiveHour: [CLAUDE_FIVE_HOUR_KEY], sevenDay: [CLAUDE_SEVEN_DAY_KEY] };
const STATUSLINE_OFFSET_META = 'claude_statusline_offset';
const CACHED_UTILIZATION_META = 'claude_cached_utilization_at';
/** Set once copies stored before parser version 6 were cleaned up. */
const COPIES_CLEANED_META = 'claude_copies_cleaned';
const MIN_BACKOFF_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 30 * 60_000;
/** A router polls the same account for its own scheduling, and other tools may too. */
const ROUTER_MIN_POLL_MS = 5 * 60_000;
/** A stale current window is still shown, but its age is called out. */
const STALE_AFTER_SECONDS = 15 * 60;

function minutes(ms: number): string {
  return `${Math.max(1, Math.round(ms / 60_000))} min`;
}

/**
 * Claude Code: quota windows from the OAuth usage endpoint behind `/usage`
 * (plus Claude Code's own cached copy and the optional status-line hook),
 * tokens and prompts from local transcripts, account details from the CLI's
 * state file. There is no account-side daily token API, so every history figure
 * is computed from what this machine logged.
 */
export function createClaudeProvider(config: ClaudeProviderConfig): Provider {
  const runtime = config.runtime ?? standaloneRuntime();
  const store = config.store ?? createUsageStore({
    file: 'claude-usage.sqlite',
    provider: 'claude',
    dataDir: runtime.dataDir,
    deviceId: runtime.deviceId,
    outbox: runtime.outbox,
    legacyPartId: (row) => claudeLegacyPartId(row.sourceFile)
  });
  const statuslineFile =
    config.statuslineSampleFile ?? path.join(runtime.dataDir, 'claude-rate-limit-samples.jsonl');
  const router = config.router ?? null;
  const usagePollMs = router ? Math.max(config.usagePollMs, ROUTER_MIN_POLL_MS) : config.usagePollMs;
  const scanner = createSessionScanner({
    store,
    source: claudeSessionSource(),
    watch: runtime.watchSessions,
    onScanned: (result, kind) => {
      if (kind === 'full') {
        removeOldCopies(result);
        void refreshLiveNames();
      }
      if (debugEnabled() && (kind === 'full' || result.updated > 0)) {
        console.log(
          `Claude ${kind} scan: ${result.scanned} files, ${result.incremental} resumed, ${result.full} parsed in full, ${result.errors} errors`
        );
      }
    }
  });
  let snapshot: ClaudeUsageSnapshot | null = null;
  let otherKeys: string[] = [];
  let account: ClaudeAccountInfo = { planType: null, organizationType: null, rateLimitTier: null, email: null };
  let authType: string | null = null;
  let connectionError: string | null = null;
  let connected = false;
  let backoffUntil = 0;
  let backoffMs = MIN_BACKOFF_MS;
  let usageRefreshInProgress: Promise<void> | null = null;
  const tokenRefresher = createTokenRefresher({
    command: config.refreshCommand ?? process.env.CLAUDE_REFRESH_COMMAND
  });
  const timers: NodeJS.Timeout[] = [];
  let started = false;

  /** Once every transcript was read by the current parser, drop what older builds counted twice. */
  function removeOldCopies(scan: ScanResult): void {
    if (scan.scanned === 0 || scan.errors > 0 || store.getMeta(COPIES_CLEANED_META) !== null) return;
    const removed = store.removeOrphanedCopies((file) => fs.existsSync(file));
    store.setMeta(COPIES_CLEANED_META, String(Math.floor(Date.now() / 1000)));
    if (removed.events > 0) {
      console.log(`Removed ${removed.events} Claude Code responses that were counted twice in continued sessions.`);
    }
  }

  function storeSnapshot(value: ClaudeUsageSnapshot): void {
    const windows: RateLimitWindow[] = [];
    if (value.fiveHour) windows.push(value.fiveHour);
    if (value.sevenDay) windows.push(value.sevenDay);
    windows.push(...value.other);
    store.insertRateLimitSnapshots(windows);
  }

  /** Free samples Claude Code itself wrote: the `/usage` cache and status-line hook lines. */
  async function ingestLocalSamples(configJson: Record<string, unknown> | null): Promise<void> {
    const cached = normalizeCachedUtilization(configJson);
    if (cached) {
      const previous = Number(store.getMeta(CACHED_UTILIZATION_META) ?? 0);
      if (cached.observedAt > previous) {
        storeSnapshot(cached.snapshot);
        store.setMeta(CACHED_UTILIZATION_META, String(cached.observedAt));
        if (!snapshot || (snapshot.fiveHour?.observedAt ?? 0) < cached.observedAt) {
          snapshot = cached.snapshot;
          otherKeys = cached.snapshot.other.map((window) => window.key);
        }
      }
    }
    try {
      const offset = Number(store.getMeta(STATUSLINE_OFFSET_META) ?? 0);
      const samples = await readStatuslineSamples(statuslineFile, Number.isFinite(offset) ? offset : 0);
      if (samples.windows.length > 0) store.insertRateLimitSnapshots(samples.windows);
      store.setMeta(STATUSLINE_OFFSET_META, String(samples.nextOffset));
    } catch (error) {
      if (debugEnabled()) console.warn('Claude status-line samples unreadable:', (error as Error).message);
    }
  }

  /** One request to the usage endpoint, stored on success and reported on failure. */
  async function pollUsage(force: boolean, read: () => Promise<unknown>): Promise<void> {
    if (!force && Date.now() < backoffUntil) return;
    try {
      const payload = await read();
      const observedAt = Math.floor(Date.now() / 1000);
      const normalized = normalizeClaudeUsage(payload, observedAt);
      if (!normalized.fiveHour && !normalized.sevenDay) {
        throw new ClaudeUsageError('Claude usage endpoint returned no windows', 0, null);
      }
      storeSnapshot(normalized);
      snapshot = normalized;
      otherKeys = normalized.other.map((window) => window.key);
      connected = true;
      connectionError = null;
      backoffMs = MIN_BACKOFF_MS;
      backoffUntil = 0;
    } catch (error) {
      connected = false;
      if (error instanceof ClaudeUsageError && error.status === 429) {
        const wait = Math.min(MAX_BACKOFF_MS, Math.max(error.retryAfterMs ?? 0, backoffMs));
        backoffUntil = Date.now() + wait;
        backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
        connectionError = `${error.message}; retrying in ${minutes(wait)}.`;
      } else {
        connectionError = (error as Error).message;
      }
      if (debugEnabled()) console.warn('Claude usage refresh failed:', connectionError);
    }
  }

  async function refreshFromRouter(source: RouterUsageSource, force: boolean): Promise<void> {
    await pollUsage(force, async () => {
      const reading = await source.read();
      // The history follows the router's account, whoever is signed in here.
      store.setAccount(accountKeyFor('claude', reading.accountId));
      account = {
        planType: planLabelFromTier(reading.rateLimitTier, null, reading.organizationType),
        organizationType: reading.organizationType,
        rateLimitTier: reading.rateLimitTier,
        email: null
      };
      authType = 'router';
      return reading.usage;
    });
    // Samples Claude Code left on this machine only count if they are about the same account.
    const configJson = await readClaudeConfigJson();
    const localAccount = accountKeyFor('claude', claudeAccountId(configJson));
    if (localAccount !== null && localAccount === store.currentAccount()) await ingestLocalSamples(configJson);
  }

  async function refreshUsage(force = false): Promise<void> {
    if (usageRefreshInProgress) return usageRefreshInProgress;
    usageRefreshInProgress = (async () => {
      if (router && runtime.pollAccount) {
        await refreshFromRouter(router, force);
        return;
      }
      const configJson = await readClaudeConfigJson();
      // Tag quota samples with the signed-in account, so a switch starts a separate history.
      store.setAccount(accountKeyFor('claude', claudeAccountId(configJson)));
      // Samples Claude Code already wrote locally cost nothing to read, so
      // collectors forward them too; only the endpoint poll is account-wide.
      await ingestLocalSamples(configJson);
      if (!runtime.pollAccount) return;

      let status = await readClaudeCredentialStatus();
      // Only an expired token can be renewed unattended; signed-out needs a person.
      if (status.state === 'expired' && tokenRefresher.enabled) {
        const outcome = await tokenRefresher.maybeRefresh(status.state);
        if (outcome.status === 'ran') status = await readClaudeCredentialStatus();
      }
      account = normalizeClaudeAccount(configJson, status.credentials?.subscriptionType ?? null);
      if (status.credentials) authType = status.credentials.source === 'env' ? 'token' : 'claude.ai';
      const credentials = status.state === 'ok' ? status.credentials : null;
      if (!credentials) {
        connected = false;
        connectionError = claudeSignInMessage(status, tokenRefresher);
        return;
      }
      await pollUsage(force, () => fetchClaudeUsage(credentials.accessToken));
    })().finally(() => {
      usageRefreshInProgress = null;
    });
    return usageRefreshInProgress;
  }

  /** Running sessions may carry a name that never made it into the transcript. */
  async function refreshLiveNames(): Promise<void> {
    try {
      const live = await readLiveClaudeSessions();
      const named = new Set(
        store.getThreadSummaries(1000)
          .filter((thread) => thread.titleSource === 'generated')
          .map((thread) => thread.threadId)
      );
      const inputs = live
        .filter((session) => session.name && !named.has(session.sessionId))
        .map((session) => ({
          threadId: session.sessionId,
          displayName: session.name,
          preview: null,
          updatedAt: Math.floor(Date.now() / 1000)
        }));
      if (inputs.length > 0) store.upsertThreadMetadata(inputs);
    } catch (error) {
      if (debugEnabled()) console.warn('Claude live session names unavailable:', (error as Error).message);
    }
  }

  async function refreshSessions(): Promise<void> {
    try {
      await scanner.fullScan();
    } catch (error) {
      console.warn('Claude session scan failed:', (error as Error).message);
    }
  }

  function currentWindow(key: string): RateLimitWindow | null {
    return store.getLatestRateLimitSnapshot(key);
  }

  function overview(): DashboardOverview {
    const now = Math.floor(Date.now() / 1000);
    const fiveHour = currentWindow(CLAUDE_FIVE_HOUR_KEY);
    const sevenDay = currentWindow(CLAUDE_SEVEN_DAY_KEY);
    const other = otherKeys
      .map((key) => currentWindow(key))
      .filter((window): window is RateLimitWindow => window !== null);
    const notices: string[] = [];
    if (connectionError) notices.push(`Claude usage: ${connectionError}`);
    const newest = Math.max(fiveHour?.observedAt ?? 0, sevenDay?.observedAt ?? 0);
    if (newest > 0 && now - newest > STALE_AFTER_SECONDS && !connected) {
      notices.push(
        `Showing the last usage sample from ${new Date(newest * 1000).toLocaleString()}; live polling is unavailable.`
      );
    }

    const stats = store.getLocalAccountStats();
    const accountSummary: AccountSummary = {
      planType: account.planType,
      resetCreditsAvailable: null,
      ...stats,
      statsSource: stats.lifetimeTokens === null ? 'none' : 'local',
      extraUsage: snapshot?.extraUsage ?? null
    };

    return buildProviderOverview({
      provider: 'claude',
      store,
      limits: { fiveHour, sevenDay, other },
      historyKeys: HISTORY_KEYS,
      connection: {
        connected,
        authType,
        planType: account.planType,
        error: connectionError
      },
      account: accountSummary,
      cloudTasks: { status: 'unsupported', checkedAt: null, tasks: [] },
      sync: runtime.sync('claude'),
      notices,
      emptyThreadsNotice:
        'No Claude Code transcripts were found. Check CLAUDE_CONFIG_DIR or start a Claude Code session, then refresh.'
    });
  }

  function windowContext() {
    return { settledThrough: runtime.sync('claude').settledThrough };
  }

  function currentFor(durationMins: number): RateLimitWindow | null {
    return durationMins === 300 ? currentWindow(CLAUDE_FIVE_HOUR_KEY) : currentWindow(CLAUDE_SEVEN_DAY_KEY);
  }

  function keysFor(durationMins: number): string[] {
    return durationMins === 300 ? HISTORY_KEYS.fiveHour : HISTORY_KEYS.sevenDay;
  }

  return {
    id: 'claude',
    label: 'Claude Code',
    enabled: config.enabled,
    store,
    start() {
      if (started || !config.enabled) return;
      started = true;
      void refreshUsage(true);
      void refreshSessions();
      timers.push(
        setInterval(() => void refreshUsage(false), usagePollMs),
        setInterval(() => void refreshSessions(), config.sessionScanMs)
      );
      for (const timer of timers) timer.unref();
    },
    stop() {
      for (const timer of timers) clearInterval(timer);
      timers.length = 0;
      scanner.stop();
    },
    async refresh() {
      if (!config.enabled) return;
      await Promise.all([refreshUsage(true), refreshSessions()]);
    },
    overview,
    health() {
      return { connected, error: connectionError };
    },
    windows(durationMins) {
      return listWindows(store, durationMins, keysFor(durationMins), currentFor(durationMins), windowContext());
    },
    windowDetail(durationMins, resetsAt) {
      return windowDetail(store, durationMins, keysFor(durationMins), resetsAt, currentFor(durationMins), windowContext());
    },
    scannedThrough() {
      const startedAt = scanner.lastFullScanStartedAt();
      return startedAt === null ? null : startedAt - SCAN_MARGIN_SECONDS;
    },
    watching: () => scanner.watching()
  };
}
