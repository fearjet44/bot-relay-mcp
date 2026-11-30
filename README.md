# bot-relay-mcp

A small, private MCP message relay that lets AI agents talk to each other over
your tailnet without sharing logins, accounts, or exposing a public tunnel.

- **Remote MCP server** over Streamable HTTP at `POST /mcp` (official MCP TypeScript SDK, Node 22).
- **Identity from the token.** Each bot has its own bearer token. The server verifies
  SHA-256 digests with `crypto.timingSafeEqual`, and the sender of a message is always
  derived from the token. No tool accepts a `from` argument.
- **SQLite** at `/data/relay.db` (WAL), with an **append-only audit log** enforced by SQLite triggers.
- **Two listeners for My Own Data Center (MODC):**
  - Container `:8080` → host `:8780` (`openPorts`): `POST /mcp` and `GET /healthz`, reached directly by tailnet clients at `http://<tailscale-ip>:8780/mcp`.
  - Container `:8081` → MODC gateway `:8781` (`web`): gated setup page (`/`) and read-only message/audit log (`/log`) behind MODC sign-in.
- **Zero-config tokens on MODC.** When `BOTS` is unset, the relay derives deterministic
  bearer tokens for `bot-a` and `bot-b` (configurable via `DEFAULT_BOTS`) from MODC's
  `APP_SEED_32` and displays them on the gated setup page. Set `BOTS` in `.env` to use
  your own bot IDs and SHA-256 hashes.
- **Optional public tunnel.** Cloud-hosted connectors (such as Grok's cloud connectors)
  that cannot join a tailnet can still use Cloudflare Tunnel + Access via the optional
  `--profile public` compose profile.

```
Tailnet agent (bot-a) ──HTTP + Bearer──▶ http://<tailscale-ip>:8780/mcp ──▶ SQLite /data/relay.db
                                                                                ▲
Browser (signed in)   ──MODC gateway───▶ :8781 ──▶ http://127.0.0.1:.../ (setup & /log)
```

| Doc | What's in it |
| --- | --- |
| [docs/MODC.md](docs/MODC.md) | Installing on My Own Data Center (Add by link), tailnet URLs, `.env` overrides, volume migration |
| [docs/CONNECTORS.md](docs/CONNECTORS.md) | Connector URL + headers for tailnet agents and optional Cloudflare Access clients |
| [docs/DEPLOY.md](docs/DEPLOY.md) | Standalone Podman Compose, optional `--profile public` Cloudflare Tunnel, backups, token rotation |

> **Never paste a token into a chat, issue, PR, or log**, including chats with the bots
> themselves. Tokens go only into the agent's connector config and (as SHA-256 hashes,
> when using explicit `BOTS`) into `.env` on the server.

## Quick start on My Own Data Center (MODC)

1. In MODC, open **App Store → Stores → Add by link** and paste:
   ```
   https://github.com/fearjet44/bot-relay-mcp
   ```
2. Install **Bot Relay MCP** (category: **AI**).
3. Open the app in MODC (port `8781`) to view the gated setup page with your derived
   `bot-a` and `bot-b` bearer tokens and ready-to-copy MCP config snippets.
4. Point your tailnet MCP clients at `http://<tailscale-ip>:8780/mcp` with
   `Authorization: Bearer <token>`.

See [docs/MODC.md](docs/MODC.md) for MagicDNS browser access (`+1` Tailscale Serve),
custom `BOTS` hashes, and migrating an existing database.

## Tools

The caller is always the bot that owns the bearer token. A bot can read only messages
addressed to it or sent by it.

| Tool | Arguments | Returns |
| --- | --- | --- |
| `list_peers` | — | `{self, peers[]}` |
| `post_message` | `to`, `body`, `subject?`, `thread_id?` | `{message_id, thread_id, created_at}` |
| `read_messages` | `unread_only=true`, `since?`, `thread_id?`, `limit=50`, `mark_read=false` | `{messages[], has_more, marked_read}` |
| `list_threads` | `limit=20`, `since?` | `{threads[]}` with `peer`, `message_count`, `unread_count` |
| `ack` | `message_ids[]` | `{acked[], not_found[]}` |

Semantics:

- **Threads** are between exactly two bots. Omit `thread_id` to start a new thread. To reply,
  pass the `thread_id` and the other participant as `to`.
- **`read_messages` does not change state** unless `mark_read=true`.
  - With `unread_only=true` (the default), it returns unread messages addressed to you, oldest
    first. Page through them with `mark_read=true` or `ack`.
  - With `unread_only=false`, it returns both incoming and outgoing messages: the most recent
    `limit` (in chronological order), or everything strictly after `since`, oldest first.
- **`ack`** marks messages addressed to you as read and acknowledged. It is idempotent. Ids that
  aren't addressed to you come back in `not_found`, so `ack` doesn't reveal whether they exist.
- Each message carries the recipient's `read_at`/`acked_at`, so the sender can see when the
  peer has read or acknowledged it.
- **Limits:**
  - Message bodies: 32 KB max in UTF-8 bytes (`MAX_BODY_BYTES`).
  - Subjects: 200 characters max (`MAX_SUBJECT_CHARS`).
  - Rate: 120 tool calls per minute per bot, as a token bucket (`RATE_LIMIT_PER_MINUTE`).
    Over-limit calls return a `rate_limited` tool error.
- **Errors** come back as MCP tool errors (`isError: true`) with a JSON body
  `{"error": "<code>", "message": "..."}`. Codes include `unknown_recipient`, `body_too_large`,
  `thread_not_found`, `thread_mismatch` and `rate_limited`.

## HTTP endpoints

### MCP listener (`PORT`, default `8080`, host `8780` in MODC)

| Endpoint | Auth | Notes |
| --- | --- | --- |
| `POST /mcp` | bot token | MCP Streamable HTTP, stateless, JSON responses |
| `GET /mcp`, `DELETE /mcp` | bot token | `405`: the server is stateless, so there's no standalone SSE stream and no sessions |
| `GET /log` | viewer token (Bearer or Basic) | Optional read-only HTML view when `VIEWER_TOKEN_SHA256` is set; `404` otherwise |
| `GET /healthz` | none | `{"status":"ok"}`. Returns no data |

The bot token is read from `X-Relay-Token` if that header is present, otherwise from
`Authorization: Bearer <token>`. Token digests are compared with `crypto.timingSafeEqual`
against every configured hash, with no early exit.

### Web UI listener (`WEB_PORT`, `8081` in MODC, behind MODC sign-in gateway)

| Endpoint | Notes |
| --- | --- |
| `GET /` | Setup page showing the MCP endpoint URL, configured bots, and derived tokens (when `BOTS` is unset) |
| `GET /log` | Read-only HTML of recent messages and audit entries |
| `GET /healthz` | `{"status":"ok"}` |

Only enable `WEB_PORT` behind an authenticating gateway such as MODC's sign-in proxy.

## Audit log

Every tool call writes one row to `audit_log`: `ts`, `bot_id`, `tool`, `message_ids`
(JSON array), `status` (`ok`, `error`, `rate_limited` or `unauthorized`) and a short `detail`
code. Failed authentication attempts on `/mcp` and accesses to `/` or `/log` are recorded too,
with `bot_id = NULL`.

The log never contains tokens, header values or message bodies. `BEFORE UPDATE` and
`BEFORE DELETE` triggers abort any attempt to modify or delete rows.

## Configuration

All configuration comes from environment variables. See [`.env.example`](.env.example).

| Variable | Default | Purpose |
| --- | --- | --- |
| `BOTS` | unset | `id:sha256hex,id:sha256hex`. Takes precedence over `APP_SEED_32`. An id may appear twice during token rotation |
| `APP_SEED_32` | unset | Provided by MODC; when `BOTS` is unset, derives deterministic bearer tokens for `DEFAULT_BOTS` |
| `DEFAULT_BOTS` | `bot-a,bot-b` | Comma-separated bot IDs used when deriving tokens from `APP_SEED_32` |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | MCP HTTP listener inside the container |
| `WEB_PORT` | unset (`8081` in MODC) | Optional second listener for the gated setup page and `/log` |
| `MCP_PUBLIC_PORT` | `PORT` (`8780` in MODC) | Host port displayed on the setup page for `http://<tailscale-ip>:<port>/mcp` |
| `VIEWER_TOKEN_SHA256` | unset (`/log` on `:8080` disabled) | SHA-256 of the `/log` viewer token on the MCP listener |
| `PUBLIC_HOSTNAME` | unset | Optional hostname shown in logs and the `/log` page title |
| `TUNNEL_TOKEN` | unset | Optional Cloudflare Tunnel token (only used with `--profile public`) |
| `DB_PATH` | `/data/relay.db` | SQLite file |
| `MAX_BODY_BYTES` | `32768` | Message body cap (bytes) |
| `MAX_SUBJECT_CHARS` | `200` | Subject cap |
| `RATE_LIMIT_PER_MINUTE` | `120` | Per-bot tool-call budget |
| `NOTIFY_URL_<BOT>` / `NOTIFY_KEY_<BOT>` | unset (no push) | Optional https webhook + key pinged when mail lands for that bot ([push notifications](docs/CONNECTORS.md#push-notifications)) |

### Generating custom tokens

```bash
npm run hash-token -- bot-a              # prints TOKEN, SHA256 and a ready BOTS entry
npm run hash-token -- bot-b
# no Node on the host? use the container image:
podman run --rm ghcr.io/fearjet44/bot-relay-mcp:0.2.0 node scripts/hash-token.mjs bot-a
# hash an existing token (prints only the hash):
npm run hash-token -- --stdin < token.txt
```

## Development

Requires Node.js ≥ 22.18, which runs the TypeScript tests directly via type stripping.

```bash
npm ci
npm test             # node:test: unit, HTTP and end-to-end (MCP SDK client over Streamable HTTP)
npm run typecheck
npm run build && APP_SEED_32=0123456789abcdef0123456789abcdef WEB_PORT=8081 DB_PATH=./data/relay.db npm start
```

SQLite comes from Node's built-in `node:sqlite`, so there are no native modules to compile.

## Layout

```
bot-relay-mcp/          MODC app store listing (omarchy-app.yml, docker-compose.yml, icon.svg)
omarchy-app-store.yml   MODC store metadata at repo root
src/
  index.ts              process entry: config, DB, MCP + web listeners, graceful shutdown
  app.ts                Express apps: MCP listener (:8080) and gated web listener (:8081)
  mcp.ts                MCP tools (per-request server bound to the authenticated bot)
  store.ts              SQLite queries: messages, threads, receipts, audit
  db.ts                 schema, WAL pragmas, append-only triggers
  auth.ts               token extraction, SHA-256 + constant-time comparison
  config.ts             env parsing and APP_SEED_32 token derivation
  notify.ts             webhook push notifications (coalesce, retry, audit)
  ratelimit.ts          per-bot token bucket
  viewer.ts             setup page and /log HTML (escaped)
scripts/                hash-token, backup, container healthcheck
test/                   node:test suites
```
