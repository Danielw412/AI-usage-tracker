import net from 'node:net';
import type express from 'express';

/**
 * Request guards for an unauthenticated dashboard that serves prompts, chat
 * names, and project paths.
 *
 * - DNS rebinding: a page on an attacker's domain can point that domain at
 *   127.0.0.1 or a LAN address and then read the API as "same origin". The
 *   Host header still carries the attacker's domain, so requests are refused
 *   unless the Host is an IP address, a name that cannot be registered on the
 *   public internet (single-label names, `.localhost`, `.local`, `.lan`,
 *   `.home.arpa`, `.internal`, Tailscale's `.ts.net`), or a name listed in
 *   ALLOWED_HOSTS.
 * - Cross-site requests: a page on another site can still send "simple"
 *   requests (a POST to /api/refresh) without reading the answer. API calls
 *   marked cross-site by the browser, or carrying a foreign Origin, are refused.
 */

const PRIVATE_SUFFIXES = ['.localhost', '.local', '.lan', '.home.arpa', '.internal', '.ts.net'];
const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export interface HostPolicy {
  /** Extra names from ALLOWED_HOSTS: exact names, `.suffix` entries, or `*` for any. */
  allowedHosts: string[];
}

/** `ALLOWED_HOSTS=dash.example.com,.example.org` into normalized entries. */
export function parseAllowedHosts(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase().replace(/\.$/, ''))
    .filter(Boolean);
}

/** The host name of a Host header or URL host, lower-cased, without port or brackets. */
export function hostnameOf(hostHeader: string): string {
  const value = hostHeader.trim().toLowerCase();
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end > 0 ? value.slice(1, end) : value;
  }
  // A bare IPv6 address has several colons and no port.
  if (value.split(':').length > 2) return value;
  return value.replace(/:\d*$/, '').replace(/\.$/, '');
}

export function isLoopbackHost(host: string): boolean {
  const name = hostnameOf(host);
  return LOOPBACK_NAMES.has(name) || name.startsWith('127.') || name.endsWith('.localhost');
}

export function isWildcardHost(host: string): boolean {
  return host === '0.0.0.0' || host === '::' || host === '[::]' || host === '*';
}

/** Whether a request addressed to `hostHeader` may be served. */
export function hostAllowed(hostHeader: string | undefined, policy: HostPolicy): boolean {
  if (!hostHeader) return true; // HTTP/1.0 clients; browsers always send Host.
  const name = hostnameOf(hostHeader);
  if (!name) return false;
  if (policy.allowedHosts.includes('*')) return true;
  if (net.isIP(name) !== 0) return true;
  if (!name.includes('.')) return true;
  if (PRIVATE_SUFFIXES.some((suffix) => name.endsWith(suffix))) return true;
  return policy.allowedHosts.some((entry) =>
    entry.startsWith('.') ? name.endsWith(entry) || name === entry.slice(1) : name === entry
  );
}

/** Whether an API request came from this dashboard's own pages (or a non-browser client). */
export function apiRequestAllowed(
  headers: { host?: string; origin?: string; secFetchSite?: string },
  policy: HostPolicy
): boolean {
  if (headers.secFetchSite === 'cross-site') return false;
  const origin = headers.origin;
  if (origin === undefined) return true; // curl, collectors, same-origin GETs.
  if (origin === 'null') return false; // sandboxed frames and file:// pages.
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (headers.host && url.host.toLowerCase() === headers.host.trim().toLowerCase()) return true;
  // Development servers on another local port (Vite on 5173) proxy to the API.
  if (isLoopbackHost(url.hostname)) return true;
  return policy.allowedHosts.includes('*') || policy.allowedHosts.includes(hostnameOf(url.host));
}

/** Refuse foreign Host headers everywhere, and foreign origins on /api. */
export function requestGuards(policy: HostPolicy): express.RequestHandler {
  return (request, response, next) => {
    const host = request.header('host');
    if (!hostAllowed(host, policy)) {
      response
        .status(421)
        .type('text/plain')
        .send(
          `This tracker does not answer to the host name "${hostnameOf(host ?? '')}". ` +
            'If you reach it through that name on purpose, add it to ALLOWED_HOSTS in .env.'
        );
      return;
    }
    if (
      request.path.startsWith('/api/') &&
      !apiRequestAllowed(
        { host, origin: request.header('origin'), secFetchSite: request.header('sec-fetch-site') },
        policy
      )
    ) {
      response.status(403).json({ error: 'Cross-site requests to the tracker API are not allowed.' });
      return;
    }
    next();
  };
}

/** Headers that cost nothing and keep the dashboard out of frames and MIME sniffing. */
export function securityHeaders(): express.RequestHandler {
  return (_request, response, next) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Referrer-Policy', 'no-referrer');
    next();
  };
}

export interface ListenPlan {
  /** Must bind, or the tracker exits. */
  primary: string;
  /** Bound when it becomes available (a VPN or Tailscale address that is not up yet), retried until then. */
  secondary: string | null;
}

/**
 * Where to listen. Loopback by default. A specific non-loopback HOST (a
 * Tailscale or LAN address) is added next to loopback, so this machine's own
 * dashboard keeps working while that address is down.
 */
export function listenPlan(host: string): ListenPlan {
  const trimmed = host.trim() || '127.0.0.1';
  if (isWildcardHost(trimmed)) return { primary: trimmed === '*' ? '::' : trimmed.replace(/^\[|\]$/g, ''), secondary: null };
  if (isLoopbackHost(trimmed)) return { primary: trimmed.replace(/^\[|\]$/g, ''), secondary: null };
  return { primary: '127.0.0.1', secondary: trimmed.replace(/^\[|\]$/g, '') };
}

export function urlFor(host: string, port: number): string {
  const display = host === '::' || host === '0.0.0.0' ? 'localhost' : host;
  return `http://${net.isIPv6(display) ? `[${display}]` : display}:${port}`;
}
