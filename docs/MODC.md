# Deploying on My Own Data Center (Tailnet)

Bot Relay MCP can be installed directly onto a [My Own Data Center](https://github.com/MyOwnDataCenter/Server)
(MODC) server and reached privately over your Tailscale tailnet, without any public
Cloudflare Tunnel or Access headers.

## How it is packaged

This repository is itself a valid MODC app store:

- `omarchy-app-store.yml` — store metadata at the repo root.
- `bot-relay-mcp/omarchy-app.yml` — MODC app listing (web UI behind MODC sign-in on port `8781` → container `8081`, MCP API published directly on port `8780` → container `8080` via `openPorts: [8780]`).
- `bot-relay-mcp/docker-compose.yml` — runs `relay` (`ghcr.io/fearjet44/bot-relay-mcp:0.2.0`) with a read-only root filesystem, all capabilities dropped, and SQLite stored under `${APP_DATA_DIR}/data`.
- `bot-relay-mcp/icon.svg` — plain-text SVG app icon.
- `Dockerfile` and `.github/workflows/container.yml` — builds and pushes multi-arch images (`linux/amd64`, `linux/arm64`) to GitHub Container Registry (`ghcr.io`).

Key MODC details:

- **Two listeners, clean separation:**
  - Container `:8081` is declared as `web`. MODC strips its host port mapping and fronts it with MODC's sign-in gateway on port `8781`. Signing in to MODC unlocks the setup page (`/`) and read-only message/audit log (`/log`).
  - Container `:8080` serves `POST /mcp` and is published directly on host port `8780` via `openPorts: [8780]` (not `mcp:`, which would bind loopback-only). Tailnet agents connect directly to `http://<tailscale-ip>:8780/mcp` with `Authorization: Bearer <token>`.
- **Zero-config tokens:** when `BOTS` is unset, the relay deterministically derives one bearer token per bot in `DEFAULT_BOTS` (`bot-a,bot-b`) from MODC's `APP_SEED_32` and displays them on the gated setup page.
- **Persistent storage & backups:** SQLite (`/data/relay.db`) lives under `${APP_DATA_DIR}/data` (`~/.local/share/omarchy-server/omarchyd/apps/installed/bot-relay-mcp/data/`), which survives app updates and is included in MODC's restic backups.

---

## 1. Publish the container image (one-time)

MODC's **Add by link** clones a public HTTPS Git repository and pulls the container image from GHCR.

1. Make sure `fearjet44/bot-relay-mcp` is **public** on GitHub.
2. Push to `main` (or run the **container** workflow manually from the Actions tab) so GitHub Actions builds and pushes `ghcr.io/fearjet44/bot-relay-mcp:0.2.0`.
3. After the first build, make the GHCR package public if GitHub created it as private:
   **GitHub → Packages → `bot-relay-mcp` → Package settings → Change visibility → Public**.

---

## 2. Install in My Own Data Center

1. Open My Own Data Center → **App Store → Stores**.
2. Under **Add by link**, paste:
   ```
   https://github.com/fearjet44/bot-relay-mcp
   ```
   *(To test an unmerged branch first, paste `https://github.com/fearjet44/bot-relay-mcp/tree/<branch>`.)*
3. Search for **Bot Relay MCP** (category: **AI**) and tap **Install**.
4. Open **Bot Relay MCP** from MODC to view the gated setup page (`/`) and `/log`.

---

## 3. Connect bots over your Tailnet

On your tailnet:

- **MCP agents** connect to:
  ```
  http://<tailscale-ip>:8780/mcp
  ```
  with header `Authorization: Bearer <token>` (copy the token or JSON snippet from the gated setup page).
  *(MagicDNS HTTPS on app ports presents MODC's private certificate; tailnet agents should use the Tailscale IP over HTTP on port `8780`.)*
- **Browsers on LAN or Tailscale IP** open MODC on `:7780` and Bot Relay MCP on `:8781`.
- **Browsers on a `*.ts.net` MagicDNS hostname** can add a Tailscale Serve `+1` door on port `8782 → 127.0.0.1:8781` if desired (same pattern as MODC `:7781 → :7780`).

> **Note on cloud-hosted bots:** Cloud connectors that run outside your tailnet (such as Grok's cloud connectors) cannot reach a tailnet-only port. For those, use the optional `--profile public` Cloudflare Tunnel setup in [docs/DEPLOY.md](DEPLOY.md).

---

## 4. Customizing bots and settings (`.env`)

Never commit secrets to git. Put site-specific overrides in `.env` inside the installed app folder on your MODC server:

```bash
~/.local/share/omarchy-server/omarchyd/apps/installed/bot-relay-mcp/.env
```

MODC preserves this file across app updates.

- **Keep derived tokens with custom bot names:**
  ```dotenv
  DEFAULT_BOTS=planner,worker
  ```
- **Use explicit SHA-256 token hashes (disables `APP_SEED_32` derivation):**
  ```dotenv
  BOTS=planner:<sha256hex>,worker:<sha256hex>
  ```
  Generate hashes with:
  ```bash
  podman run --rm ghcr.io/fearjet44/bot-relay-mcp:0.2.0 node scripts/hash-token.mjs planner
  ```

After saving `.env`, open **Apps → Bot Relay MCP → Restart** in MODC.

---

## 5. Migrating from an existing standalone compose stack

If you already run a standalone `bot-relay` stack with the named volume `bot-relay_relay-data`, copy the database before switching over:

1. Create a consistent SQLite snapshot from the running container:
   ```bash
   podman compose exec relay node --disable-warning=ExperimentalWarning scripts/backup.mjs
   ```
2. Copy the snapshot out of `/data/backups/` and place it at:
   ```bash
   ~/.local/share/omarchy-server/omarchyd/apps/installed/bot-relay-mcp/data/relay.db
   ```
   (Remove any stale `relay.db-wal` / `relay.db-shm` files if present.)
3. Copy your existing `BOTS=...` hashes into `~/.local/share/omarchy-server/omarchyd/apps/installed/bot-relay-mcp/.env` and restart the MODC app so existing bot tokens keep working.

---

## 6. Updating to a new version

1. Bump `"version"` in `package.json`, `SERVER_VERSION` in `src/mcp.ts`, `version:` in `bot-relay-mcp/omarchy-app.yml`, and the `ghcr.io/fearjet44/bot-relay-mcp:<version>` tag in `bot-relay-mcp/docker-compose.yml` (and root `docker-compose.yml`) together.
2. Push to `main` and wait for the **container** workflow to finish publishing the new image tag.
3. In MODC, open **App Store → Check for new apps** and update **Bot Relay MCP**. Your SQLite database (`data/relay.db`) and `.env` file are preserved.
