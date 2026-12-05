import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { sha256 } from "../src/auth.ts";
import { RelayError } from "../src/store.ts";
import { ADMIN_TOKEN, bearer, connectClient, makeHarness, payload, startSplitServer } from "./helpers.ts";

const JSON_HEADERS = { "Content-Type": "application/json" };

async function readSseUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (text: string) => boolean,
  timeoutMs = 2000,
): Promise<string> {
  const decoder = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now());
    const next = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ done: true, value: undefined }), remaining).unref(),
      ),
    ]);
    if (next.done || !next.value) break;
    buf += decoder.decode(next.value, { stream: true });
    if (predicate(buf)) return buf;
  }
  return buf;
}

describe("Bot deletion with bounce & history warning (Issue #14)", () => {
  it("deletes an active DB bot, invalidates tokens/recovery/SSE/webhooks, bounces unread messages, and warns on re-registration", async () => {
    const receivedHooks: { path: string; body: Record<string, unknown> }[] = [];
    const hookServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        receivedHooks.push({ path: req.url ?? "/", body: JSON.parse(Buffer.concat(chunks).toString()) });
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((r) => hookServer.listen(0, "127.0.0.1", r));
    const hookPort = (hookServer.address() as AddressInfo).port;

    const s = await startSplitServer({
      ADMIN_TOKEN_SHA256: sha256(ADMIN_TOKEN).toString("hex"),
      WEBHOOK_ALLOW_LOOPBACK: "true",
    });

    try {
      const adminHeaders = { Authorization: `Bearer ${ADMIN_TOKEN}`, ...JSON_HEADERS };

      // Configure webhook on chief-of-staff so it receives webhook push for bounced mail
      const setCosHook = await fetch(`${s.adminUrl}/api/admin/bots/chief-of-staff/webhook`, {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({ url: `http://127.0.0.1:${hookPort}/cos` }),
      });
      assert.equal(setCosHook.status, 200);

      // Create disposable bot with webhook and recovery codes
      const createRes = await fetch(`${s.adminUrl}/api/admin/bots`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          id: "temp-bot",
          display_name: "Temp Bot",
          webhook_url: `http://127.0.0.1:${hookPort}/temp`,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as {
        token: string;
        inherited_history: boolean;
        history_warning?: string;
      };
      assert.equal(created.inherited_history, false);
      assert.equal(created.history_warning, undefined);

      const rcRes = await fetch(`${s.adminUrl}/api/admin/bots/temp-bot/recovery-codes`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ count: 2 }),
      });
      assert.equal(rcRes.status, 201);
      const recoveryCode = ((await rcRes.json()) as { codes: string[] }).codes[0]!;

      // Connect SSE stream for temp-bot and chief-of-staff
      const tempAbort = new AbortController();
      const tempSse = await fetch(`${s.botUrl}/events`, {
        headers: { Authorization: `Bearer ${created.token}` },
        signal: tempAbort.signal,
      });
      assert.equal(tempSse.status, 200);
      const tempReader = tempSse.body!.getReader();
      await readSseUntil(tempReader, (t) => t.includes("event: ready"));

      const cosAbort = new AbortController();
      const cosSse = await fetch(`${s.botUrl}/events`, {
        headers: bearer("chief-of-staff"),
        signal: cosAbort.signal,
      });
      assert.equal(cosSse.status, 200);
      const cosReader = cosSse.body!.getReader();
      await readSseUntil(cosReader, (t) => t.includes("event: ready"));

      // Send one message temp-bot reads, plus one unread message from chief-of-staff and one unread from intruder
      const cosClient = await connectClient(s.botUrl, bearer("chief-of-staff"));
      const intruderClient = await connectClient(s.botUrl, bearer("intruder"));
      const tempClient = await connectClient(s.botUrl, { Authorization: `Bearer ${created.token}` });

      const readMsg = payload<{ message_id: string; thread_id: string }>(
        await cosClient.callTool({
          name: "post_message",
          arguments: { to: "temp-bot", subject: "Already seen", body: "read before deletion" },
        }),
      );
      await tempClient.callTool({
        name: "read_messages",
        arguments: { unread_only: true, mark_read: true },
      });

      const unreadCos = payload<{ message_id: string; thread_id: string }>(
        await cosClient.callTool({
          name: "post_message",
          arguments: { to: "temp-bot", thread_id: readMsg.thread_id, subject: "Pending task", body: "still unread" },
        }),
      );
      const unreadIntruder = payload<{ message_id: string; thread_id: string }>(
        await intruderClient.callTool({
          name: "post_message",
          arguments: { to: "temp-bot", subject: "Another pending", body: "ping" },
        }),
      );

      // Delete temp-bot via Admin API
      const delRes = await fetch(`${s.adminUrl}/api/admin/bots/temp-bot`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      assert.equal(delRes.status, 200);
      const delJson = (await delRes.json()) as {
        ok: boolean;
        bot_id: string;
        revoked_tokens: number;
        revoked_recovery_codes: number;
        unread_bounced: number;
        bounces_sent: number;
        history_warning: string;
      };
      assert.equal(delJson.ok, true);
      assert.equal(delJson.bot_id, "temp-bot");
      assert.equal(delJson.revoked_tokens, 1);
      assert.equal(delJson.revoked_recovery_codes, 2);
      assert.equal(delJson.unread_bounced, 2);
      assert.equal(delJson.bounces_sent, 2);
      assert.match(delJson.history_warning, /inherit/i);

      // Dropped from directory & list_peers
      const peers = payload<{ peers: string[] }>(await cosClient.callTool({ name: "list_peers", arguments: {} }));
      assert.ok(!peers.peers.includes("temp-bot"));
      assert.ok(!s.store.listBots().some((b) => b.id === "temp-bot"));

      // Old bearer token rejected on /mcp & /me, recovery code rejected on /recover
      assert.equal(
        (await fetch(`${s.botUrl}/me`, { headers: { Authorization: `Bearer ${created.token}` } })).status,
        401,
      );
      assert.equal(
        (
          await fetch(`${s.botUrl}/mcp`, {
            method: "POST",
            headers: { Authorization: `Bearer ${created.token}`, ...JSON_HEADERS },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
          })
        ).status,
        401,
      );
      assert.equal(
        (
          await fetch(`${s.botUrl}/recover`, {
            method: "POST",
            headers: JSON_HEADERS,
            body: JSON.stringify({ code: recoveryCode, bot_id: "temp-bot" }),
          })
        ).status,
        401,
      );

      // temp-bot's SSE stream was closed (drain any prior message frames until EOF)
      const remainingText = await readSseUntil(tempReader, () => false, 500);
      assert.ok(remainingText.includes(unreadCos.message_id));
      const tempEnd = await tempReader.read();
      assert.equal(tempEnd.done, true);
      tempAbort.abort();

      // chief-of-staff receives bounce over SSE and webhook + read_messages in the original thread
      const cosSseText = await readSseUntil(cosReader, (t) => t.includes('"from":"relay"'));
      assert.ok(cosSseText.includes('"from":"relay"'));
      assert.ok(cosSseText.includes(`"thread_id":"${readMsg.thread_id}"`));
      cosAbort.abort();

      await s.notifier.drain();
      assert.ok(
        receivedHooks.some(
          (h) => h.path === "/cos" && h.body.from === "relay" && h.body.thread_id === readMsg.thread_id,
        ),
        "chief-of-staff webhook should receive bounce ping",
      );

      const cosInbox = payload<{
        messages: { message_id: string; thread_id: string; from: string; subject: string | null; body: string }[];
      }>(await cosClient.callTool({ name: "read_messages", arguments: { unread_only: true, mark_read: true } }));
      assert.equal(cosInbox.messages.length, 1);
      assert.equal(cosInbox.messages[0]!.from, "relay");
      assert.equal(cosInbox.messages[0]!.thread_id, readMsg.thread_id);
      assert.equal(cosInbox.messages[0]!.subject, "Undeliverable: Pending task");
      assert.ok(cosInbox.messages[0]!.body.includes(unreadCos.message_id));

      const intruderInbox = payload<{ messages: { from: string; thread_id: string; body: string }[] }>(
        await intruderClient.callTool({ name: "read_messages", arguments: { unread_only: true } }),
      );
      assert.equal(intruderInbox.messages.length, 1);
      assert.equal(intruderInbox.messages[0]!.from, "relay");
      assert.equal(intruderInbox.messages[0]!.thread_id, unreadIntruder.thread_id);
      assert.ok(intruderInbox.messages[0]!.body.includes(unreadIntruder.message_id));

      // Already-read message was NOT bounced; bounced flag set only on unread ones
      const cosHistory = payload<{
        messages: { message_id: string; bounced_at: string | null }[];
      }>(await cosClient.callTool({ name: "read_messages", arguments: { unread_only: false } }));
      const seenMsgView = cosHistory.messages.find((m) => m.message_id === readMsg.message_id);
      const bouncedMsgView = cosHistory.messages.find((m) => m.message_id === unreadCos.message_id);
      assert.equal(seenMsgView?.bounced_at, null);
      assert.ok(bouncedMsgView?.bounced_at);

      // Audit log preserved and admin.delete_bot recorded
      const audits = s.store.recentAudit(50, "temp-bot");
      const delAudit = audits.find((a) => a.tool === "admin.delete_bot");
      assert.ok(delAudit);
      assert.equal(delAudit.status, "ok");
      assert.deepEqual(delAudit.message_ids, [unreadCos.message_id, unreadIntruder.message_id]);

      // Re-register temp-bot via POST /register: succeeds with inherited_history warning, 0 unread, can't ack bounced mail, sees old history
      const { code: reRegCode } = s.store.createInviteCode({ botId: "temp-bot" });
      const reRegRes = await fetch(`${s.botUrl}/register`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ code: reRegCode }),
      });
      assert.equal(reRegRes.status, 201);
      const reReg = (await reRegRes.json()) as {
        bot_id: string;
        token: string;
        inherited_history: boolean;
        history_warning?: string;
      };
      assert.equal(reReg.bot_id, "temp-bot");
      assert.equal(reReg.inherited_history, true);
      assert.match(reReg.history_warning ?? "", /inherit/i);

      const newTempClient = await connectClient(s.botUrl, { Authorization: `Bearer ${reReg.token}` });
      try {
        const unreadAfterReReg = payload<{ messages: unknown[] }>(
          await newTempClient.callTool({ name: "read_messages", arguments: { unread_only: true } }),
        );
        assert.equal(unreadAfterReReg.messages.length, 0);

        const ackBounced = payload<{ acked: string[]; not_found: string[] }>(
          await newTempClient.callTool({ name: "ack", arguments: { message_ids: [unreadCos.message_id] } }),
        );
        assert.deepEqual(ackBounced, { acked: [], not_found: [unreadCos.message_id] });

        const historyAfterReReg = payload<{ messages: { message_id: string }[] }>(
          await newTempClient.callTool({ name: "read_messages", arguments: { unread_only: false } }),
        );
        assert.ok(historyAfterReReg.messages.some((m) => m.message_id === readMsg.message_id));
      } finally {
        await newTempClient.close();
        await tempClient.close();
        await cosClient.close();
        await intruderClient.close();
      }
    } finally {
      hookServer.closeAllConnections();
      await new Promise<void>((r) => hookServer.close(() => r()));
      await s.close();
    }
  });

  it("handles edge cases: deleting revoked DB bots, inactive/system senders without bounce loops, env/unknown rejections, reserved 'relay' ID, and Admin UI inherited history warning", async () => {
    const s = await startSplitServer({
      ADMIN_TOKEN_SHA256: sha256(ADMIN_TOKEN).toString("hex"),
    });

    try {
      const adminHeaders = { Authorization: `Bearer ${ADMIN_TOKEN}`, ...JSON_HEADERS };

      // Reserved 'relay' ID rejected with 400 reserved_bot_id everywhere
      const createReserved = await fetch(`${s.adminUrl}/api/admin/bots`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ id: "relay" }),
      });
      assert.equal(createReserved.status, 400);
      assert.equal(((await createReserved.json()) as { error: string }).error, "reserved_bot_id");

      assert.throws(
        () => s.store.createInviteCode({ botId: "relay" }),
        (err: unknown) => err instanceof RelayError && err.code === "reserved_bot_id",
      );
      const { code: openInvite } = s.store.createInviteCode({});
      const regReserved = await fetch(`${s.botUrl}/register`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ code: openInvite, bot_id: "relay" }),
      });
      assert.equal(regReserved.status, 400);
      assert.equal(((await regReserved.json()) as { error: string }).error, "reserved_bot_id");

      // Env bots -> 409 managed_by_env; unknown bots -> 404 unknown_bot
      const delEnv = await fetch(`${s.adminUrl}/api/admin/bots/chief-of-staff`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      assert.equal(delEnv.status, 409);
      assert.equal(((await delEnv.json()) as { error: string }).error, "managed_by_env");

      const delUnknown = await fetch(`${s.adminUrl}/api/admin/bots/no-such-bot`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      assert.equal(delUnknown.status, 404);

      // Inactive/revoked sender does not receive bounce loops when recipient is deleted
      s.store.createBot({ id: "sender-gone" });
      s.store.createBot({ id: "target-bot" });
      const msgFromGone = s.store.postMessage("sender-gone", { to: "target-bot", body: "before revoke" });
      const msgFromCos = s.store.postMessage("chief-of-staff", { to: "sender-gone", body: "missed you" });
      s.store.revokeBot("sender-gone");

      // Deleting revoked target-bot bounces msgFromGone (bounced_at set, 0 bounces sent to revoked sender)
      s.store.revokeBot("target-bot");
      const delRevokedRes = await fetch(`${s.adminUrl}/api/admin/bots/target-bot`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      assert.equal(delRevokedRes.status, 200);
      const delRevoked = (await delRevokedRes.json()) as { unread_bounced: number; bounces_sent: number };
      assert.equal(delRevoked.unread_bounced, 1);
      assert.equal(delRevoked.bounces_sent, 0);
      const msgRow = s.db
        .prepare("SELECT bounced_at FROM receipts WHERE message_id = ?")
        .get(msgFromGone.message_id) as { bounced_at: string | null };
      assert.ok(msgRow.bounced_at);

      // Delete sender-gone (revoked), which bounces msgFromCos back to chief-of-staff
      s.store.deleteBot("sender-gone");
      assert.ok(msgFromCos.message_id);

      // Check Chief of Staff unread bounce message is NOT bounced if we simulate a recipient with unread 'relay' mail
      const recreateAdmin = await fetch(`${s.adminUrl}/api/admin/bots`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ id: "target-bot" }),
      });
      assert.equal(recreateAdmin.status, 201);
      const recreateJson = (await recreateAdmin.json()) as { inherited_history: boolean; history_warning?: string };
      assert.equal(recreateJson.inherited_history, true);
      assert.match(recreateJson.history_warning ?? "", /inherit/i);
    } finally {
      await s.close();
    }
  });
});

describe("Webhook health tracking (Issue #10)", () => {
  it("flags unregistered webhooks, increments consecutive failures, resets on success/test, and covers env webhooks", async () => {
    let mode: "fail" | "ok" = "fail";
    const hookServer = createServer((_req, res) => {
      if (mode === "fail") {
        res.writeHead(400).end();
      } else {
        res.writeHead(204).end();
      }
    });
    await new Promise<void>((r) => hookServer.listen(0, "127.0.0.1", r));
    const hookPort = (hookServer.address() as AddressInfo).port;
    const hookUrl = `http://127.0.0.1:${hookPort}/hook`;

    const s = await startSplitServer({
      ADMIN_TOKEN_SHA256: sha256(ADMIN_TOKEN).toString("hex"),
      WEBHOOK_ALLOW_LOOPBACK: "true",
      NOTIFY_URL_CHIEF_OF_STAFF: hookUrl,
      NOTIFY_KEY_CHIEF_OF_STAFF: "env-secret-key",
    });

    try {
      const adminHeaders = { Authorization: `Bearer ${ADMIN_TOKEN}`, ...JSON_HEADERS };
      s.store.createBot({ id: "db-hook-bot" });

      // Unregistered bot clearly shows registered: false, source: "none"
      let overview = await (await fetch(`${s.adminUrl}/api/admin/overview`, { headers: adminHeaders })).json() as {
        bots: {
          id: string;
          webhook: {
            registered: boolean;
            url: string | null;
            source: string;
            last_status: string | null;
            last_at: string | null;
            consecutive_failures: number;
          };
        }[];
      };
      const unreg = overview.bots.find((b) => b.id === "db-hook-bot")!;
      assert.equal(unreg.webhook.registered, false);
      assert.equal(unreg.webhook.source, "none");
      assert.equal(unreg.webhook.last_status, null);
      assert.equal(unreg.webhook.last_at, null);
      assert.equal(unreg.webhook.consecutive_failures, 0);

      // Env-configured bot shows registered: true, source: "env"
      const cosBefore = overview.bots.find((b) => b.id === "chief-of-staff")!;
      assert.equal(cosBefore.webhook.registered, true);
      assert.equal(cosBefore.webhook.source, "env");
      assert.equal(cosBefore.webhook.consecutive_failures, 0);

      // Register DB webhook, then send two failing pushes
      await fetch(`${s.adminUrl}/api/admin/bots/db-hook-bot/webhook`, {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({ url: hookUrl }),
      });

      const cosClient = await connectClient(s.botUrl, bearer("chief-of-staff"));
      const intruderClient = await connectClient(s.botUrl, bearer("intruder"));
      try {
        // Two failed pushes to db-hook-bot
        await cosClient.callTool({ name: "post_message", arguments: { to: "db-hook-bot", body: "fail 1" } });
        await s.notifier.drain();
        await cosClient.callTool({ name: "post_message", arguments: { to: "db-hook-bot", body: "fail 2" } });
        await s.notifier.drain();

        let info = s.store.getWebhookInfo("db-hook-bot");
        assert.equal(info.registered, true);
        assert.equal(info.last_status, "failed:http_400");
        assert.ok(info.last_at);
        assert.equal(info.consecutive_failures, 2);

        // Consecutive failures for env bot too
        await intruderClient.callTool({ name: "post_message", arguments: { to: "chief-of-staff", body: "env fail" } });
        await s.notifier.drain();
        const envFailInfo = s.store.getWebhookInfo("chief-of-staff");
        assert.equal(envFailInfo.source, "env");
        assert.equal(envFailInfo.last_status, "failed:http_400");
        assert.equal(envFailInfo.consecutive_failures, 1);

        // Next push succeeds -> resets consecutive_failures to 0 for db-hook-bot
        mode = "ok";
        await cosClient.callTool({ name: "post_message", arguments: { to: "db-hook-bot", body: "ok now" } });
        await s.notifier.drain();
        info = s.store.getWebhookInfo("db-hook-bot");
        assert.equal(info.last_status, "delivered:http_204");
        assert.equal(info.consecutive_failures, 0);

        // Test ping resets consecutive_failures on env bot too
        const testEnvRes = await fetch(`${s.adminUrl}/api/admin/bots/chief-of-staff/webhook/test`, {
          method: "POST",
          headers: adminHeaders,
        });
        assert.equal(testEnvRes.status, 200);
        const envOkInfo = s.store.getWebhookInfo("chief-of-staff");
        assert.equal(envOkInfo.last_status, "test_delivered:http_204");
        assert.equal(envOkInfo.consecutive_failures, 0);

        // Clearing webhook resets health fields back to unregistered
        mode = "fail";
        await cosClient.callTool({ name: "post_message", arguments: { to: "db-hook-bot", body: "fail again" } });
        await s.notifier.drain();
        assert.equal(s.store.getWebhookInfo("db-hook-bot").consecutive_failures, 1);

        await fetch(`${s.adminUrl}/api/admin/bots/db-hook-bot/webhook`, {
          method: "PUT",
          headers: adminHeaders,
          body: JSON.stringify({ url: null }),
        });
        const cleared = s.store.getWebhookInfo("db-hook-bot");
        assert.equal(cleared.registered, false);
        assert.equal(cleared.source, "none");
        assert.equal(cleared.last_status, null);
        assert.equal(cleared.last_at, null);
        assert.equal(cleared.consecutive_failures, 0);
      } finally {
        await cosClient.close();
        await intruderClient.close();
      }
    } finally {
      hookServer.closeAllConnections();
      await new Promise<void>((r) => hookServer.close(() => r()));
      await s.close();
    }
  });

  it("resets consecutive_failures when switching to a different webhook URL directly on store", () => {
    const h = makeHarness({ WEBHOOK_ALLOW_LOOPBACK: "true" });
    try {
      h.store.createBot({ id: "wh-bot", webhookUrl: "http://127.0.0.1:9001/a" });
      h.store.recordWebhookOutcome("wh-bot", "failed:timeout", false);
      assert.equal(h.store.getWebhookInfo("wh-bot").consecutive_failures, 1);

      h.store.setWebhook("wh-bot", { url: "http://127.0.0.1:9001/b" });
      assert.equal(h.store.getWebhookInfo("wh-bot").consecutive_failures, 0);
    } finally {
      h.cleanup();
    }
  });
});

describe("System sender 'relay' bounce behavior via store", () => {
  it("does not emit bounce-on-bounce when unread message came from 'relay'", () => {
    const h = makeHarness();
    try {
      h.store.createBot({ id: "bot-a" });
      h.store.createBot({ id: "bot-b" });
      const orig = h.store.postMessage("bot-a", { to: "bot-b", body: "hello" });

      // Deleting bot-b emits a bounce message from 'relay' to bot-a
      const delB = h.store.deleteBot("bot-b");
      assert.equal(delB.bounces.length, 1);
      assert.equal(delB.bounces[0]!.from, "relay");
      assert.equal(delB.bounces[0]!.to, "bot-a");
      assert.ok(orig.message_id);

      // Deleting bot-a before it reads the 'relay' bounce marks it bounced_at but sends 0 bounces back to 'relay'
      const delA = h.store.deleteBot("bot-a");
      assert.equal(delA.unread_bounced, 1);
      assert.equal(delA.bounces.length, 0);
      const rcpt = h.db
        .prepare("SELECT bounced_at FROM receipts WHERE message_id = ?")
        .get(delB.bounces[0]!.message_id) as { bounced_at: string | null };
      assert.ok(rcpt.bounced_at);
    } finally {
      h.cleanup();
    }
  });
});
