import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { claudeLegacyPartId } from './claude/sessionLogs.js';
import { ConfigError, loadTrackerConfig, type SyncPrivacy, SYNC_PRIVACY_MODES } from './config.js';
import { createUsageStore } from './db.js';
import { codexPartId } from './sessionLogs.js';
import { createUsageOnlyRedactor } from './sync/privacy.js';
import {
  SYNC_PROTOCOL_VERSION,
  type CollectorStatusReport,
  type SyncRecord,
  type UploadResponse
} from './sync/protocol.js';
import type { ProviderId } from './types.js';

/**
 * Move a device's history to the central server without a network path
 * between them (no Tailscale, an air-gapped machine, a one-off backfill).
 *
 *   npm run offline -- export [file.json] [--privacy full|usage-only]
 *     On the device: write everything it indexed to a JSON file.
 *   npm run offline -- import file.json [--url http://127.0.0.1:8893]
 *     On the server, while it runs: send the file through its sync API, exactly
 *     as a collector would. Records are idempotent, so importing twice is safe.
 */

const FORMAT = 'ai-usage-tracker-offline';
const FORMAT_VERSION = 1;
const PROVIDERS: ProviderId[] = ['codex', 'claude'];
const BATCH = 2_000;

interface OfflineFile {
  format: typeof FORMAT;
  version: number;
  protocol: number;
  exportedAt: number;
  deviceId: string;
  deviceLabel: string;
  installId: string;
  privacy: SyncPrivacy;
  providers: Partial<Record<ProviderId, { records: SyncRecord[]; syncedThrough: number | null }>>;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) fail(`${name} needs a value.`);
  args.splice(index, 2);
  return value;
}

function exportHistory(args: string[]): void {
  const config = loadTrackerConfig();
  const requested = option(args, '--privacy') ?? config.sync.privacy;
  if (!SYNC_PRIVACY_MODES.includes(requested as SyncPrivacy)) fail('--privacy must be full or usage-only.');
  const privacy = requested as SyncPrivacy;
  if (privacy === 'usage-only' && !config.sync.secret) {
    fail('A usage-only export needs SYNC_SECRET (the same value the server uses) to derive its anonymous ids.');
  }
  const out = path.resolve(args[0] ?? `ai-usage-${config.deviceId}-${new Date().toISOString().slice(0, 10)}.json`);

  const file: OfflineFile = {
    format: FORMAT,
    version: FORMAT_VERSION,
    protocol: SYNC_PROTOCOL_VERSION,
    exportedAt: Math.floor(Date.now() / 1000),
    deviceId: config.deviceId,
    deviceLabel: config.deviceLabel,
    installId: config.installId,
    privacy,
    providers: {}
  };
  for (const provider of PROVIDERS) {
    const store = createUsageStore({
      file: `${provider}-usage.sqlite`,
      provider,
      dataDir: config.dataDir,
      deviceId: config.deviceId,
      legacyPartId: provider === 'codex' ? (row) => codexPartId(row.sourceFile) : (row) => claudeLegacyPartId(row.sourceFile)
    });
    try {
      const redactor = privacy === 'usage-only'
        ? createUsageOnlyRedactor(config.sync.secret!, `${config.deviceId}:${provider}`)
        : null;
      const records = store.exportLocalRecords(redactor);
      let latest: number | null = null;
      for (const record of records) {
        if (record.kind !== 'event') continue;
        const observedAt = (record.data as { observedAt?: unknown }).observedAt;
        if (typeof observedAt === 'number' && (latest === null || observedAt > latest)) latest = observedAt;
      }
      file.providers[provider] = { records, syncedThrough: latest };
      console.log(`${provider}: ${records.length} records`);
    } finally {
      store.close();
    }
  }
  fs.writeFileSync(out, JSON.stringify(file));
  console.log(`Wrote ${out} (${privacy} privacy). Import it on the central server with: npm run offline -- import <file>`);
}

async function post<T>(url: string, secret: string, body: unknown): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000)
  });
  const payload = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) fail(`The server refused the import (${response.status}): ${payload.error ?? 'no details'}`);
  return payload as T;
}

async function importHistory(args: string[]): Promise<void> {
  const config = loadTrackerConfig();
  if (!config.sync.secret) fail('Importing needs SYNC_SECRET, the value the central server uses.');
  const base = (option(args, '--url') ?? `http://127.0.0.1:${config.network.port}`).replace(/\/+$/, '');
  const source = args[0];
  if (!source) fail('Name the file to import: npm run offline -- import <file.json>');

  let file: OfflineFile;
  try {
    file = JSON.parse(fs.readFileSync(source, 'utf8')) as OfflineFile;
  } catch (error) {
    fail(`Cannot read ${source}: ${(error as Error).message}`);
  }
  if (file.format !== FORMAT || file.version !== FORMAT_VERSION) fail(`${source} is not an AI Usage Tracker offline export.`);
  if (file.deviceId === config.deviceId) {
    fail(`${source} was exported by this machine ("${file.deviceId}"); import it on the central server instead.`);
  }

  const identity = {
    protocol: SYNC_PROTOCOL_VERSION,
    deviceId: file.deviceId,
    deviceLabel: file.deviceLabel,
    installId: file.installId
  };
  const status: CollectorStatusReport = {
    role: 'collector',
    version: 'offline-import',
    privacy: file.privacy,
    now: Math.floor(Date.now() / 1000),
    watching: false,
    lastError: null,
    providers: {}
  };
  for (const provider of PROVIDERS) {
    const part = file.providers[provider];
    if (!part) continue;
    let acked = 0;
    let rejected = 0;
    for (let start = 0; start < part.records.length; start += BATCH) {
      const records = part.records.slice(start, start + BATCH);
      const response = await post<UploadResponse>(`${base}/api/sync/upload`, config.sync.secret, { ...identity, provider, records });
      acked += response.acked.length;
      rejected += response.rejected.length;
      if (response.rejected.length > 0) console.warn(`${provider}: ${response.rejected[0].error}`);
    }
    status.providers[provider] = {
      enabled: true,
      pending: 0,
      oldestPendingAt: null,
      scannedThrough: part.syncedThrough,
      syncedThrough: part.syncedThrough
    };
    console.log(`${provider}: stored ${acked} records${rejected > 0 ? `, rejected ${rejected}` : ''}.`);
  }
  await post(`${base}/api/sync/heartbeat`, config.sync.secret, { ...identity, status });
  console.log(`Imported ${file.deviceLabel} (${file.deviceId}), exported ${new Date(file.exportedAt * 1000).toLocaleString()}.`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === 'export') exportHistory(args);
    else if (command === 'import') await importHistory(args);
    else fail('Usage: npm run offline -- export [file.json] [--privacy full|usage-only]\n       npm run offline -- import <file.json> [--url http://127.0.0.1:8893]');
  } catch (error) {
    if (error instanceof ConfigError) fail(`Configuration error: ${error.message}`);
    throw error;
  }
}

void main();
