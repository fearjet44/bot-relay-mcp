import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { sha256 } from "../src/auth.ts";
import { openDatabase } from "../src/db.ts";
import { RelayStore } from "../src/store.ts";
import { ADMIN_TOKEN, bearer, startSplitServer } from "./helpers.ts";

describe("Admin API, Web UI, MODC gateway auth, and split-port isolation", () => {
  it("isolates admin routes onto ADMIN_PORT and supports MODC x-omarchy-gateway + Bearer + cookie auth", async () => {
    const gatewayKey = "omarchy-gateway-secret-1234";
    const s = await startSplitServer({
      ADMIN_TOKEN_SHA256: sha256(ADMIN_TOKEN).toString("hex"),
      ADMIN_GATEWAY_KEY: gatewayKey,
      WEBHOOK_ALLOW_LOOPBACK: "true",
    });

    // Mock local webhook receiver for test ping
    const received: { headers: Record<string, string | string[] | undefined>; body: unknown }[] = [];
    const hookServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        received.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString()) });
        res.writeHead(200).end();
      });
    });
    await new Promise<void>((r) => hookServer.listen(0, "127.0.0.1", r));
    const hookPort = (hookServer.address() as AddressInfo).port;

    try {
      // Bot port does NOT expose admin API or UI
      assert.equal((await fetch(`${s.botUrl}/api/admin/overview`, { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } })).status, 404);
      assert.equal((await fetch(`${s.botUrl}/`)).status, 404);

      // Admin port does NOT expose /mcp or /register
      assert.equal((await fetch(`${s.adminUrl}/mcp`, { method: "POST" })).status, 404);
      assert.equal((await fetch(`${s.adminUrl}/register`, { method: "POST" })).status, 404);

      // Admin port rejects missing auth and rejects bot bearer tokens
      assert.equal((await fetch(`${s.adminUrl}/api/admin/overview`)).status, 401);
      assert.equal((await fetch(`${s.adminUrl}/api/admin/overview`, { headers: bearer("chief-of-staff") })).status, 401);

      // MODC gateway header works seamlessly without login
      const viaGateway = await fetch(`${s.adminUrl}/api/admin/overview`, {
        headers: { "x-omarchy-gateway": gatewayKey },
      });
      assert.equal(viaGateway.status, 200);
      const gwData = (await viaGateway.json()) as { server: { auth_method: string; split_port: boolean } };
      assert.equal(gwData.server.auth_method, "gateway");
      assert.equal(gwData.server.split_port, true);

      // Wrong gateway key fails
      assert.equal(
        (await fetch(`${s.adminUrl}/api/admin/overview`, { headers: { "x-omarchy-gateway": "wrong-key" } })).status,
        401,
      );

      // HTML login form sets HttpOnly session cookie, and cookie mutations enforce X-Requested-With CSRF check
      const loginRes = await fetch(`${s.adminUrl}/login`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `password=${encodeURIComponent(ADMIN_TOKEN)}`,
        redirect: "manual",
      });
      assert.equal(loginRes.status, 302);
      const cookie = loginRes.headers.get("set-cookie")?.split(";")[0];
      assert.ok(cookie?.startsWith("bot_relay_admin="));

      const uiPage = await fetch(`${s.adminUrl}/`, { headers: { Cookie: cookie! } });
      assert.equal(uiPage.status, 200);
      assert.match(await uiPage.text(), /BotComms/);

      // Cookie POST without X-Requested-With is blocked (CSRF)
      const csrfBlocked = await fetch(`${s.adminUrl}/api/admin/invites`, {
        method: "POST",
        headers: { Cookie: cookie!, "Content-Type": "application/json" },
        body: JSON.stringify({ bot_id: "csrf-test" }),
      });
      assert.equal(csrfBlocked.status, 403);

      // Cookie POST with X-Requested-With succeeds
      const invRes = await fetch(`${s.adminUrl}/api/admin/invites`, {
        method: "POST",
        headers: { Cookie: cookie!, "Content-Type": "application/json", "X-Requested-With": "botcomms-ui" },
        body: JSON.stringify({ bot_id: "new-lan-bot", label: "LAN test" }),
      });
      assert.equal(invRes.status, 201);
      const inv = (await invRes.json()) as { code: string; curl_example: string; bot_prompt: string };
      assert.match(inv.code, /^join_/);
      assert.ok(inv.curl_example.includes("/register"));
      assert.ok(inv.bot_prompt.includes(inv.code));

      // Create bot via Admin API, configure webhook, test webhook, verify encryption at rest
      const createRes = await fetch(`${s.adminUrl}/api/admin/bots`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ id: "hook-bot" }),
      });
      assert.equal(createRes.status, 201);

      const secret = "super-secret-webhook-key-999";
      const whRes = await fetch(`${s.adminUrl}/api/admin/bots/hook-bot/webhook`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ url: `http://127.0.0.1:${hookPort}/test`, secret }),
      });
      assert.equal(whRes.status, 200);

      const testRes = await fetch(`${s.adminUrl}/api/admin/bots/hook-bot/webhook/test`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      assert.equal(testRes.status, 200);
      const testJson = (await testRes.json()) as { ok: boolean; detail: string };
      assert.equal(testJson.ok, true);
      assert.equal(testJson.detail, "http_200");
      assert.equal(received.length, 1);
      assert.equal(received[0]!.headers["x-relay-event"], "relay.test");
      assert.match(String(received[0]!.headers["x-relay-signature-256"] ?? ""), /^sha256=[0-9a-f]{64}$/);

      // Ensure plaintext webhook secret is encrypted at rest (never in SQLite files)
      s.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      for (const file of readdirSync(s.dir)) {
        if (file === ".relay.key") continue;
        assert.ok(!readFileSync(join(s.dir, file)).toString("latin1").includes(secret), `secret found in ${file}`);
      }

      // Revoke & restore bot
      assert.equal(
        (await fetch(`${s.adminUrl}/api/admin/bots/hook-bot/revoke`, { method: "POST", headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } })).status,
        200,
      );
      const restoreRes = await fetch(`${s.adminUrl}/api/admin/bots/hook-bot/restore`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      assert.equal(restoreRes.status, 200);
      assert.match(((await restoreRes.json()) as { token: string }).token, /^relay_/);
    } finally {
      hookServer.closeAllConnections();
      await new Promise<void>((r) => hookServer.close(() => r()));
      await s.close();
    }
  });

  it("migrates a v1 SQLite database cleanly to v5 without losing existing messages or audit log", () => {
    const dir = mkdtempSync(join(tmpdir(), "bot-relay-migrate-"));
    const dbPath = join(dir, "relay.db");
    try {
      // Simulate a v1 database
      const v1 = new DatabaseSync(dbPath);
      v1.exec(`
        CREATE TABLE threads (id TEXT PRIMARY KEY, subject TEXT, participant_a TEXT NOT NULL, participant_b TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, last_message_at TEXT NOT NULL);
        CREATE TABLE messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, thread_id TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL, subject TEXT, body TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE receipts (message_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, read_at TEXT, acked_at TEXT);
        CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, bot_id TEXT, tool TEXT NOT NULL, message_ids TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL, detail TEXT);
        INSERT INTO threads VALUES ('thr_1', 'Hi', 'a', 'b', 'a', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        INSERT INTO messages (id, thread_id, sender, recipient, subject, body, created_at) VALUES ('msg_1', 'thr_1', 'a', 'b', 'Hi', 'hello', '2026-01-01T00:00:00Z');
        INSERT INTO receipts VALUES ('msg_1', 'b', NULL, NULL);
        INSERT INTO audit_log (ts, bot_id, tool, message_ids, status) VALUES ('2026-01-01T00:00:00Z', 'a', 'post_message', '["msg_1"]', 'ok');
        PRAGMA user_version = 1;
      `);
      v1.close();

      const upgraded = openDatabase(dbPath);
      try {
        const ver = upgraded.prepare("PRAGMA user_version").get() as { user_version: number };
        assert.equal(ver.user_version, 8);
        const msg = upgraded.prepare("SELECT body FROM messages WHERE id = 'msg_1'").get() as { body: string };
        assert.equal(msg.body, "hello");
        // v2 + v3 + v4 + v5 tables & columns exist
        assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='bots'").get());
        assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='invite_codes'").get());
        assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='recovery_codes'").get());
        assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='thread_participants'").get());
        const botCols = upgraded.prepare("PRAGMA table_info(bots)").all() as { name: string }[];
        assert.ok(botCols.some((c) => c.name === "webhook_consecutive_failures"));
        const threadCols = upgraded.prepare("PRAGMA table_info(threads)").all() as { name: string }[];
        assert.ok(!threadCols.some((c) => c.name === "participant_a" || c.name === "participant_b"));
        const msgCols = upgraded.prepare("PRAGMA table_info(messages)").all() as { name: string }[];
        assert.ok(!msgCols.some((c) => c.name === "recipient"));
        const receiptCols = upgraded.prepare("PRAGMA table_info(receipts)").all() as { name: string; pk: number }[];
        assert.ok(receiptCols.some((c) => c.name === "bounced_at"));
        assert.ok(receiptCols.some((c) => c.name === "message_id" && c.pk > 0));
        assert.ok(receiptCols.some((c) => c.name === "bot_id" && c.pk > 0));
        const parts = upgraded
          .prepare("SELECT participant_id FROM thread_participants WHERE thread_id = 'thr_1' ORDER BY participant_id ASC")
          .all() as { participant_id: string }[];
        assert.deepEqual(
          parts.map((p) => p.participant_id),
          ["a", "b"],
        );
        const rcpt = upgraded.prepare("SELECT bot_id FROM receipts WHERE message_id = 'msg_1'").get() as { bot_id: string };
        assert.equal(rcpt.bot_id, "b");
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates a v2 SQLite database cleanly to v5 without losing existing bots, tokens, messages, or audit log", () => {
    const dir = mkdtempSync(join(tmpdir(), "bot-relay-migrate-v2-"));
    const dbPath = join(dir, "relay.db");
    try {
      const v2 = new DatabaseSync(dbPath);
      v2.exec(`
        CREATE TABLE threads (id TEXT PRIMARY KEY, subject TEXT, participant_a TEXT NOT NULL, participant_b TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, last_message_at TEXT NOT NULL);
        CREATE TABLE messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, thread_id TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL, subject TEXT, body TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE receipts (message_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, read_at TEXT, acked_at TEXT);
        CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, bot_id TEXT, tool TEXT NOT NULL, message_ids TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL, detail TEXT);
        CREATE TABLE bots (id TEXT PRIMARY KEY, display_name TEXT, created_at TEXT NOT NULL, last_seen_at TEXT, revoked_at TEXT, webhook_url TEXT, webhook_secret_enc TEXT, webhook_enabled INTEGER NOT NULL DEFAULT 1, webhook_last_status TEXT, webhook_last_at TEXT);
        CREATE TABLE bot_tokens (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, token_hash TEXT NOT NULL UNIQUE, label TEXT, created_at TEXT NOT NULL, revoked_at TEXT, last_used_at TEXT);
        CREATE TABLE invite_codes (id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, code_prefix TEXT NOT NULL, bot_id TEXT, label TEXT, max_uses INTEGER NOT NULL DEFAULT 1, uses INTEGER NOT NULL DEFAULT 0, expires_at TEXT, created_at TEXT NOT NULL, revoked_at TEXT, last_used_at TEXT);
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO bots (id, display_name, created_at) VALUES ('bot-v2', 'Legacy Bot', '2026-01-01T00:00:00Z');
        INSERT INTO bot_tokens (id, bot_id, token_hash, label, created_at) VALUES ('tok_v2', 'bot-v2', '${sha256("relay_v2-legacy-token").toString("hex")}', 'legacy', '2026-01-01T00:00:00Z');
        INSERT INTO threads VALUES ('thr_v2', 'Subject', 'bot-v2', 'peer', 'bot-v2', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        INSERT INTO messages (id, thread_id, sender, recipient, subject, body, created_at) VALUES ('msg_v2', 'thr_v2', 'bot-v2', 'peer', 'Subject', 'still here', '2026-01-01T00:00:00Z');
        INSERT INTO receipts VALUES ('msg_v2', 'peer', NULL, NULL);
        INSERT INTO audit_log (ts, bot_id, tool, message_ids, status) VALUES ('2026-01-01T00:00:00Z', 'bot-v2', 'post_message', '["msg_v2"]', 'ok');
        PRAGMA user_version = 2;
      `);
      v2.close();

      const upgraded = openDatabase(dbPath);
      try {
        const ver = upgraded.prepare("PRAGMA user_version").get() as { user_version: number };
        assert.equal(ver.user_version, 8);
        const tokenCols = upgraded.prepare("PRAGMA table_info(bot_tokens)").all() as { name: string }[];
        assert.ok(tokenCols.some((c) => c.name === "expires_at"), "bot_tokens.expires_at column should be added");
        const botCols = upgraded.prepare("PRAGMA table_info(bots)").all() as { name: string }[];
        assert.ok(botCols.some((c) => c.name === "webhook_consecutive_failures"));
        const receiptCols = upgraded.prepare("PRAGMA table_info(receipts)").all() as { name: string; pk: number }[];
        assert.ok(receiptCols.some((c) => c.name === "bounced_at"));
        assert.ok(receiptCols.some((c) => c.name === "bot_id" && c.pk > 0));
        assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='recovery_codes'").get());
        const tok = upgraded.prepare("SELECT id, expires_at FROM bot_tokens WHERE id = 'tok_v2'").get() as {
          id: string;
          expires_at: string | null;
        };
        assert.equal(tok.id, "tok_v2");
        assert.equal(tok.expires_at, null);
        const msg = upgraded.prepare("SELECT body FROM messages WHERE id = 'msg_v2'").get() as { body: string };
        assert.equal(msg.body, "still here");
        const audit = upgraded.prepare("SELECT tool FROM audit_log WHERE bot_id = 'bot-v2'").get() as { tool: string };
        assert.equal(audit.tool, "post_message");
        const parts = upgraded
          .prepare("SELECT participant_id FROM thread_participants WHERE thread_id = 'thr_v2' ORDER BY participant_id ASC")
          .all() as { participant_id: string }[];
        assert.deepEqual(
          parts.map((p) => p.participant_id),
          ["bot-v2", "peer"],
        );
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates a v3 SQLite database cleanly to v5 without losing existing bots, tokens, recovery codes, or messages", () => {
    const dir = mkdtempSync(join(tmpdir(), "bot-relay-migrate-v3-"));
    const dbPath = join(dir, "relay.db");
    try {
      const v3 = new DatabaseSync(dbPath);
      v3.exec(`
        CREATE TABLE threads (id TEXT PRIMARY KEY, subject TEXT, participant_a TEXT NOT NULL, participant_b TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, last_message_at TEXT NOT NULL);
        CREATE TABLE messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, thread_id TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL, subject TEXT, body TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE receipts (message_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, read_at TEXT, acked_at TEXT);
        CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, bot_id TEXT, tool TEXT NOT NULL, message_ids TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL, detail TEXT);
        CREATE TABLE bots (id TEXT PRIMARY KEY, display_name TEXT, created_at TEXT NOT NULL, last_seen_at TEXT, revoked_at TEXT, webhook_url TEXT, webhook_secret_enc TEXT, webhook_enabled INTEGER NOT NULL DEFAULT 1, webhook_last_status TEXT, webhook_last_at TEXT);
        CREATE TABLE bot_tokens (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, token_hash TEXT NOT NULL UNIQUE, label TEXT, created_at TEXT NOT NULL, expires_at TEXT, revoked_at TEXT, last_used_at TEXT);
        CREATE TABLE recovery_codes (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, code_hash TEXT NOT NULL UNIQUE, code_prefix TEXT NOT NULL, created_at TEXT NOT NULL, used_at TEXT, revoked_at TEXT);
        CREATE TABLE invite_codes (id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, code_prefix TEXT NOT NULL, bot_id TEXT, label TEXT, max_uses INTEGER NOT NULL DEFAULT 1, uses INTEGER NOT NULL DEFAULT 0, expires_at TEXT, created_at TEXT NOT NULL, revoked_at TEXT, last_used_at TEXT);
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO bots (id, display_name, created_at) VALUES ('bot-v3', 'V3 Bot', '2026-01-01T00:00:00Z');
        INSERT INTO bot_tokens (id, bot_id, token_hash, label, created_at, expires_at) VALUES ('tok_v3', 'bot-v3', '${sha256("relay_v3-legacy-token").toString("hex")}', 'legacy', '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z');
        INSERT INTO recovery_codes (id, bot_id, code_hash, code_prefix, created_at) VALUES ('rc_v3', 'bot-v3', '${sha256("rec_v3-code").toString("hex")}', 'rec_v3-c', '2026-01-01T00:00:00Z');
        INSERT INTO threads VALUES ('thr_v3', 'Subject', 'bot-v3', 'peer', 'bot-v3', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        INSERT INTO messages (id, thread_id, sender, recipient, subject, body, created_at) VALUES ('msg_v3', 'thr_v3', 'bot-v3', 'peer', 'Subject', 'v3 payload', '2026-01-01T00:00:00Z');
        INSERT INTO receipts VALUES ('msg_v3', 'peer', NULL, NULL);
        INSERT INTO audit_log (ts, bot_id, tool, message_ids, status) VALUES ('2026-01-01T00:00:00Z', 'bot-v3', 'post_message', '["msg_v3"]', 'ok');
        PRAGMA user_version = 3;
      `);
      v3.close();

      const upgraded = openDatabase(dbPath);
      try {
        const ver = upgraded.prepare("PRAGMA user_version").get() as { user_version: number };
        assert.equal(ver.user_version, 8);
        const botCols = upgraded.prepare("PRAGMA table_info(bots)").all() as { name: string }[];
        assert.ok(botCols.some((c) => c.name === "webhook_consecutive_failures"));
        const receiptCols = upgraded.prepare("PRAGMA table_info(receipts)").all() as { name: string; pk: number }[];
        assert.ok(receiptCols.some((c) => c.name === "bounced_at"));
        assert.ok(receiptCols.some((c) => c.name === "bot_id" && c.pk > 0));

        const bot = upgraded.prepare("SELECT webhook_consecutive_failures FROM bots WHERE id = 'bot-v3'").get() as {
          webhook_consecutive_failures: number;
        };
        assert.equal(bot.webhook_consecutive_failures, 0);
        const tok = upgraded.prepare("SELECT expires_at FROM bot_tokens WHERE id = 'tok_v3'").get() as {
          expires_at: string | null;
        };
        assert.equal(tok.expires_at, "2026-02-01T00:00:00Z");
        const rc = upgraded.prepare("SELECT id FROM recovery_codes WHERE id = 'rc_v3'").get() as { id: string };
        assert.equal(rc.id, "rc_v3");
        const rcpt = upgraded.prepare("SELECT bot_id, bounced_at FROM receipts WHERE message_id = 'msg_v3'").get() as {
          bot_id: string;
          bounced_at: string | null;
        };
        assert.equal(rcpt.bot_id, "peer");
        assert.equal(rcpt.bounced_at, null);
        const msg = upgraded.prepare("SELECT body FROM messages WHERE id = 'msg_v3'").get() as { body: string };
        assert.equal(msg.body, "v3 payload");
        const audit = upgraded.prepare("SELECT tool FROM audit_log WHERE bot_id = 'bot-v3'").get() as { tool: string };
        assert.equal(audit.tool, "post_message");
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates a v4 SQLite database to v5 preserving 1:1 threads, receipts, bounced_at, and supporting group threads", () => {
    const dir = mkdtempSync(join(tmpdir(), "bot-relay-migrate-v4-"));
    const dbPath = join(dir, "relay.db");
    try {
      const v4 = new DatabaseSync(dbPath);
      v4.exec(`
        CREATE TABLE threads (id TEXT PRIMARY KEY, subject TEXT, participant_a TEXT NOT NULL, participant_b TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, last_message_at TEXT NOT NULL);
        CREATE INDEX threads_a ON threads(participant_a, last_message_at);
        CREATE INDEX threads_b ON threads(participant_b, last_message_at);
        CREATE TABLE messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, thread_id TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL, subject TEXT, body TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE INDEX messages_recipient ON messages(recipient, seq);
        CREATE TABLE receipts (message_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, read_at TEXT, acked_at TEXT, bounced_at TEXT);
        CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, bot_id TEXT, tool TEXT NOT NULL, message_ids TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL, detail TEXT);
        CREATE TABLE bots (id TEXT PRIMARY KEY, display_name TEXT, created_at TEXT NOT NULL, last_seen_at TEXT, revoked_at TEXT, webhook_url TEXT, webhook_secret_enc TEXT, webhook_enabled INTEGER NOT NULL DEFAULT 1, webhook_last_status TEXT, webhook_last_at TEXT, webhook_consecutive_failures INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE bot_tokens (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, token_hash TEXT NOT NULL UNIQUE, label TEXT, created_at TEXT NOT NULL, expires_at TEXT, revoked_at TEXT, last_used_at TEXT);
        CREATE TABLE recovery_codes (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, code_hash TEXT NOT NULL UNIQUE, code_prefix TEXT NOT NULL, created_at TEXT NOT NULL, used_at TEXT, revoked_at TEXT);
        CREATE TABLE invite_codes (id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, code_prefix TEXT NOT NULL, bot_id TEXT, label TEXT, max_uses INTEGER NOT NULL DEFAULT 1, uses INTEGER NOT NULL DEFAULT 0, expires_at TEXT, created_at TEXT NOT NULL, revoked_at TEXT, last_used_at TEXT);
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO bots (id, display_name, created_at) VALUES ('bot-a', 'Bot A', '2026-01-01T00:00:00Z');
        INSERT INTO bots (id, display_name, created_at) VALUES ('bot-b', 'Bot B', '2026-01-01T00:00:00Z');
        INSERT INTO bots (id, display_name, created_at) VALUES ('bot-c', 'Bot C', '2026-01-01T00:00:00Z');
        INSERT INTO threads VALUES ('thr_v4_1', 'One-to-One', 'bot-a', 'bot-b', 'bot-a', '2026-01-01T00:00:00Z', '2026-01-01T00:02:00Z');
        INSERT INTO messages (id, thread_id, sender, recipient, subject, body, created_at) VALUES ('msg_v4_1', 'thr_v4_1', 'bot-a', 'bot-b', 'One-to-One', 'acked message', '2026-01-01T00:00:00Z');
        INSERT INTO receipts VALUES ('msg_v4_1', 'bot-b', '2026-01-01T00:01:00Z', '2026-01-01T00:01:30Z', NULL);
        INSERT INTO messages (id, thread_id, sender, recipient, subject, body, created_at) VALUES ('msg_v4_2', 'thr_v4_1', 'bot-a', 'bot-b', NULL, 'unread message', '2026-01-01T00:02:00Z');
        INSERT INTO receipts VALUES ('msg_v4_2', 'bot-b', NULL, NULL, NULL);
        INSERT INTO threads VALUES ('thr_v4_bounced', 'Bounced', 'bot-a', 'deleted-bot', 'bot-a', '2026-01-01T00:03:00Z', '2026-01-01T00:04:00Z');
        INSERT INTO messages (id, thread_id, sender, recipient, subject, body, created_at) VALUES ('msg_v4_3', 'thr_v4_bounced', 'bot-a', 'deleted-bot', 'Bounced', 'missed', '2026-01-01T00:03:00Z');
        INSERT INTO receipts VALUES ('msg_v4_3', 'deleted-bot', NULL, NULL, '2026-01-01T00:04:00Z');
        INSERT INTO messages (id, thread_id, sender, recipient, subject, body, created_at) VALUES ('msg_v4_bounce', 'thr_v4_bounced', 'relay', 'bot-a', 'Undeliverable: Bounced', 'bounced notice', '2026-01-01T00:04:00Z');
        INSERT INTO receipts VALUES ('msg_v4_bounce', 'bot-a', NULL, NULL, NULL);
        PRAGMA user_version = 4;
      `);
      v4.close();

      const upgraded = openDatabase(dbPath);
      try {
        const ver = upgraded.prepare("PRAGMA user_version").get() as { user_version: number };
        assert.equal(ver.user_version, 8);

        const store = new RelayStore(upgraded, [], { maxBodyBytes: 65536, maxSubjectChars: 200 });

        // Migrated 1:1 threads expose both peer and participants; relay is NOT added as a thread participant
        const threadsB = store.listThreads("bot-b", {});
        assert.equal(threadsB.threads.length, 1);
        assert.equal(threadsB.threads[0]!.thread_id, "thr_v4_1");
        assert.equal(threadsB.threads[0]!.peer, "bot-a");
        assert.deepEqual(threadsB.threads[0]!.participants, ["bot-a", "bot-b"]);
        assert.equal(threadsB.threads[0]!.message_count, 2);
        assert.equal(threadsB.threads[0]!.unread_count, 1);

        const bouncedParts = upgraded
          .prepare("SELECT participant_id FROM thread_participants WHERE thread_id = 'thr_v4_bounced' ORDER BY participant_id ASC")
          .all() as { participant_id: string }[];
        assert.deepEqual(
          bouncedParts.map((p) => p.participant_id),
          ["bot-a", "deleted-bot"],
        );

        // Migrated receipts preserve read_at, acked_at, and bounced_at
        const hist = store.readMessages("bot-a", { unread_only: false, thread_id: "thr_v4_1" });
        assert.equal(hist.messages.length, 2);
        assert.equal(hist.messages[0]!.read_at, "2026-01-01T00:01:00Z");
        assert.equal(hist.messages[0]!.acked_at, "2026-01-01T00:01:30Z");
        assert.deepEqual(hist.messages[0]!.recipients, ["bot-b"]);

        const bouncedHist = store.readMessages("bot-a", { unread_only: false, thread_id: "thr_v4_bounced" });
        assert.equal(bouncedHist.messages[0]!.bounced_at, "2026-01-01T00:04:00Z");

        // Replying in a migrated 1:1 thread works both with explicit `to` and with `to` omitted
        const r1 = store.postMessage("bot-b", { to: "bot-a", thread_id: "thr_v4_1", body: "explicit reply" });
        assert.deepEqual(r1.recipients, ["bot-a"]);
        const r2 = store.postMessage("bot-a", { thread_id: "thr_v4_1", body: "implicit reply" });
        assert.deepEqual(r2.recipients, ["bot-b"]);

        // Creating a new 3-way group thread works on the migrated DB
        const grp = store.postMessage("bot-a", { to: ["bot-b", "bot-c"], subject: "Group", body: "hello both" });
        assert.deepEqual(grp.recipients, ["bot-b", "bot-c"]);
        const threadsC = store.listThreads("bot-c", {});
        assert.equal(threadsC.threads[0]!.peer, null);
        assert.deepEqual(threadsC.threads[0]!.participants, ["bot-a", "bot-b", "bot-c"]);
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates a v5 SQLite database cleanly to v6 with verified_human_json and approvals table", () => {
    const dir = mkdtempSync(join(tmpdir(), "bot-relay-migrate-v5-"));
    const dbPath = join(dir, "relay.db");
    try {
      const v5 = new DatabaseSync(dbPath);
      v5.exec(`
        CREATE TABLE threads (id TEXT PRIMARY KEY, subject TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL, last_message_at TEXT NOT NULL);
        CREATE TABLE thread_participants (thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, participant_id TEXT NOT NULL, joined_at TEXT NOT NULL, PRIMARY KEY (thread_id, participant_id));
        CREATE TABLE messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, thread_id TEXT NOT NULL REFERENCES threads(id), sender TEXT NOT NULL, subject TEXT, body TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE receipts (message_id TEXT NOT NULL REFERENCES messages(id), bot_id TEXT NOT NULL, read_at TEXT, acked_at TEXT, bounced_at TEXT, PRIMARY KEY (message_id, bot_id));
        CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, bot_id TEXT, tool TEXT NOT NULL, message_ids TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL, detail TEXT);
        CREATE TABLE bots (id TEXT PRIMARY KEY, display_name TEXT, created_at TEXT NOT NULL, last_seen_at TEXT, revoked_at TEXT, webhook_url TEXT, webhook_secret_enc TEXT, webhook_enabled INTEGER NOT NULL DEFAULT 1, webhook_last_status TEXT, webhook_last_at TEXT, webhook_consecutive_failures INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE bot_tokens (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, token_hash TEXT NOT NULL UNIQUE, label TEXT, created_at TEXT NOT NULL, expires_at TEXT, revoked_at TEXT, last_used_at TEXT);
        CREATE TABLE recovery_codes (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, code_hash TEXT NOT NULL UNIQUE, code_prefix TEXT NOT NULL, created_at TEXT NOT NULL, used_at TEXT, revoked_at TEXT);
        CREATE TABLE invite_codes (id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, code_prefix TEXT NOT NULL, bot_id TEXT, label TEXT, max_uses INTEGER NOT NULL DEFAULT 1, uses INTEGER NOT NULL DEFAULT 0, expires_at TEXT, created_at TEXT NOT NULL, revoked_at TEXT, last_used_at TEXT);
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO bots (id, display_name, created_at) VALUES ('bot-a', 'Bot A', '2026-01-01T00:00:00Z');
        INSERT INTO threads VALUES ('thr_v5', 'Migrated v5', 'bot-a', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        INSERT INTO thread_participants VALUES ('thr_v5', 'bot-a', '2026-01-01T00:00:00Z');
        INSERT INTO thread_participants VALUES ('thr_v5', 'justin', '2026-01-01T00:00:00Z');
        INSERT INTO messages (id, thread_id, sender, subject, body, created_at) VALUES ('msg_v5_1', 'thr_v5', 'bot-a', 'Migrated v5', 'Can I deploy?', '2026-01-01T00:00:00Z');
        INSERT INTO receipts VALUES ('msg_v5_1', 'justin', NULL, NULL, NULL);
        PRAGMA user_version = 5;
      `);
      v5.close();

      const upgraded = openDatabase(dbPath);
      try {
        const ver = upgraded.prepare("PRAGMA user_version").get() as { user_version: number };
        assert.equal(ver.user_version, 8);
        assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='approvals'").get());

        const store = new RelayStore(upgraded, [], { maxBodyBytes: 65536, maxSubjectChars: 200 }, {
          humanSeat: { id: "justin", displayName: "Justin" },
        });
        const before = store.readMessages("justin", { unread_only: false, thread_id: "thr_v5" });
        assert.equal(before.messages.length, 1);
        assert.equal(before.messages[0]!.verified_human, null);

        const approved = store.createHumanApproval("justin", {
          message_id: "msg_v5_1",
          request_id: "req-v5-migrated",
          note: "Ship it",
          verified_identity: { identity: "justin@example.com", via: "cloudflare-access" },
        });
        assert.equal(approved.approval.target_message_id, "msg_v5_1");
        assert.equal(approved.approval.verified_human.via, "cloudflare-access");

        const botInbox = store.readMessages("bot-a", { thread_id: "thr_v5" });
        assert.equal(botInbox.messages.length, 1);
        assert.equal(botInbox.messages[0]!.verified_human?.identity, "justin@example.com");
        assert.equal(botInbox.messages[0]!.approval?.request_id, "req-v5-migrated");
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates a v6 SQLite database cleanly to v7 with delivered_at column and historical backfill", () => {
    const dir = mkdtempSync(join(tmpdir(), "bot-relay-migrate-v6-"));
    const dbPath = join(dir, "relay.db");
    try {
      const v6 = new DatabaseSync(dbPath);
      v6.exec(`
        CREATE TABLE threads (id TEXT PRIMARY KEY, subject TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL, last_message_at TEXT NOT NULL);
        CREATE TABLE thread_participants (thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, participant_id TEXT NOT NULL, joined_at TEXT NOT NULL, PRIMARY KEY (thread_id, participant_id));
        CREATE TABLE messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, thread_id TEXT NOT NULL REFERENCES threads(id), sender TEXT NOT NULL, subject TEXT, body TEXT NOT NULL, verified_human_json TEXT, created_at TEXT NOT NULL);
        CREATE TABLE approvals (id TEXT PRIMARY KEY, target_message_id TEXT NOT NULL REFERENCES messages(id), thread_id TEXT NOT NULL REFERENCES threads(id), request_id TEXT, approval_message_id TEXT NOT NULL UNIQUE REFERENCES messages(id), approver_seat_id TEXT NOT NULL, note TEXT, verified_human_json TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE receipts (message_id TEXT NOT NULL REFERENCES messages(id), bot_id TEXT NOT NULL, read_at TEXT, acked_at TEXT, bounced_at TEXT, PRIMARY KEY (message_id, bot_id));
        CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, bot_id TEXT, tool TEXT NOT NULL, message_ids TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL, detail TEXT);
        CREATE TABLE bots (id TEXT PRIMARY KEY, display_name TEXT, created_at TEXT NOT NULL, last_seen_at TEXT, revoked_at TEXT, webhook_url TEXT, webhook_secret_enc TEXT, webhook_enabled INTEGER NOT NULL DEFAULT 1, webhook_last_status TEXT, webhook_last_at TEXT, webhook_consecutive_failures INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE bot_tokens (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, token_hash TEXT NOT NULL UNIQUE, label TEXT, created_at TEXT NOT NULL, expires_at TEXT, revoked_at TEXT, last_used_at TEXT);
        CREATE TABLE recovery_codes (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, code_hash TEXT NOT NULL UNIQUE, code_prefix TEXT NOT NULL, created_at TEXT NOT NULL, used_at TEXT, revoked_at TEXT);
        CREATE TABLE invite_codes (id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, code_prefix TEXT NOT NULL, bot_id TEXT, label TEXT, max_uses INTEGER NOT NULL DEFAULT 1, uses INTEGER NOT NULL DEFAULT 0, expires_at TEXT, created_at TEXT NOT NULL, revoked_at TEXT, last_used_at TEXT);
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO bots (id, display_name, created_at) VALUES ('bot-a', 'Bot A', '2026-01-01T00:00:00Z');
        INSERT INTO bots (id, display_name, created_at) VALUES ('bot-b', 'Bot B', '2026-01-01T00:00:00Z');
        INSERT INTO threads VALUES ('thr_v6', 'Migrated v6', 'bot-a', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        INSERT INTO thread_participants VALUES ('thr_v6', 'bot-a', '2026-01-01T00:00:00Z');
        INSERT INTO thread_participants VALUES ('thr_v6', 'bot-b', '2026-01-01T00:00:00Z');
        INSERT INTO messages (id, thread_id, sender, subject, body, created_at) VALUES ('msg_read', 'thr_v6', 'bot-a', NULL, 'read msg', '2026-01-01T00:01:00Z');
        INSERT INTO messages (id, thread_id, sender, subject, body, created_at) VALUES ('msg_acked_only', 'thr_v6', 'bot-a', NULL, 'acked msg', '2026-01-01T00:02:00Z');
        INSERT INTO messages (id, thread_id, sender, subject, body, created_at) VALUES ('msg_unread', 'thr_v6', 'bot-a', NULL, 'unread msg', '2026-01-01T00:03:00Z');
        INSERT INTO messages (id, thread_id, sender, subject, body, created_at) VALUES ('msg_bounced', 'thr_v6', 'bot-a', NULL, 'bounced msg', '2026-01-01T00:04:00Z');
        INSERT INTO receipts VALUES ('msg_read', 'bot-b', '2026-01-01T00:01:30Z', NULL, NULL);
        INSERT INTO receipts VALUES ('msg_acked_only', 'bot-b', NULL, '2026-01-01T00:02:30Z', NULL);
        INSERT INTO receipts VALUES ('msg_unread', 'bot-b', NULL, NULL, NULL);
        INSERT INTO receipts VALUES ('msg_bounced', 'bot-b', NULL, NULL, '2026-01-01T00:04:30Z');
        PRAGMA user_version = 6;
      `);
      v6.close();

      const upgraded = openDatabase(dbPath);
      try {
        const ver = upgraded.prepare("PRAGMA user_version").get() as { user_version: number };
        assert.equal(ver.user_version, 8);
        const receiptCols = upgraded.prepare("PRAGMA table_info(receipts)").all() as { name: string }[];
        assert.ok(receiptCols.some((c) => c.name === "delivered_at"));

        const store = new RelayStore(upgraded, [], { maxBodyBytes: 65536, maxSubjectChars: 200 });
        const status = store.getMessageStatus("bot-a", ["msg_read", "msg_acked_only", "msg_unread", "msg_bounced"]);
        assert.equal(status.not_found.length, 0);
        assert.equal(status.messages[0]!.delivered_at, "2026-01-01T00:01:30Z");
        assert.equal(status.messages[1]!.delivered_at, "2026-01-01T00:02:30Z");
        assert.equal(status.messages[2]!.delivered_at, null);
        assert.equal(status.messages[3]!.delivered_at, null);
        assert.equal(status.messages[3]!.bounced_at, "2026-01-01T00:04:30Z");
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates a v7 SQLite database cleanly to v8 with attachments table", () => {
    const dir = mkdtempSync(join(tmpdir(), "bot-relay-migrate-v7-"));
    const dbPath = join(dir, "relay.db");
    const attachmentsDir = join(dir, "attachments");
    try {
      const v7 = new DatabaseSync(dbPath);
      v7.exec(`
        CREATE TABLE threads (id TEXT PRIMARY KEY, subject TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL, last_message_at TEXT NOT NULL);
        CREATE TABLE thread_participants (thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, participant_id TEXT NOT NULL, joined_at TEXT NOT NULL, PRIMARY KEY (thread_id, participant_id));
        CREATE TABLE messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, thread_id TEXT NOT NULL REFERENCES threads(id), sender TEXT NOT NULL, subject TEXT, body TEXT NOT NULL, verified_human_json TEXT, created_at TEXT NOT NULL);
        CREATE TABLE approvals (id TEXT PRIMARY KEY, target_message_id TEXT NOT NULL REFERENCES messages(id), thread_id TEXT NOT NULL REFERENCES threads(id), request_id TEXT, approval_message_id TEXT NOT NULL UNIQUE REFERENCES messages(id), approver_seat_id TEXT NOT NULL, note TEXT, verified_human_json TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE receipts (message_id TEXT NOT NULL REFERENCES messages(id), bot_id TEXT NOT NULL, delivered_at TEXT, read_at TEXT, acked_at TEXT, bounced_at TEXT, PRIMARY KEY (message_id, bot_id));
        CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, bot_id TEXT, tool TEXT NOT NULL, message_ids TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL, detail TEXT);
        CREATE TABLE bots (id TEXT PRIMARY KEY, display_name TEXT, created_at TEXT NOT NULL, last_seen_at TEXT, revoked_at TEXT, webhook_url TEXT, webhook_secret_enc TEXT, webhook_enabled INTEGER NOT NULL DEFAULT 1, webhook_last_status TEXT, webhook_last_at TEXT, webhook_consecutive_failures INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE bot_tokens (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, token_hash TEXT NOT NULL UNIQUE, label TEXT, created_at TEXT NOT NULL, expires_at TEXT, revoked_at TEXT, last_used_at TEXT);
        CREATE TABLE recovery_codes (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, code_hash TEXT NOT NULL UNIQUE, code_prefix TEXT NOT NULL, created_at TEXT NOT NULL, used_at TEXT, revoked_at TEXT);
        CREATE TABLE invite_codes (id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, code_prefix TEXT NOT NULL, bot_id TEXT, label TEXT, max_uses INTEGER NOT NULL DEFAULT 1, uses INTEGER NOT NULL DEFAULT 0, expires_at TEXT, created_at TEXT NOT NULL, revoked_at TEXT, last_used_at TEXT);
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO bots (id, display_name, created_at) VALUES ('bot-a', 'Bot A', '2026-01-01T00:00:00Z');
        INSERT INTO bots (id, display_name, created_at) VALUES ('bot-b', 'Bot B', '2026-01-01T00:00:00Z');
        PRAGMA user_version = 7;
      `);
      v7.close();

      const upgraded = openDatabase(dbPath);
      try {
        const ver = upgraded.prepare("PRAGMA user_version").get() as { user_version: number };
        assert.equal(ver.user_version, 8);
        assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='attachments'").get());

        const store = new RelayStore(upgraded, [], { maxBodyBytes: 65536, maxSubjectChars: 200 }, { attachmentsDir });
        const posted = store.postMessage("bot-a", {
          to: "bot-b",
          body: "migrated with attachment",
          attachments: [
            {
              filename: "note.txt",
              content_base64: Buffer.from("hello v8").toString("base64"),
              content_type: "text/plain",
            },
          ],
        });
        assert.equal(posted.attachments.length, 1);
        const downloaded = store.readAttachment("bot-b", posted.attachments[0]!.attachment_id);
        assert.equal(downloaded.bytes.toString("utf8"), "hello v8");
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("overrides PUBLIC_URL via Admin settings API across overview, invites, /register, and /me, and stacks endpoints vertically", async () => {
    const gatewayKey = "modc-gw-key-test";
    const s = await startSplitServer({
      PUBLIC_URL: "http://192.168.1.50:8780",
      ADMIN_TOKEN_SHA256: sha256(ADMIN_TOKEN).toString("hex"),
      ADMIN_GATEWAY_KEY: gatewayKey,
    });

    try {
      const gwHeaders = { "x-omarchy-gateway": gatewayKey, "Content-Type": "application/json" };

      // Initially reflects MODC's env PUBLIC_URL (192.168.1.50)
      const initialRes = await fetch(`${s.adminUrl}/api/admin/overview`, { headers: gwHeaders });
      assert.equal(initialRes.status, 200);
      const initial = (await initialRes.json()) as {
        server: {
          public_url: string;
          public_url_override: string | null;
          public_url_source: string;
          default_public_url: string;
          mcp_url: string;
          recover_url: string;
        };
        bots: { id: string; recovery_codes_remaining: number }[];
      };
      assert.equal(initial.server.public_url, "http://192.168.1.50:8780");
      assert.equal(initial.server.public_url_override, null);
      assert.equal(initial.server.public_url_source, "env");
      assert.equal(initial.server.default_public_url, "http://192.168.1.50:8780");
      assert.equal(initial.server.mcp_url, "http://192.168.1.50:8780/mcp");
      assert.equal(initial.server.recover_url, "http://192.168.1.50:8780/recover");
      assert.ok(initial.bots.every((b) => typeof b.recovery_codes_remaining === "number"));

      // Admin UI HTML, CSS & JS include Base URL editor, vertical endpoint stacking, and recovery code UI
      const html = await (await fetch(`${s.adminUrl}/`, { headers: { "x-omarchy-gateway": gatewayKey } })).text();
      assert.match(html, /id="baseurl-form"/);
      assert.match(html, /id="edit-baseurl-btn"/);
      const css = await (await fetch(`${s.adminUrl}/assets/admin.css`)).text();
      assert.match(css, /\.endpoints\s*\{\s*display:\s*flex;\s*flex-direction:\s*column;/);
      const js = await (await fetch(`${s.adminUrl}/assets/admin.js`)).text();
      assert.match(js, /openRecoveryCodesModal/);
      assert.match(js, /Recovery Endpoint/);
      assert.match(js, /openDeleteBotModal/);
      assert.match(js, /No webhook/);
      assert.match(js, /Consecutive failures/);

      // Invalid URLs are rejected without modifying stored setting
      for (const bad of ["not-a-url", "ftp://host:8780", "http://user:pw@host:8780", "http://host:8780?foo=1"]) {
        const badRes = await fetch(`${s.adminUrl}/api/admin/settings/public-url`, {
          method: "PUT",
          headers: gwHeaders,
          body: JSON.stringify({ public_url: bad }),
        });
        assert.equal(badRes.status, 400, `expected 400 for ${bad}`);
      }

      // Set Tailnet MagicDNS URL (trailing slash normalized)
      const setRes = await fetch(`${s.adminUrl}/api/admin/settings/public-url`, {
        method: "PUT",
        headers: gwHeaders,
        body: JSON.stringify({ public_url: "http://omarchy-box.tail1234.ts.net:8780/" }),
      });
      assert.equal(setRes.status, 200);
      const updated = (await setRes.json()) as {
        public_url: string;
        public_url_override: string | null;
        public_url_source: string;
        default_public_url: string;
        mcp_url: string;
        events_url: string;
        register_url: string;
      };
      assert.equal(updated.public_url, "http://omarchy-box.tail1234.ts.net:8780");
      assert.equal(updated.public_url_override, "http://omarchy-box.tail1234.ts.net:8780");
      assert.equal(updated.public_url_source, "db");
      assert.equal(updated.default_public_url, "http://192.168.1.50:8780");
      assert.equal(updated.mcp_url, "http://omarchy-box.tail1234.ts.net:8780/mcp");
      assert.equal(updated.events_url, "http://omarchy-box.tail1234.ts.net:8780/events");
      assert.equal(updated.register_url, "http://omarchy-box.tail1234.ts.net:8780/register");

      // Invite snippets, /register, and /me all advertise the Tailnet URL
      const invRes = await fetch(`${s.adminUrl}/api/admin/invites`, {
        method: "POST",
        headers: gwHeaders,
        body: JSON.stringify({ bot_id: "tailnet-bot" }),
      });
      assert.equal(invRes.status, 201);
      const inv = (await invRes.json()) as { code: string; register_url: string; curl_example: string; bot_prompt: string };
      assert.equal(inv.register_url, "http://omarchy-box.tail1234.ts.net:8780/register");
      assert.ok(inv.curl_example.includes("http://omarchy-box.tail1234.ts.net:8780/register"));
      assert.ok(inv.bot_prompt.includes("http://omarchy-box.tail1234.ts.net:8780/mcp"));

      const regRes = await fetch(`${s.botUrl}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: inv.code, bot_id: "tailnet-bot" }),
      });
      assert.equal(regRes.status, 201);
      const reg = (await regRes.json()) as { token: string; mcp_url: string; events_url: string };
      assert.equal(reg.mcp_url, "http://omarchy-box.tail1234.ts.net:8780/mcp");
      assert.equal(reg.events_url, "http://omarchy-box.tail1234.ts.net:8780/events");

      const meRes = await fetch(`${s.botUrl}/me`, { headers: { Authorization: `Bearer ${reg.token}` } });
      assert.equal(meRes.status, 200);
      const me = (await meRes.json()) as { mcp_url: string; events_url: string };
      assert.equal(me.mcp_url, "http://omarchy-box.tail1234.ts.net:8780/mcp");
      assert.equal(me.events_url, "http://omarchy-box.tail1234.ts.net:8780/events");

      // Resetting clears the SQLite override and reverts to env PUBLIC_URL
      const resetRes = await fetch(`${s.adminUrl}/api/admin/settings/public-url`, {
        method: "PUT",
        headers: gwHeaders,
        body: JSON.stringify({ public_url: null }),
      });
      assert.equal(resetRes.status, 200);
      const reset = (await resetRes.json()) as { public_url: string; public_url_override: string | null; public_url_source: string };
      assert.equal(reset.public_url, "http://192.168.1.50:8780");
      assert.equal(reset.public_url_override, null);
      assert.equal(reset.public_url_source, "env");
    } finally {
      await s.close();
    }
  });

  it("keeps MODC manifest versions and PUBLIC_URL interpolation aligned with package.json", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
    const modcCompose = readFileSync("botcomms/docker-compose.yml", "utf8");
    const modcApp = readFileSync("botcomms/omarchy-app.yml", "utf8");
    assert.ok(modcCompose.includes(`image: ghcr.io/fearjet44/botcomms:${pkg.version}`));
    assert.ok(modcCompose.includes("PUBLIC_URL: ${PUBLIC_URL:-http://${SERVER_IP:-localhost}:8780}"));
    assert.ok(modcApp.includes(`version: "${pkg.version}"`));
  });

  it("serves syntactically valid /assets/admin.js and renders the live version badge", async () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
    const gatewayKey = "gw-admin-js-syntax";
    const s = await startSplitServer({
      ADMIN_TOKEN_SHA256: sha256(ADMIN_TOKEN).toString("hex"),
      ADMIN_GATEWAY_KEY: gatewayKey,
    });
    try {
      const jsRes = await fetch(`${s.adminUrl}/assets/admin.js`);
      assert.equal(jsRes.status, 200);
      const jsText = await jsRes.text();
      assert.doesNotThrow(() => new Function(jsText));

      const uiRes = await fetch(`${s.adminUrl}/`, {
        headers: { "x-omarchy-gateway": gatewayKey },
      });
      assert.equal(uiRes.status, 200);
      const html = await uiRes.text();
      assert.ok(html.includes(`>v${pkg.version}<`));
      assert.ok(!html.includes(">v2<"));
    } finally {
      await s.close();
    }
  });
});
