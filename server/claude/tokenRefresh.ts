import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import type { ClaudeCredentialState, ClaudeCredentialStatus } from './credentials.js';
import { debugEnabled } from '../providers.js';

export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export interface RefreshAttempt {
  /** When the command started, in ms. */
  at: number;
  ok: boolean;
  /** `exit code 0`, `exit code 1`, `timed out after 60 s`, or a spawn error. */
  detail: string;
}

export type RefreshOutcome =
  | { status: 'disabled' }
  | { status: 'not-needed' }
  | { status: 'rate-limited'; nextAttemptAt: number }
  | { status: 'ran'; attempt: RefreshAttempt };

export interface TokenRefresher {
  readonly enabled: boolean;
  lastAttempt(): RefreshAttempt | null;
  /** When the command may run again, in ms; null before the first run. */
  nextAttemptAt(): number | null;
  /** Run the command if the sign-in is expired, configured, and not run recently. */
  maybeRefresh(state: ClaudeCredentialState): Promise<RefreshOutcome>;
}

export interface TokenRefresherOptions {
  /** `CLAUDE_REFRESH_COMMAND`; unset or blank turns the feature off. */
  command?: string | null;
  spawn?: SpawnFn;
  now?: () => number;
  minIntervalMs?: number;
  timeoutMs?: number;
  log?: (message: string) => void;
  killTree?: (child: ChildProcess) => void;
  platform?: NodeJS.Platform;
}

export const REFRESH_MIN_INTERVAL_MS = 30 * 60_000;
export const REFRESH_TIMEOUT_MS = 60_000;

/** The shell wrapper is killed on timeout, so take whatever it started with it. */
function defaultKillTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  try {
    if (process.platform === 'win32') {
      nodeSpawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        .on('error', () => child.kill());
    } else {
      process.kill(-pid, 'SIGTERM');
    }
  } catch {
    child.kill();
  }
}

/** A last stderr line for the debug log, with anything token-shaped removed. */
export function redactedTail(text: string, maxLength = 200): string {
  const line = text.split(/\r?\n/).map((part) => part.trim()).filter(Boolean).pop() ?? '';
  return line
    .replace(/sk-ant-[\w-]+/g, '[redacted]')
    .replace(/[A-Za-z0-9_\-.+/=]{32,}/g, '[redacted]')
    .slice(0, maxLength);
}

/**
 * Opt-in renewal of an expired Claude Code sign-in. The configured command is
 * the operator's own: it runs through the system shell exactly as written
 * (cmd.exe on Windows, /bin/sh elsewhere) with no arguments added and nothing
 * read from Claude's files interpolated into it. stdin is closed, output is
 * discarded (only a redacted last stderr line reaches the debug log), it is
 * killed after a minute, and it runs at most once per 30 minutes, counting
 * failed runs. It never runs for a signed-out or missing sign-in, which needs
 * a person to log in.
 */
export function createTokenRefresher(options: TokenRefresherOptions = {}): TokenRefresher {
  const command = options.command?.trim() || null;
  const spawn = options.spawn ?? (nodeSpawn as SpawnFn);
  const now = options.now ?? Date.now;
  const minIntervalMs = options.minIntervalMs ?? REFRESH_MIN_INTERVAL_MS;
  const timeoutMs = options.timeoutMs ?? REFRESH_TIMEOUT_MS;
  const log = options.log ?? ((message: string) => console.log(message));
  const killTree = options.killTree ?? defaultKillTree;
  const platform = options.platform ?? process.platform;
  let last: RefreshAttempt | null = null;
  let running: Promise<RefreshOutcome> | null = null;

  function run(shellCommand: string, startedAt: number): Promise<RefreshAttempt> {
    return new Promise((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let stderr = '';
      const finish = (ok: boolean, detail: string) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve({ at: startedAt, ok, detail });
      };

      let child: ChildProcess;
      try {
        child = spawn(shellCommand, [], {
          shell: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          // Its own process group on POSIX, so a timeout can stop the whole tree.
          detached: platform !== 'win32'
        });
      } catch (error) {
        finish(false, (error as Error).message);
        return;
      }
      child.stdout?.resume();
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-2000);
      });
      // Deliberately not unref'd: a refresh in flight is pending work, and the
      // timer is always cleared when the command ends, so it never holds the
      // process open for longer than the timeout.
      timer = setTimeout(() => {
        killTree(child);
        finish(false, `timed out after ${Math.round(timeoutMs / 1000)} s`);
      }, timeoutMs);
      child.on('error', (error) => finish(false, error.message));
      child.on('close', (code, signal) => {
        if (debugEnabled() && stderr.trim()) log(`CLAUDE_REFRESH_COMMAND stderr: ${redactedTail(stderr)}`);
        finish(code === 0, code !== null ? `exit code ${code}` : `stopped by ${signal ?? 'unknown signal'}`);
      });
    });
  }

  return {
    enabled: command !== null,
    lastAttempt: () => last,
    nextAttemptAt: () => (last ? last.at + minIntervalMs : null),
    maybeRefresh(state) {
      if (!command) return Promise.resolve({ status: 'disabled' });
      if (state !== 'expired') return Promise.resolve({ status: 'not-needed' });
      if (running) return running;
      const startedAt = now();
      if (last && startedAt - last.at < minIntervalMs) {
        return Promise.resolve({ status: 'rate-limited', nextAttemptAt: last.at + minIntervalMs });
      }
      // Claim the slot before spawning so overlapping polls cannot start a second run.
      last = { at: startedAt, ok: false, detail: 'running' };
      running = run(command, startedAt)
        .then((attempt): RefreshOutcome => {
          last = attempt;
          log(`Claude sign-in expired; ran CLAUDE_REFRESH_COMMAND (${attempt.detail}, ${Math.max(0, now() - startedAt)} ms).`);
          return { status: 'ran', attempt };
        })
        .finally(() => {
          running = null;
        });
      return running;
    }
  };
}

const ROUTER_HINT =
  ' If your agents reach Claude through a CLIProxyAPI router, set CLAUDE_USAGE_ROUTER_URL to read its usage instead.';

function minutesUntil(ms: number): string {
  return `${Math.max(1, Math.ceil(ms / 60_000))} min`;
}

/** The dashboard message for a sign-in that cannot be used right now. */
export function claudeSignInMessage(
  status: ClaudeCredentialStatus,
  refresher: Pick<TokenRefresher, 'enabled' | 'lastAttempt' | 'nextAttemptAt'> | null = null,
  nowMs = Date.now()
): string {
  if (status.state === 'missing') {
    return `Claude Code sign-in not found. Run \`claude\` and sign in (or \`claude auth login\`), then refresh.${ROUTER_HINT}`;
  }
  if (status.state === 'signed-out') {
    return `Claude Code is signed out on this machine. Run \`claude\` and sign in again (or \`claude auth login\`), then refresh.${ROUTER_HINT}`;
  }
  if (status.state === 'ok') return '';

  const expiresAt = status.credentials?.expiresAt;
  const expired = expiresAt ? `expired ${new Date(expiresAt * 1000).toLocaleString()}` : 'has expired';
  const last = refresher?.enabled ? refresher.lastAttempt() : null;
  if (last && last.detail !== 'running') {
    const next = refresher?.nextAttemptAt();
    const retry = next && next > nowMs ? `; trying again in ${minutesUntil(next - nowMs)}` : '';
    return `Claude Code sign-in token ${expired}. CLAUDE_REFRESH_COMMAND ran at ${new Date(last.at).toLocaleTimeString()} (${last.detail}) but the token is still expired${retry}.`;
  }
  return `Claude Code sign-in token ${expired}. Claude Code renews it the next time it runs here: open Claude Code on this machine, or set CLAUDE_REFRESH_COMMAND to renew it automatically.`;
}
