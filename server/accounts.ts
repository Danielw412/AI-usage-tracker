import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ProviderId } from './types.js';

/**
 * Quota windows belong to an account, not a machine. These helpers find which
 * account is signed in, without reading any token, and reduce it to a short
 * hash that is safe to store and to send to the central server.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Short stable hash of a provider account id; null when the account is unknown. */
export function accountKeyFor(provider: ProviderId, accountId: string | null | undefined): string | null {
  const id = accountId?.trim();
  if (!id) return null;
  return crypto.createHash('sha256').update(`${provider}:${id}`).digest('hex').slice(0, 16);
}

/** ChatGPT account id from `<CODEX_HOME>/auth.json` (`tokens.account_id`); null for API-key sign-in. */
export function readCodexAccountId(codexHome: string): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(codexHome, 'auth.json'), 'utf8')) as unknown;
    const tokens = isRecord(parsed) && isRecord(parsed.tokens) ? parsed.tokens : null;
    return tokens && typeof tokens.account_id === 'string' && tokens.account_id ? tokens.account_id : null;
  } catch {
    return null;
  }
}

/** Claude account id from Claude Code's state file (`oauthAccount.accountUuid`). */
export function claudeAccountId(configJson: unknown): string | null {
  const account = isRecord(configJson) && isRecord(configJson.oauthAccount) ? configJson.oauthAccount : null;
  return account && typeof account.accountUuid === 'string' && account.accountUuid ? account.accountUuid : null;
}
