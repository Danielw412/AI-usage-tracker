# Security

AI Usage Tracker reads private data: Codex and Claude Code transcripts (your prompts, chat names, project paths, and git branches), your quota, and the sign-in those tools stored. This page says what it protects, what it does not, and how to report a problem.

## What the dashboard exposes

The dashboard and its `/api` have **no login**. Anyone who can reach the port can read every prompt and chat name the tracker indexed. So:

- **It listens on `127.0.0.1` by default.** Only this machine can open it.
- `HOST` set to a private address (for example the machine's Tailscale IP) shares it with that network as well, and keeps `127.0.0.1` working. Prefer a Tailscale or VPN address to a LAN address.
- `HOST=0.0.0.0` (or `::`) shares it with every network the machine is on. Only use it on a network you trust, behind a firewall, or behind an authenticating reverse proxy.

## Protections in place

- **DNS rebinding.** A web page can point its own domain at `127.0.0.1` or a LAN address and then read the API as if it were same-origin. Every request whose `Host` header is not an IP address, `localhost`, a dotless name, a private suffix (`.local`, `.lan`, `.home.arpa`, `.internal`, `.ts.net`), or a name in `ALLOWED_HOSTS` is refused with `421`.
- **Cross-site requests.** API requests that the browser marks `Sec-Fetch-Site: cross-site`, or that carry an `Origin` other than the dashboard's own (or a loopback development server), are refused with `403`. This stops other sites from triggering `POST /api/refresh` or reading responses.
- **Small surface.** `X-Powered-By` is off; responses carry `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: no-referrer`; the dashboard API accepts request bodies of at most 16 KB; `PORT` is validated at startup.
- **Sync API.** `/api/sync/*` exists only on a `server`, and every request needs `Authorization: Bearer <SYNC_SECRET>`, compared in constant time. Use a long random secret (`node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`). Over anything but a private network, put the server behind HTTPS and use an `https://` `CENTRAL_URL`.
- **Usage-only sync.** `SYNC_PRIVACY=usage-only` on a collector keeps prompts, chat names, previews, project paths, branches, and log paths on that machine and replaces chat and session ids with keyed hashes before anything is queued for upload.
- **Router key.** `CLAUDE_USAGE_ROUTER_KEY` is a CLIProxyAPI management key, which gives full control of that router. It is read from `.env`, sent only to `CLAUDE_USAGE_ROUTER_URL` (redirects are refused), and never logged, stored, or shown. The Claude credential stays in the router. Collectors do not need the key.
- **Price list.** Once a day the tracker downloads LiteLLM's public model price list from `raw.githubusercontent.com`. The request carries no token, id, or usage data. Set `PRICE_UPDATES=false` to turn it off; collectors do not make it.
- **Credentials.** The Claude Code OAuth token is read from Claude Code's own store, held in memory, sent only to Anthropic's usage endpoint, and never logged or stored. Codex sign-in is handled entirely by the `codex` CLI; the tracker reads only the account id from `auth.json` to tell accounts apart, and stores a hash of it. `CLAUDE_REFRESH_COMMAND` is opt-in and runs exactly the command you configure.

## What it does not protect against

- Other users or malware on the same machine: they can read `data/` (the SQLite databases hold your prompts) and the dashboard on `127.0.0.1`. Keep `data/` and `.env` readable by your account only.
- Anyone on a network you shared the dashboard with through `HOST`.
- A compromised central server: it holds everything collectors send in `full` mode.

## Reporting a vulnerability

Please open a [private security advisory](https://github.com/Danielw412/AI-usage-tracker/security/advisories/new) on GitHub rather than a public issue, with steps to reproduce. There is no bounty, but reports are welcome and will be credited if you like.
