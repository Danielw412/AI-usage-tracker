import { ClaudeUsageError, CLAUDE_USAGE_URL, OAUTH_BETA_HEADER, parseRetryAfter } from './usageApi.js';

/**
 * Claude quota read through a CLIProxyAPI router (or a fork of it).
 *
 * When agents reach Claude through a router, the router holds the sign-in and
 * this machine's own Claude Code may be signed out for months without anybody
 * noticing. The router's management API can make a request with an account's
 * credential, so the same usage endpoint is asked for the account the agents
 * really use. The credential itself never leaves the router.
 */

const CLAUDE_PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';
/** The plan and account behind a sign-in rarely change. */
const PROFILE_MAX_AGE_MS = 24 * 60 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;

export interface ClaudeRouterSettings {
  /** Base address, as normalized by `loadTrackerConfig`. */
  url: string;
  /** The router's management key. */
  key: string;
  /** Email, name, or id of the account to follow; needed when the router has several. */
  account: string | null;
}

export interface RouterUsageReading {
  /** The usage endpoint's answer, for `normalizeClaudeUsage`. */
  usage: unknown;
  accountId: string;
  organizationType: string | null;
  rateLimitTier: string | null;
}

export interface RouterUsageSource {
  read(): Promise<RouterUsageReading>;
}

type JsonRecord = Record<string, unknown>;
type Profile = Omit<RouterUsageReading, 'usage'>;

interface RouterAccount {
  id: string;
  authIndex: string;
  /** Everything a person may call the account by, in lower case. */
  names: string[];
  disabled: boolean;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** Claude subscription accounts in the router's `auth-files` list. */
function claudeAccounts(payload: unknown): RouterAccount[] {
  const files = isRecord(payload) && Array.isArray(payload.files) ? payload.files : null;
  if (!files) throw new ClaudeUsageError('The router returned an account list the tracker does not understand', 0, null);
  return files.filter(isRecord).flatMap((file) => {
    const id = text(file.id);
    const authIndex = text(file.auth_index);
    // API keys are billed per token and have no usage windows.
    if (!id || !authIndex || text(file.provider) !== 'claude' || file.account_type === 'api_key') return [];
    const names = [id, authIndex, file.name, file.email, file.label]
      .flatMap((name) => text(name)?.toLowerCase() ?? []);
    return [{ id, authIndex, names, disabled: file.disabled === true }];
  });
}

/**
 * The one account to follow. Usage events do not say which account they were
 * billed to, so adding several up, or following whichever is active, would
 * split one account's quota between chats that used another.
 */
function pickAccount(accounts: RouterAccount[], wanted: string | null): RouterAccount {
  if (wanted) {
    const matches = accounts.filter((account) => account.names.includes(wanted.toLowerCase()));
    if (matches.length === 0) {
      throw new ClaudeUsageError('The router has no Claude account that matches CLAUDE_USAGE_ROUTER_ACCOUNT', 0, null);
    }
    if (matches.length > 1) {
      throw new ClaudeUsageError(
        'CLAUDE_USAGE_ROUTER_ACCOUNT matches several accounts in the router; use the account\'s file name instead', 0, null
      );
    }
    if (matches[0].disabled) {
      throw new ClaudeUsageError('The Claude account in CLAUDE_USAGE_ROUTER_ACCOUNT is turned off in the router', 0, null);
    }
    return matches[0];
  }
  const active = accounts.filter((account) => !account.disabled);
  if (active.length === 0) throw new ClaudeUsageError('The router has no active Claude subscription account', 0, null);
  if (active.length > 1) {
    throw new ClaudeUsageError(
      `The router has ${active.length} Claude accounts; set CLAUDE_USAGE_ROUTER_ACCOUNT to the one to track`, 0, null
    );
  }
  return active[0];
}

export function createRouterUsageSource(
  settings: ClaudeRouterSettings,
  options: { fetch?: typeof fetch; now?: () => number } = {}
): RouterUsageSource {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  let keyRejected = false;
  let profile: { account: string; readAt: number; value: Profile } | null = null;

  async function management(path: string, body?: unknown): Promise<unknown> {
    // The router locks an address out after five wrong keys, which would also
    // hit other tools on this machine. A wrong key does not become right.
    if (keyRejected) {
      throw new ClaudeUsageError(
        'The router rejected CLAUDE_USAGE_ROUTER_KEY. Correct it in .env and restart the tracker', 401, null
      );
    }
    let response: Response;
    try {
      response = await fetchImpl(`${settings.url}/v0/management/${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Authorization: `Bearer ${settings.key}`,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' })
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        // Never carry the key to another address.
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
    } catch (error) {
      const code = (error as { cause?: { code?: string } }).cause?.code;
      const reason = (error as Error).name === 'TimeoutError' ? 'it did not answer in time' : code ?? (error as Error).message;
      throw new ClaudeUsageError(`Cannot reach the router at ${settings.url} (${reason})`, 0, null);
    }
    if (response.status === 401) {
      keyRejected = true;
      return management(path);
    }
    const payload = await response.json().catch(() => null) as unknown;
    if (!response.ok) {
      const detail = isRecord(payload) ? text(payload.error)?.slice(0, 200) : null;
      throw new ClaudeUsageError(`The router answered ${response.status}${detail ? `: ${detail}` : ''}`, 0, null);
    }
    return payload;
  }

  /** GET an Anthropic address with the account's credential, which the router fills in. */
  async function asAccount(account: RouterAccount, url: string): Promise<unknown> {
    const answer = await management('api-call', {
      auth_index: account.authIndex,
      method: 'GET',
      url,
      header: {
        Authorization: 'Bearer $TOKEN$',
        'anthropic-beta': OAUTH_BETA_HEADER,
        Accept: 'application/json',
        'User-Agent': 'ai-usage-tracker'
      }
    });
    const status = isRecord(answer) && typeof answer.status_code === 'number' ? answer.status_code : 0;
    if (isRecord(answer) && status >= 200 && status < 300 && typeof answer.body === 'string') {
      try {
        return JSON.parse(answer.body) as unknown;
      } catch {
        // Falls through to the error below.
      }
    }
    if (status === 429) {
      const headers = isRecord(answer) && isRecord(answer.header) ? answer.header : {};
      const retryAfter = Object.entries(headers).find(([name]) => name.toLowerCase() === 'retry-after')?.[1];
      const value = Array.isArray(retryAfter) ? retryAfter[0] : retryAfter;
      throw new ClaudeUsageError('Claude usage endpoint is rate limited', 429, parseRetryAfter(text(value)));
    }
    throw new ClaudeUsageError(
      status === 401 || status === 403
        ? 'Anthropic rejected the router\'s Claude sign-in; sign in to that account again in the router'
        : `Claude's answer through the router could not be used (status ${status})`,
      status,
      null
    );
  }

  /** Which Anthropic account this is; the router's list does not say. */
  async function readProfile(account: RouterAccount): Promise<Profile> {
    // A new sign-in under the same file changes the email.
    const key = account.names.join('|');
    if (profile && profile.account === key && now() - profile.readAt < PROFILE_MAX_AGE_MS) return profile.value;
    const payload = await asAccount(account, CLAUDE_PROFILE_URL);
    const owner = isRecord(payload) && isRecord(payload.account) ? payload.account : {};
    const organization = isRecord(payload) && isRecord(payload.organization) ? payload.organization : {};
    const accountId = text(owner.uuid);
    // Without it, samples could end up in another account's history.
    if (!accountId) throw new ClaudeUsageError('Claude did not say which account the router uses', 0, null);
    const value: Profile = {
      accountId,
      organizationType: text(organization.organization_type),
      rateLimitTier: text(organization.rate_limit_tier)
    };
    profile = { account: key, readAt: now(), value };
    return value;
  }

  return {
    async read() {
      const account = pickAccount(claudeAccounts(await management('auth-files')), settings.account);
      const owner = await readProfile(account);
      return { ...owner, usage: await asAccount(account, CLAUDE_USAGE_URL) };
    }
  };
}
