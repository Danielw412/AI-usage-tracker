import fs from 'node:fs';
import path from 'node:path';

/** How to launch the Codex CLI: pass `command` and `shell` straight to `spawn`. */
export interface CodexCommand {
  command: string;
  shell: boolean;
  /** Where the command came from; for diagnostics only. */
  source: 'env' | 'path' | 'standalone-cli' | 'desktop-app' | 'default';
}

/** The few filesystem questions the resolver asks; injectable for tests. */
export interface CodexFs {
  isFile(file: string): boolean;
  /** Names of the subdirectories of `dir`; empty when it is missing. */
  listDirs(dir: string): string[];
  /** Modification time in ms, or 0 when unknown. */
  mtimeMs(file: string): number;
}

type Env = Record<string, string | undefined>;

const DEFAULT_COMMAND = 'codex';
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';
const CACHE_TTL_MS = 60_000;

export const nodeCodexFs: CodexFs = {
  isFile(file) {
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  },
  listDirs(dir) {
    try {
      return fs.readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  },
  mtimeMs(file) {
    try {
      return fs.statSync(file).mtimeMs;
    } catch {
      return 0;
    }
  }
};

/** Windows environment names are case-insensitive (`Path` vs `PATH`). */
function envValue(env: Env, name: string, platform: NodeJS.Platform): string | undefined {
  const direct = env[name];
  if (direct !== undefined || platform !== 'win32') return direct;
  const upper = name.toUpperCase();
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === upper);
  return key === undefined ? undefined : env[key];
}

function unquote(value: string): string {
  const trimmed = value.trim();
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1).trim()
    : trimmed;
}

/**
 * An explicit `CODEX_BIN`. On Windows a `.cmd`/`.bat` shim needs cmd.exe, so it
 * keeps the shell (quoted when the path has spaces); an `.exe`, or any path
 * with spaces, is launched directly so the spaces need no quoting. Anything
 * else keeps today's shell launch so PATHEXT lookups still work.
 */
export function commandFromCodexBin(value: string, platform: NodeJS.Platform): CodexCommand {
  const command = unquote(value);
  if (platform !== 'win32') return { command, shell: false, source: 'env' };
  const extension = path.extname(command).toLowerCase();
  const hasSpace = /\s/.test(command);
  if (extension === '.cmd' || extension === '.bat') {
    return { command: hasSpace ? `"${command}"` : command, shell: true, source: 'env' };
  }
  if (extension === '.exe' || hasSpace) return { command, shell: false, source: 'env' };
  return { command, shell: true, source: 'env' };
}

/** True when cmd.exe would find `name` on PATH using PATHEXT. */
export function onWindowsPath(name: string, env: Env, fsApi: CodexFs = nodeCodexFs): boolean {
  const pathValue = envValue(env, 'PATH', 'win32') ?? '';
  const extensions = (envValue(env, 'PATHEXT', 'win32') || DEFAULT_PATHEXT)
    .split(';')
    .map((extension) => extension.trim().toLowerCase())
    .filter((extension) => extension.startsWith('.'));
  for (const rawDir of pathValue.split(';')) {
    const dir = unquote(rawDir);
    if (!dir) continue;
    for (const extension of extensions) {
      if (fsApi.isFile(path.join(dir, `${name}${extension}`))) return true;
    }
  }
  return false;
}

/** `0.153.2` -> [0, 153, 2]; null for names that are not dotted numbers (e.g. hashes). */
export function parseVersion(name: string): number[] | null {
  const match = /^v?(\d+(?:\.\d+)+)(?:[-+].*)?$/i.exec(name.trim());
  return match ? match[1].split('.').map(Number) : null;
}

export function compareVersions(a: number[], b: number[]): number {
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * The newest `codex.exe` the Codex desktop app keeps under `binDir`
 * (`%LOCALAPPDATA%\OpenAI\Codex\bin`). Subfolders named like versions are
 * compared numerically and win; the app currently uses hash-named subfolders
 * plus a top-level `codex.exe`, so otherwise the most recently written file wins.
 */
export function newestDesktopCodex(binDir: string, fsApi: CodexFs = nodeCodexFs): string | null {
  const candidates: Array<{ file: string; version: number[] | null; mtime: number }> = [];
  const topLevel = path.join(binDir, 'codex.exe');
  if (fsApi.isFile(topLevel)) candidates.push({ file: topLevel, version: null, mtime: fsApi.mtimeMs(topLevel) });
  for (const name of fsApi.listDirs(binDir)) {
    const file = path.join(binDir, name, 'codex.exe');
    if (!fsApi.isFile(file)) continue;
    candidates.push({ file, version: parseVersion(name), mtime: fsApi.mtimeMs(file) });
  }
  if (candidates.length === 0) return null;
  const versioned = candidates.filter((candidate) => candidate.version !== null);
  const pool = versioned.length > 0 ? versioned : candidates;
  pool.sort((a, b) => {
    if (a.version && b.version) {
      const byVersion = compareVersions(b.version, a.version);
      if (byVersion !== 0) return byVersion;
    }
    return b.mtime - a.mtime;
  });
  return pool[0].file;
}

/** Uncached resolution; see `resolveCodexCommand`. */
export function findCodexCommand(
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
  fsApi: CodexFs = nodeCodexFs
): CodexCommand {
  const configured = envValue(env, 'CODEX_BIN', platform)?.trim();
  if (configured && unquote(configured) !== DEFAULT_COMMAND) return commandFromCodexBin(configured, platform);
  if (platform !== 'win32') return { command: DEFAULT_COMMAND, shell: false, source: 'default' };

  if (onWindowsPath(DEFAULT_COMMAND, env, fsApi)) return { command: DEFAULT_COMMAND, shell: true, source: 'path' };

  const localAppData = envValue(env, 'LOCALAPPDATA', platform);
  if (localAppData) {
    // The standalone CLI installer's folder, for a process whose PATH predates the install.
    const standalone = path.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe');
    if (fsApi.isFile(standalone)) return { command: standalone, shell: false, source: 'standalone-cli' };
    const desktop = newestDesktopCodex(path.join(localAppData, 'OpenAI', 'Codex', 'bin'), fsApi);
    if (desktop) return { command: desktop, shell: false, source: 'desktop-app' };
  }
  // Nothing found: keep the bare name so the usual "not recognized" error appears.
  return { command: DEFAULT_COMMAND, shell: true, source: 'default' };
}

let cache: { key: string; expiresAt: number; value: CodexCommand } | null = null;

/**
 * The Codex CLI command for `spawn`. `CODEX_BIN` wins when it names anything
 * but the bare default; on Windows without `codex` on PATH it falls back to
 * the standalone CLI install and then to the copy bundled with the Codex
 * desktop app. Cached for a minute: the app-server restart loop calls this on
 * every attempt, and the desktop app updates itself into new folders.
 */
export function resolveCodexCommand(
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
  options: { fs?: CodexFs; now?: number } = {}
): CodexCommand {
  const now = options.now ?? Date.now();
  const key = [
    platform,
    envValue(env, 'CODEX_BIN', platform) ?? '',
    envValue(env, 'PATH', platform) ?? '',
    envValue(env, 'PATHEXT', platform) ?? '',
    envValue(env, 'LOCALAPPDATA', platform) ?? ''
  ].join('\0');
  if (cache && cache.key === key && now < cache.expiresAt) return cache.value;
  const value = findCodexCommand(env, platform, options.fs ?? nodeCodexFs);
  cache = { key, expiresAt: now + CACHE_TTL_MS, value };
  return value;
}

export function clearCodexCommandCache(): void {
  cache = null;
}
