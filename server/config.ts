import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ClaudeRouterSettings } from './claude/routerUsage.js';
import { parseAllowedHosts } from './security.js';
import type { TrackerRole } from './types.js';

export type { TrackerRole };

/**
 * How this installation takes part in multi-device tracking:
 *
 * - `standalone`: one machine, as before. Scans its own sessions, polls quota,
 *   serves the dashboard. No sync API.
 * - `server`: the central authority. Everything `standalone` does, plus it
 *   accepts usage events from collectors and attributes quota across devices.
 * - `collector`: scans local sessions and forwards events to the server through
 *   a durable outbox. It does not poll account quota or attribute anything.
 */
export const TRACKER_ROLES: TrackerRole[] = ['standalone', 'server', 'collector'];
const DEVICE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export interface SyncSettings {
  /** Base URL of the central server, for collectors. */
  centralUrl: string | null;
  /** Shared secret both sides send and check. */
  secret: string | null;
  /** Records per upload request. */
  batchSize: number;
  /** How long a burst of local changes is coalesced before uploading. */
  debounceMs: number;
  /** Heartbeat and reconciliation cadence, even when nothing changed. */
  heartbeatMs: number;
  /** Longest wait between retries while the server is unreachable. */
  maxBackoffMs: number;
  /** A collector silent for longer than this no longer holds history provisional. */
  retireAfterDays: number;
  /**
   * What a collector uploads. `full` sends prompts, chat names, and project
   * paths so the central dashboard can show them; `usage-only` sends token and
   * quota numbers with opaque ids and nothing a person typed or named.
   */
  privacy: SyncPrivacy;
}

export type SyncPrivacy = 'full' | 'usage-only';
export const SYNC_PRIVACY_MODES: SyncPrivacy[] = ['full', 'usage-only'];

export interface NetworkSettings {
  port: number;
  /** HOST as configured; loopback unless set. */
  host: string;
  /** Extra Host names the dashboard answers to (see server/security.ts). */
  allowedHosts: string[];
}

export interface TrackerConfig {
  role: TrackerRole;
  /** Stable identifier for this machine; every event it produces carries it. */
  deviceId: string;
  /** Human-readable name shown in the dashboard. */
  deviceLabel: string;
  /** Random per-installation id, used to notice two installs sharing a device id. */
  installId: string;
  dataDir: string;
  /** Watch session folders for changes instead of waiting for the periodic scan. */
  watchSessions: boolean;
  /** Poll account-level quota, account details, and cloud tasks. */
  quotaPolling: boolean;
  /** Download prices for models `config/pricing.json` does not list. */
  priceUpdates: boolean;
  /** Read Claude quota through a CLIProxyAPI router instead of this machine's sign-in. */
  claudeRouter: ClaudeRouterSettings | null;
  network: NetworkSettings;
  sync: SyncSettings;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

function numberEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = Number(env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function flagEnv(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const value = env[name];
  if (value === undefined || value.trim() === '') return fallback;
  return !/^(false|0|no|off)$/i.test(value.trim());
}

/** A hostname turned into something usable as a device id. */
export function slugDeviceId(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 64);
  return slug || 'device';
}

interface DeviceIdentityFile {
  deviceId: string;
  installId: string;
  createdAt: number;
}

function readIdentity(file: string): DeviceIdentityFile | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<DeviceIdentityFile>;
    if (typeof parsed.deviceId !== 'string' || typeof parsed.installId !== 'string') return null;
    return {
      deviceId: parsed.deviceId,
      installId: parsed.installId,
      createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : Math.floor(Date.now() / 1000)
    };
  } catch {
    return null;
  }
}

function normalizeUrl(name: string, value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ConfigError(`${name} is not a valid URL: "${trimmed}".`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(`${name} must start with http:// or https:// (got "${trimmed}").`);
  }
  return url.toString().replace(/\/+$/, '');
}

function parseClaudeRouter(env: NodeJS.ProcessEnv): ClaudeRouterSettings | null {
  // The address of the router's web panel is easy to paste by accident.
  const url = normalizeUrl('CLAUDE_USAGE_ROUTER_URL', env.CLAUDE_USAGE_ROUTER_URL)?.replace(/\/management\.html$/i, '');
  const key = env.CLAUDE_USAGE_ROUTER_KEY?.trim();
  if (!url && !key) return null;
  if (!url || !key) {
    throw new ConfigError('CLAUDE_USAGE_ROUTER_URL and CLAUDE_USAGE_ROUTER_KEY only work together; set both or neither.');
  }
  return { url, key, account: env.CLAUDE_USAGE_ROUTER_ACCOUNT?.trim() || null };
}

function parsePort(value: string | undefined): number {
  const trimmed = value?.trim();
  if (!trimmed) return 8893;
  const port = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new ConfigError(`PORT must be a whole number from 1 to 65535 (got "${trimmed}").`);
  }
  return port;
}

function parsePrivacy(value: string | undefined): SyncPrivacy {
  const trimmed = (value ?? '').trim().toLowerCase() || 'full';
  if (!SYNC_PRIVACY_MODES.includes(trimmed as SyncPrivacy)) {
    throw new ConfigError(`SYNC_PRIVACY must be full or usage-only (got "${value}").`);
  }
  return trimmed as SyncPrivacy;
}

/**
 * Read the role, device identity, and sync settings from the environment. The
 * device id defaults to the hostname and is remembered in `<data>/device.json`,
 * so renaming the machine later does not split its history.
 */
export function loadTrackerConfig(env: NodeJS.ProcessEnv = process.env): TrackerConfig {
  const rawRole = (env.TRACKER_ROLE ?? '').trim().toLowerCase() || 'standalone';
  if (!TRACKER_ROLES.includes(rawRole as TrackerRole)) {
    throw new ConfigError(`TRACKER_ROLE must be standalone, server, or collector (got "${env.TRACKER_ROLE}").`);
  }
  const role = rawRole as TrackerRole;

  const dataDir = path.resolve(env.DATA_DIR?.trim() || path.join(process.cwd(), 'data'));
  fs.mkdirSync(dataDir, { recursive: true });

  const configuredId = env.DEVICE_ID?.trim();
  if (configuredId && !DEVICE_ID_PATTERN.test(configuredId)) {
    throw new ConfigError(
      `DEVICE_ID may only contain letters, digits, ".", "_" and "-", up to 64 characters (got "${configuredId}").`
    );
  }
  const identityFile = path.join(dataDir, 'device.json');
  const stored = readIdentity(identityFile);
  const deviceId = configuredId || stored?.deviceId || slugDeviceId(os.hostname());
  const installId = stored?.installId ?? crypto.randomUUID();
  if (!stored || stored.deviceId !== deviceId) {
    const identity: DeviceIdentityFile = {
      deviceId,
      installId,
      createdAt: stored?.createdAt ?? Math.floor(Date.now() / 1000)
    };
    fs.writeFileSync(identityFile, `${JSON.stringify(identity, null, 2)}\n`, 'utf8');
  }

  const secret = env.SYNC_SECRET?.trim() || null;
  const centralUrl = normalizeUrl('CENTRAL_URL', env.CENTRAL_URL);
  if (role === 'server' && !secret) {
    throw new ConfigError('TRACKER_ROLE=server needs SYNC_SECRET so collectors can authenticate.');
  }
  if (role === 'collector') {
    if (!centralUrl) throw new ConfigError('TRACKER_ROLE=collector needs CENTRAL_URL, the address of the central server.');
    if (!secret) throw new ConfigError('TRACKER_ROLE=collector needs SYNC_SECRET, the same value the server uses.');
  }

  return {
    role,
    deviceId,
    deviceLabel: env.DEVICE_LABEL?.trim() || deviceId,
    installId,
    dataDir,
    watchSessions: flagEnv(env, 'WATCH_SESSIONS', true),
    quotaPolling: flagEnv(env, 'QUOTA_POLLING', role !== 'collector'),
    // The server prices everything collectors send, so they need no list of their own.
    priceUpdates: flagEnv(env, 'PRICE_UPDATES', role !== 'collector'),
    claudeRouter: parseClaudeRouter(env),
    network: {
      port: parsePort(env.PORT),
      host: env.HOST?.trim() || '127.0.0.1',
      allowedHosts: parseAllowedHosts(env.ALLOWED_HOSTS)
    },
    sync: {
      centralUrl,
      secret,
      batchSize: Math.min(5_000, Math.round(numberEnv(env, 'SYNC_BATCH_SIZE', 500))),
      debounceMs: numberEnv(env, 'SYNC_DEBOUNCE_MS', 2_500),
      heartbeatMs: numberEnv(env, 'SYNC_HEARTBEAT_MS', 90_000),
      maxBackoffMs: numberEnv(env, 'SYNC_MAX_BACKOFF_MS', 300_000),
      retireAfterDays: numberEnv(env, 'SYNC_DEVICE_RETIRE_DAYS', 30),
      privacy: parsePrivacy(env.SYNC_PRIVACY)
    }
  };
}
