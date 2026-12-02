import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { claudeCredentialsFile } from './paths.js';

export interface ClaudeCredentials {
  accessToken: string;
  /** Unix seconds, or null when the token has no known expiry. */
  expiresAt: number | null;
  /** False when the stored sign-in has no refresh token, or an empty one. */
  hasRefreshToken: boolean;
  subscriptionType: string | null;
  rateLimitTier: string | null;
  source: 'env' | 'file' | 'keychain';
}

/**
 * - `ok`: a usable token (or one with no recorded expiry, which the endpoint judges).
 * - `expired`: a token whose real expiry has passed; Claude Code renews it the next time it runs.
 * - `signed-out`: Claude Code's sign-in record is present but cleared (empty tokens,
 *   `expiresAt: 0`), or expired with no refresh token. A person must sign in again.
 * - `missing`: no sign-in record anywhere.
 */
export type ClaudeCredentialState = 'ok' | 'expired' | 'signed-out' | 'missing';

export interface ClaudeCredentialStatus {
  state: ClaudeCredentialState;
  /** Present for `ok` and `expired`; never logged. */
  credentials: ClaudeCredentials | null;
  /** Where the deciding record came from, when there was one. */
  source: ClaudeCredentials['source'] | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Claude Code writes ms; older or hand-made files may hold seconds. */
function expirySeconds(value: unknown): number | null {
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim()
      ? Number(value)
      : Number.NaN;
  if (!Number.isFinite(numeric)) return null;
  return Math.round(numeric > 10_000_000_000 ? numeric / 1000 : numeric);
}

/**
 * Classify one credentials payload (the `.credentials.json` contents or the
 * macOS keychain item). Pure; exported for tests.
 */
export function classifyClaudeCredentials(
  payload: unknown,
  source: ClaudeCredentials['source'],
  nowSeconds = Math.floor(Date.now() / 1000)
): ClaudeCredentialStatus {
  if (!isRecord(payload)) return { state: 'missing', credentials: null, source: null };
  const oauth = isRecord(payload.claudeAiOauth)
    ? payload.claudeAiOauth
    : 'accessToken' in payload
      ? payload
      : null;
  // A credentials file can hold only MCP server sign-ins: Claude itself was never signed in.
  if (!oauth) return { state: 'missing', credentials: null, source: null };

  const signedOut: ClaudeCredentialStatus = { state: 'signed-out', credentials: null, source };
  const accessToken = typeof oauth.accessToken === 'string' ? oauth.accessToken.trim() : '';
  if (!accessToken) return signedOut;
  const expiresAt = expirySeconds(oauth.expiresAt);
  // Signing out leaves `expiresAt: 0`; a real sign-in always records its expiry.
  if (expiresAt !== null && expiresAt <= 0) return signedOut;

  const refreshToken = oauth.refreshToken;
  const hasRefreshToken = typeof refreshToken === 'string' && refreshToken.trim() !== '';
  const expired = expiresAt !== null && expiresAt <= nowSeconds;
  // Expired with the refresh token explicitly cleared: only a new sign-in helps.
  if (expired && typeof refreshToken === 'string' && !hasRefreshToken) return signedOut;

  const credentials: ClaudeCredentials = {
    accessToken,
    expiresAt,
    hasRefreshToken,
    subscriptionType: typeof oauth.subscriptionType === 'string' ? oauth.subscriptionType : null,
    rateLimitTier: typeof oauth.rateLimitTier === 'string' ? oauth.rateLimitTier : null,
    source
  };
  return { state: expired ? 'expired' : 'ok', credentials, source };
}

function readKeychain(timeoutMs = 5000): Promise<string | null> {
  if (process.platform !== 'darwin') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      'security',
      ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
      { timeout: timeoutMs, windowsHide: true },
      (error, stdout) => {
        if (error) resolve(null);
        else resolve(stdout.trim() || null);
      }
    );
  });
}

export interface CredentialSources {
  env?: Record<string, string | undefined>;
  nowSeconds?: number;
  /** Raw `.credentials.json` text, or null when the file is absent. */
  readFile?: () => Promise<string | null>;
  /** Raw keychain item, or null. */
  readKeychain?: () => Promise<string | null>;
}

async function readCredentialsFile(): Promise<string | null> {
  const file = claudeCredentialsFile();
  if (!fs.existsSync(file)) return null;
  return fs.promises.readFile(file, 'utf8');
}

function classifyRaw(
  raw: string | null,
  source: ClaudeCredentials['source'],
  nowSeconds: number
): ClaudeCredentialStatus {
  if (!raw) return { state: 'missing', credentials: null, source: null };
  try {
    return classifyClaudeCredentials(JSON.parse(raw) as unknown, source, nowSeconds);
  } catch {
    // A half-written file is retried next poll.
    return { state: 'missing', credentials: null, source: null };
  }
}

/**
 * Where Claude Code's sign-in stands. Sources, in order: the
 * `CLAUDE_CODE_OAUTH_TOKEN` environment variable (from `claude setup-token`),
 * `<config>/.credentials.json`, then the macOS keychain. A usable or expired
 * token from the file wins over the keychain; a cleared record is reported only
 * when no source has a token. Tokens are only ever held in memory and sent to
 * Anthropic's usage endpoint; they are never logged.
 */
export async function readClaudeCredentialStatus(sources: CredentialSources = {}): Promise<ClaudeCredentialStatus> {
  const env = sources.env ?? process.env;
  const nowSeconds = sources.nowSeconds ?? Math.floor(Date.now() / 1000);
  const fromEnv = env.CLAUDE_CODE_OAUTH_TOKEN?.trim();
  if (fromEnv) {
    return {
      state: 'ok',
      source: 'env',
      credentials: {
        accessToken: fromEnv,
        expiresAt: null,
        hasRefreshToken: false,
        subscriptionType: null,
        rateLimitTier: null,
        source: 'env'
      }
    };
  }

  let fileRaw: string | null = null;
  try {
    fileRaw = await (sources.readFile ?? readCredentialsFile)();
  } catch {
    fileRaw = null;
  }
  const fromFile = classifyRaw(fileRaw, 'file', nowSeconds);
  if (fromFile.credentials) return fromFile;

  const fromKeychain = classifyRaw(await (sources.readKeychain ?? readKeychain)(), 'keychain', nowSeconds);
  if (fromKeychain.credentials || fromKeychain.state === 'signed-out') return fromKeychain;
  return fromFile;
}

/** The token when one exists (usable or expired); null when signed out or missing. */
export async function readClaudeCredentials(): Promise<ClaudeCredentials | null> {
  return (await readClaudeCredentialStatus()).credentials;
}

export function credentialsExpired(credentials: ClaudeCredentials, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  return credentials.expiresAt !== null && credentials.expiresAt > 0 && credentials.expiresAt <= nowSeconds;
}
