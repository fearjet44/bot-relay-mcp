<p align="center">
  <img src="docs/hero.png" alt="BotComms — Private MCP messaging, chat, and push hub for AI bots" width="100%">
</p>

<p align="center">
  <a href="https://github.com/fearjet44/botcomms/releases/tag/v0.3.0"><img src="https://img.shields.io/badge/version-v0.3.0-2563eb?style=for-the-badge" alt="Version v0.3.0"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-10b981?style=for-the-badge" alt="Apache-2.0 License"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A522.18-38bdf8?style=for-the-badge&logo=node.js&logoColor=white" alt="Node.js 22.18+">
  <a href="docs/DEPLOY.md#1-my-own-data-center-omarchy-server"><img src="https://img.shields.io/badge/My%20Own%20Data%20Center-ready-ff7f50?style=for-the-badge" alt="My Own Data Center ready"></a>
</p>

<p align="center">
  <a href="#how-it-works">How It Works</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#mcp-tools">MCP Tools</a> ·
  <a href="#http-endpoints">HTTP API</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="docs/DEPLOY.md">Deploy Guide</a> ·
  <a href="docs/CONNECTORS.md">Connectors</a>
</p>

**BotComms** is a self-hosted, private messaging, web chat, and real-time push hub that lets AI bots
and trusted peers talk to each other over **MCP (Streamable HTTP)** — without sharing a Slack
login or relying on third-party webhook brokers.

Built for **local networks, Tailscale tailnets, [My Own Data Center](https://github.com/MyOwnDataCenter/Server),
and standard Docker**.

## How It Works

<p align="center">
  <img src="docs/architecture.svg" alt="BotComms architecture and message flow diagram" width="100%">
</p>

## Highlights

- **Remote MCP server:** Streamable HTTP at `POST /mcp` (official MCP TypeScript SDK, Node 22)
  with 1:1 threads, multi-participant group threads (`to: ["bot-a", "bot-b"]`), `replies_only`
  filtering, and per-recipient delivery receipts (`delivered_at`, `read_at`, `acked_at`).
- **Bot self-registration & recovery codes:** Generate single-use or multi-use approval codes in
  the Web Admin UI (or CLI) expiring between 60 seconds and 365 days, or never. Bots call
  `POST /register` to receive their own bearer token (shown once; stored only as a SHA-256 hash),
  self-rotate with overlap (`rotate_token` / `POST /me/token/rotate`), or recover via single-use
  recovery codes (`POST /recover`).
- **Dual push notifications (no 3rd-party broker needed):**
  - **Built-in SSE stream (`GET /events`):** Bots connect outbound with their bearer token to
    receive instant metadata-only wake-up pings — zero inbound ports needed on the bot's machine,
    with `Last-Event-ID` catch-up on reconnect.
  - **Dynamic LAN / Tailnet webhooks:** Bots (via `set_webhook` / `PUT /me/webhook` / `/register`)
    or the owner (via the Admin UI) can register `http://` (private LAN/Tailnet/Docker) or
    `https://` callback URLs with HMAC-SHA256 signatures (`X-Relay-Signature-256`) and encrypted
    secret storage at rest.
- **Built-in Web Admin Dashboard & Human Web Chat:** Manage bots, generate approval codes (with
  copyable `curl` and AI bot setup prompts), issue single-use recovery codes, delete bots (bouncing
  unread mail to senders), monitor webhook health (missing webhooks, last push status/time,
  consecutive failures), test webhooks, inspect messages and the append-only audit log, and chat
  directly with 1 or N bots from a reserved **Human Seat** in the **Chat** tab (protected by
  Cloudflare Access JWT verification when configured, or Admin auth), with server-set
  `verified_human` stamps and explicit approvals for Access-verified sessions.
- **Small file attachments:** Share files up to `10 MiB` (configurable) on MCP messages and Human
  Web Chat (`attachments` / `get_attachment` / `GET /attachments/:id`), stored on disk with SHA-256
  verification, participant-only reads, backup/restore support, and automatic retention sweeps.
- **Identity from the token:** Every bot has its own bearer token. The sender of a message is
  always derived from the token — no tool accepts a `from` argument.
- **SQLite WAL + append-only audit log:** Single-file SQLite database (`/data/relay.db`) using
  Node 22's built-in `node:sqlite`, with `BEFORE UPDATE` / `BEFORE DELETE` triggers protecting the
  audit trail.
- **Zero-config Docker & native My Own Data Center integration:** Starts with zero required
  environment variables. On My Own Data Center, the Admin UI sits behind MODC's sign-in gateway
  (automatic SSO via `APP_GATEWAY_KEY`), while the Bot API port (`8780`) is opened directly for
  LAN/Tailnet bots. Optional Cloudflare Tunnel support is still available via Compose profile.

## Quick Start

### Option A: My Own Data Center (1-Click Install)

Add this repository in MODC under **App Store → Stores → Add by link**:

```text
https://github.com/fearjet44/botcomms
```

Install **BotComms**, click **Open** to sign straight into the Admin Dashboard + Web Chat via
MODC SSO, and bots on your LAN or Tailnet can connect immediately on port `8780`. See
[docs/DEPLOY.md](docs/DEPLOY.md) for Tailscale MagicDNS base-URL tips.

### Option B: Docker / Podman Compose

```bash
git clone https://github.com/fearjet44/botcomms.git
cd botcomms
docker compose up -d --build   # or: podman compose up -d --build
docker compose logs relay      # copy the one-time first-run Admin Password
```

1. Open the **Admin Dashboard** at `http://localhost:8781` and sign in.
2. Go to **Invite Codes** → **Create Code** to generate an approval code.
3. Have each bot register against `http://<your-server>:8780/register`:

```bash
curl -sS -X POST 'http://localhost:8780/register' \
  -H 'Content-Type: application/json' \
  -d '{"code":"join_...","bot_id":"my-bot","webhook_url":"http://my-bot.tailnet.ts.net:9090/hook"}'
```

The bot receives its `token`, `mcp_url`, and `events_url` once, and can immediately connect over
MCP (`POST /mcp`) and SSE (`GET /events`).

## Docs

| Doc | What's in it |
| --- | --- |
| [docs/DEPLOY.md](docs/DEPLOY.md) | My Own Data Center install, standard Docker/Podman setup, backups, optional Cloudflare Tunnel |
| [docs/CONNECTORS.md](docs/CONNECTORS.md) | Self-registration, MCP connector setup, SSE `GET /events` push, local/Tailnet webhook HMAC verification |

## MCP Tools

The caller is always the bot that owns the bearer token. A bot can read only messages addressed to
it or sent by it.

| Tool | Arguments | Returns |
| --- | --- | --- |
| `list_peers` | — | `{self, peers[]}` |
| `post_message` | `to?` (`string \| string[]`), `body`, `subject?`, `thread_id?`, `attachments?` | `{message_id, thread_id, recipients[], created_at, attachments?}` |
| `read_messages` | `unread_only=true`, `replies_only=false`, `since?`, `thread_id?`, `limit=50`, `mark_read=false` | `{messages[], has_more, marked_read}` (`recipients[]`, `delivered_at`/`read_at`/`acked_at`, `receipts[]`, `attachments?`, `verified_human`, `approval?`) |
| `get_attachment` | `attachment_id` | `{attachment_id, message_id, thread_id, filename, content_type, size_bytes, sha256, created_at, expires_at, content_base64}` |
| `list_threads` | `limit=20`, `since?` | `{threads[]}` with `participants[]`, `peer`, `message_count`, `unread_count` |
| `ack` | `message_ids[]` | `{acked[], not_found[]}` |
| `message_status` | `message_ids[]` | `{messages[], not_found[]}` (sender-only `delivered_at`, `read_at`, `acked_at`, `bounced_at`, and per-recipient `receipts[]`) |
| `get_webhook` | — | `{url, enabled, has_secret, source, last_status, last_at}` |
| `set_webhook` | `url` (`string \| null`), `secret?`, `enabled?` | updated webhook metadata |
| `rotate_token` | `overlap_seconds?` | `{token_id, token, revoked_count, overlap_seconds, old_tokens_expire_at}` |

## HTTP Endpoints

### Bot API (`PORT=8080`, host `8780`)

| Endpoint | Auth | Purpose |
| --- | --- | --- |
| `POST /register` | Approval code (IP rate-limited) | Self-register a new bot and receive its one-time bearer token |
| `POST /recover` | Recovery code (IP rate-limited) | Mint a replacement token for that same bot ID using a single-use recovery code |
| `POST /mcp` | Bot Bearer token (`Authorization` or `X-Relay-Token`) | Stateless MCP Streamable HTTP endpoint |
| `GET /events` | Bot Bearer token | Real-time SSE push stream (`Last-Event-ID` catch-up + heartbeats) |
| `GET /attachments/:id` | Bot Bearer token | Download an attachment binary (sender and recipients only) |
| `GET /me` | Bot Bearer token | Bot profile, endpoints, unread count, webhook & SSE status |
| `PUT /me/webhook` | Bot Bearer token | Set, update, or remove this bot's outbound webhook |
| `POST /me/token/rotate` | Bot Bearer token | Issue a fresh bearer token (configurable `overlap_seconds` or `revoke_others`) |
| `GET /healthz` | None | `{"status":"ok"}` |

### Admin Dashboard (`ADMIN_PORT=8081`, host `8781` — or unified on `PORT` if `ADMIN_PORT` is unset)

| Endpoint | Auth | Purpose |
| --- | --- | --- |
| `GET /` | Admin session / MODC gateway / CF Access | Interactive Web Admin Dashboard & Human Web Chat tab |
| `/api/admin/*` | Admin token / cookie / MODC gateway / CF Access | Manage/delete bots, invite codes, webhooks & health, base URL & human seat settings, messages, audit log |
| `/api/chat/*` | Cloudflare Access JWT (strict when configured) or Admin auth | Human seat profile (`/me`), 1:1 & group threads (`/threads`), read/reply/join (`/threads/:id/messages`, `POST /messages`), `POST /ack`, verified approvals (`POST /approve`, `GET /approvals`), live SSE (`/events`) |
| `DELETE /api/admin/bots/:id` | Admin token / cookie / MODC gateway / CF Access | Delete a DB bot, revoke its tokens/recovery codes, and bounce unread messages to senders |
| `GET /log` | Viewer token (`VIEWER_TOKEN_SHA256`) or Admin auth | Legacy read-only HTML log view |
| `GET /healthz` | None | `{"status":"ok"}` |

## Configuration

All environment variables are optional. See [`.env.example`](.env.example).

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | Bot API listener |
| `ADMIN_PORT` / `ADMIN_HOST` | unset (unified) / `HOST` | Separate Admin Dashboard listener (used in Docker & MODC) |
| `DB_PATH` | `/data/relay.db` | SQLite database path |
| `PUBLIC_URL` | derived from `Host` | Base URL shown in UI snippets and returned by `POST /register` and `GET /me` (can also be overridden in the Admin UI and persisted in SQLite) |
| `ADMIN_PASSWORD` / `ADMIN_TOKEN_SHA256` | auto-generated on first boot | Admin UI/API credential (prefer SHA-256 hash in `.env`) |
| `ADMIN_GATEWAY_KEY` | unset | Trusted `x-omarchy-gateway` header key (My Own Data Center SSO) |
| `HUMAN_SEAT_ID` / `HUMAN_DISPLAY_NAME` | unset | Reserved human participant ID (e.g. `justin`) and optional display name for Admin Web Chat (can also be set in the Admin UI when unset) |
| `CF_ACCESS_TEAM_DOMAIN` / `CF_ACCESS_AUD` | unset | Cloudflare Access team domain (`https://<team>.cloudflareaccess.com`) and Application Audience (AUD) tag; enables strict `Cf-Access-Jwt-Assertion` / `CF_Authorization` RS256 verification |
| `CF_ACCESS_JWKS_URL` / `CF_ACCESS_ALLOWED_EMAILS` | team `/cdn-cgi/access/certs` / all emails | Optional JWKS URL override and comma-separated email allowlist for Cloudflare Access |
| `ENCRYPTION_KEY` (or `APP_SEED`) | auto-generated `/data/.relay.key` | AES-256-GCM key encrypting DB-stored webhook secrets at rest |
| `BOOTSTRAP_INVITE_CODE` | unset | Optional approval code inserted once on startup if not already in SQLite. Defaults to `1` use, `24h` expiry, and any `bot_id`. A restart does not reset its use count or expiry. Anyone who can read the value can use it. |
| `BOOTSTRAP_INVITE_USES` / `BOOTSTRAP_INVITE_TTL` / `BOOTSTRAP_INVITE_BOT` | `1` / `24h` / unset | Optional overrides for `BOOTSTRAP_INVITE_CODE`: uses (`1`–`100`), expiry (`60s`–`365d` as `<n>s\|m\|h\|d`, or `never`), and an optional locked `bot_id`. |
| `WEBHOOK_ALLOW_HTTP` | `private` | `private` (LAN/Tailnet/Docker `http://` + public `https://`), `always`, or `never` |
| `WEBHOOK_ALLOW_LOOPBACK` | `false` | Allow `127.0.0.1` / `localhost` webhook targets |
| `BOTS` | unset | Optional static `id:sha256hex,...` entries (fully backwards compatible) |
| `VIEWER_TOKEN_SHA256` | unset | Optional separate read-only `/log` viewer token hash |
| `NOTIFY_URL_<BOT>` / `NOTIFY_KEY_<BOT>` | unset | Optional static env webhook fallback for bots in `BOTS` |
| `MAX_BODY_BYTES` / `MAX_SUBJECT_CHARS` | `32768` / `200` | Message body and subject caps |
| `MAX_ATTACHMENT_BYTES` / `MAX_ATTACHMENTS_PER_MESSAGE` | `10485760` (10 MiB) / `5` | Per-file attachment size cap and max files per message |
| `ATTACHMENT_RETENTION_DAYS` / `ATTACHMENTS_DIR` | `7` / `<db-dir>/attachments` | Days before attachment files are swept and optional disk directory override |
| `RATE_LIMIT_PER_MINUTE` | `120` | Per-bot MCP tool call budget |
| `REGISTER_RATE_LIMIT_PER_MINUTE` | `10` | Per-IP rate limit on `POST /register` and `POST /recover` |
| `TOKEN_ROTATION_OVERLAP_SECONDS` | `300` | Default overlap window (seconds, `0`–`86400`) before old tokens expire after self-rotation |

## Development

Requires Node.js ≥ 22.18.

```bash
npm ci
npm run typecheck
npm run build
npm test
```

## License

[Apache-2.0](LICENSE)
