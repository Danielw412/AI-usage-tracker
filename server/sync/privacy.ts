import crypto from 'node:crypto';
import type { SyncRecordKind } from './protocol.js';

/**
 * `SYNC_PRIVACY=usage-only`: what a collector uploads keeps every number the
 * dashboard needs (tokens, cost, timing, models, quota samples) and drops
 * everything a person typed or named:
 *
 * - prompt text, chat titles and names, previews, project paths and names,
 *   git branches, `exec` labels, and log file paths are removed;
 * - thread and session-part ids are replaced by keyed hashes, so the server can
 *   still group a chat's events without learning the ids Codex or Claude Code
 *   use locally. Event and prompt ids are already hashes and stay as they are.
 *
 * The hash key is SYNC_SECRET plus the device id and provider, so ids are
 * stable across restarts and re-exports (re-sending changes nothing on the
 * server) and differ between devices.
 */

export interface OutboxEntry {
  kind: SyncRecordKind;
  key: string;
  data: unknown;
  /** Outbox bookkeeping: which part a pending record belongs to. */
  partId: string | null;
}

export type OutboxRedactor = (entry: OutboxEntry) => OutboxEntry;

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function opaqueId(secret: string, scope: string, kind: 'thread' | 'part', value: string): string {
  const digest = crypto.createHmac('sha256', secret).update(`${scope}\0${kind}\0${value}`).digest('hex');
  return `anon-${digest.slice(0, 32)}`;
}

export function createUsageOnlyRedactor(secret: string, scope: string): OutboxRedactor & {
  partId(value: string): string;
  threadId(value: string): string;
} {
  const partId = (value: string) => opaqueId(secret, scope, 'part', value);
  const threadId = (value: string) => opaqueId(secret, scope, 'thread', value);
  const ids = (data: Json): Json => ({
    ...data,
    ...(typeof data.partId === 'string' ? { partId: partId(data.partId) } : {}),
    ...(typeof data.threadId === 'string' ? { threadId: threadId(data.threadId) } : {})
  });

  const redact = (entry: OutboxEntry): OutboxEntry => {
    const outboxPart = entry.partId === null ? null : partId(entry.partId);
    const data = isRecord(entry.data) ? entry.data : {};
    switch (entry.kind) {
      case 'event':
        return { ...entry, data: ids(data), partId: outboxPart };
      case 'part': {
        const hashed = partId(entry.key);
        return {
          kind: 'part',
          key: hashed,
          data: { ...ids(data), sourceFile: hashed, title: null, projectPath: null, sourceLabel: null },
          partId: hashed
        };
      }
      case 'prompt':
        return { ...entry, data: { ...ids(data), sourceFile: '', prompt: '', turnId: null }, partId: outboxPart };
      case 'thread':
        return {
          kind: 'thread',
          key: threadId(entry.key),
          data: {
            ...ids(data),
            displayName: null,
            preview: null,
            sourceLabel: null,
            gitBranch: null,
            projectName: null
          },
          partId: null
        };
      case 'remove-part': {
        const hashed = partId(entry.key);
        return { ...entry, key: hashed, partId: hashed };
      }
      case 'remove-thread':
        return { ...entry, key: threadId(entry.key) };
      case 'sample':
      case 'remove-event':
      case 'remove-prompt':
        return { ...entry, partId: outboxPart };
    }
  };
  return Object.assign(redact, { partId, threadId });
}
