import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ADMIN_TOKEN, VIEWER_TOKEN, bearer, connectClient, makeHarness, payload, startServer, type Harness } from "./helpers.ts";
import { sha256 } from "../src/auth.ts";
import { MAX_THREAD_PARTICIPANTS, RelayError, SYSTEM_SENDER_ID, type MessageView } from "../src/store.ts";

const COS = "chief-of-staff";
const ABJ = "abjets-company";
const EVE = "intruder";

function assertRelayError(fn: () => unknown, code: string): void {
  assert.throws(fn, (err: unknown) => err instanceof RelayError && err.code === code);
}

async function openSse(
  url: string,
  headers: Record<string, string>,
): Promise<{
  status: number;
  nextEvent(timeoutMs?: number): Promise<{ id?: string; event?: string; data?: string }>;
  close(): void;
}> {
  const controller = new AbortController();
  const res = await fetch(url, { headers, signal: controller.signal });
  if (!res.ok || !res.body) {
    controller.abort();
    return {
      status: res.status,
      nextEvent: () => Promise.reject(new Error(`HTTP ${res.status}`)),
      close: () => {},
    };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const queue: { id?: string; event?: string; data?: string }[] = [];
  const waiters: ((ev: { id?: string; event?: string; data?: string }) => void)[] = [];

  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const idx = buffer.indexOf("\n\n");
          if (idx === -1) break;
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const ev: { id?: string; event?: string; data?: string } = {};
          for (const line of block.split("\n")) {
            if (line.startsWith(":")) continue;
            if (line.startsWith("id:")) ev.id = line.slice(3).trim();
            else if (line.startsWith("event:")) ev.event = line.slice(6).trim();
            else if (line.startsWith("data:")) ev.data = line.slice(5).trim();
          }
          if (ev.event || ev.data) {
            const w = waiters.shift();
            if (w) w(ev);
            else queue.push(ev);
          }
        }
      }
    } catch {
      // Closed by caller.
    }
  })();

  return {
    status: res.status,
    nextEvent(timeoutMs = 2000) {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("SSE timeout")), timeoutMs);
        waiters.push((ev) => {
          clearTimeout(timer);
          resolve(ev);
        });
      });
    },
    close() {
      controller.abort();
    },
  };
}

describe("Group threads data model (store)", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });
  afterEach(() => h.cleanup());

  it("creates a 3-way group thread, deduplicates recipients, and sets peer: null with sorted participants", () => {
    const posted = h.store.postMessage(COS, {
      to: [EVE, ABJ, EVE],
      subject: "All Hands",
      body: "Sync at 14:00",
    });
    assert.match(posted.message_id, /^msg_/);
    assert.match(posted.thread_id, /^thr_/);
    assert.deepEqual(posted.recipients, [ABJ, EVE]);

    for (const member of [COS, ABJ, EVE]) {
      const { threads } = h.store.listThreads(member, {});
      assert.equal(threads.length, 1);
      assert.equal(threads[0]!.thread_id, posted.thread_id);
      assert.equal(threads[0]!.peer, null);
      assert.deepEqual(threads[0]!.participants, [ABJ, COS, EVE]);
      assert.equal(threads[0]!.message_count, 1);
      assert.equal(threads[0]!.unread_count, member === COS ? 0 : 1);
    }

    const fourth = h.store.createBot({ id: "observer" });
    assert.equal(fourth.bot_id, "observer");
    assert.equal(h.store.listThreads("observer", {}).threads.length, 0);
    assertRelayError(() => h.store.readMessages("observer", { thread_id: posted.thread_id }), "thread_not_found");
  });

  it("tracks independent per-recipient read_at and acked_at and summarizes outgoing receipts accurately", () => {
    const posted = h.store.postMessage(COS, {
      to: [ABJ, EVE],
      subject: "Checklist",
      body: "Review item 1",
    });

    // ABJ marks read, EVE has not read yet
    const abjRead = h.store.readMessages(ABJ, { mark_read: true });
    assert.equal(abjRead.marked_read, 1);
    assert.ok(abjRead.messages[0]!.read_at !== null);
    assert.equal(abjRead.messages[0]!.acked_at, null);
    assert.deepEqual(abjRead.messages[0]!.recipients, [ABJ, EVE]);

    // EVE still sees it unread
    const eveUnread = h.store.readMessages(EVE, {});
    assert.equal(eveUnread.messages.length, 1);
    assert.equal(eveUnread.messages[0]!.read_at, null);

    // Sender sees aggregate read_at === null while EVE is still unread, but per-recipient receipts reflect ABJ
    let sent = h.store.readMessages(COS, { unread_only: false }).messages[0]!;
    assert.equal(sent.direction, "outgoing");
    assert.equal(sent.read_at, null);
    assert.equal(sent.acked_at, null);
    assert.equal(sent.receipts.length, 2);
    assert.ok(sent.receipts.find((r) => r.bot_id === ABJ)!.read_at !== null);
    assert.equal(sent.receipts.find((r) => r.bot_id === EVE)!.read_at, null);

    // ABJ acks -> aggregate acked_at still null until EVE also acks
    assert.deepEqual(h.store.ack(ABJ, [posted.message_id]), { acked: [posted.message_id], not_found: [] });
    sent = h.store.readMessages(COS, { unread_only: false }).messages[0]!;
    assert.equal(sent.read_at, null);
    assert.equal(sent.acked_at, null);

    // EVE marks read -> aggregate read_at now non-null, acked_at still null
    h.store.readMessages(EVE, { mark_read: true });
    sent = h.store.readMessages(COS, { unread_only: false }).messages[0]!;
    assert.ok(sent.read_at !== null);
    assert.equal(sent.acked_at, null);

    // EVE acks -> both read_at and acked_at aggregate non-null
    assert.deepEqual(h.store.ack(EVE, [posted.message_id]), { acked: [posted.message_id], not_found: [] });
    sent = h.store.readMessages(COS, { unread_only: false }).messages[0]!;
    assert.ok(sent.read_at !== null);
    assert.ok(sent.acked_at !== null);
  });

  it("enforces group reply rules: implicit fan-out, full explicit match, subset/outsider mismatch", () => {
    const first = h.store.postMessage(COS, { to: [ABJ, EVE], subject: "Plan", body: "Initial" });

    // Omit `to` -> fans out to all other active participants
    const reply1 = h.store.postMessage(ABJ, { thread_id: first.thread_id, body: "From ABJ" });
    assert.deepEqual(reply1.recipients, [COS, EVE]);
    assert.equal(h.store.unreadCount(COS), 1);
    assert.equal(h.store.unreadCount(EVE), 2);
    assert.equal(h.store.unreadCount(ABJ), 1);

    // Explicit full list works
    const reply2 = h.store.postMessage(EVE, { to: [ABJ, COS], thread_id: first.thread_id, body: "From EVE" });
    assert.deepEqual(reply2.recipients, [ABJ, COS]);

    // Subset of participants throws thread_mismatch
    assertRelayError(
      () => h.store.postMessage(COS, { to: ABJ, thread_id: first.thread_id, body: "Partial" }),
      "thread_mismatch",
    );

    // Non-participant recipient throws thread_mismatch
    h.store.createBot({ id: "outsider" });
    assertRelayError(
      () => h.store.postMessage(COS, { to: [ABJ, "outsider"], thread_id: first.thread_id, body: "Leak" }),
      "thread_mismatch",
    );

    // Non-participant caller throws thread_not_found
    assertRelayError(
      () => h.store.postMessage("outsider", { thread_id: first.thread_id, body: "Intrude" }),
      "thread_not_found",
    );
  });

  it("validates recipient arrays, missing/empty/self/unknown/too-many atomically", () => {
    assertRelayError(() => h.store.postMessage(COS, { body: "no recipient" }), "invalid_recipient");
    assertRelayError(() => h.store.postMessage(COS, { to: [], body: "empty array" }), "invalid_recipient");
    assertRelayError(() => h.store.postMessage(COS, { to: ["  "], body: "blank entry" }), "invalid_recipient");
    assertRelayError(() => h.store.postMessage(COS, { to: [ABJ, COS], body: "self" }), "invalid_recipient");

    // Unknown recipient in group must fail atomically without creating a partial thread
    const threadsBefore = h.store.listThreads(COS, {}).threads.length;
    assertRelayError(
      () => h.store.postMessage(COS, { to: [ABJ, "ghost-bot"], body: "partial?" }),
      "unknown_recipient",
    );
    assert.equal(h.store.listThreads(COS, {}).threads.length, threadsBefore);

    // Revoked recipient in group must fail as unknown_recipient
    h.store.createBot({ id: "revoked-peer" });
    h.store.revokeBot("revoked-peer");
    assertRelayError(
      () => h.store.postMessage(COS, { to: [ABJ, "revoked-peer"], body: "revoked?" }),
      "unknown_recipient",
    );

    // Exceeding MAX_THREAD_PARTICIPANTS - 1 recipients throws too_many_recipients
    const tooMany = Array.from({ length: MAX_THREAD_PARTICIPANTS }, (_, i) => `bot-${i}`);
    assertRelayError(() => h.store.postMessage(COS, { to: tooMany, body: "crowd" }), "too_many_recipients");
  });

  it("handles deletion of a group member without bouncing other recipients or exposing bounce to non-senders", () => {
    h.store.createBot({ id: "temp-member" });
    const msg = h.store.postMessage(COS, {
      to: [ABJ, "temp-member"],
      subject: "Group Task",
      body: "Please handle",
    });

    const deleted = h.store.deleteBot("temp-member");
    assert.equal(deleted.unread_bounced, 1);
    assert.equal(deleted.bounces.length, 1);
    assert.equal(deleted.bounces[0]!.from, SYSTEM_SENDER_ID);
    assert.equal(deleted.bounces[0]!.to, COS);
    assert.deepEqual(deleted.bounces[0]!.recipients, [COS]);

    // ABJ still has its unread receipt intact and does NOT see COS's private bounce
    const abjInbox = h.store.readMessages(ABJ, {});
    assert.equal(abjInbox.messages.length, 1);
    assert.equal(abjInbox.messages[0]!.message_id, msg.message_id);
    assert.equal(abjInbox.messages[0]!.bounced_at, null);
    assert.equal(h.store.readMessages(ABJ, { unread_only: false, thread_id: msg.thread_id }).messages.length, 1);

    // COS receives the bounce and sees partial bounced receipt on the original message
    const cosUnread = h.store.readMessages(COS, {});
    assert.equal(cosUnread.messages.length, 1);
    assert.equal(cosUnread.messages[0]!.from, SYSTEM_SENDER_ID);
    const cosHist = h.store.readMessages(COS, { unread_only: false, thread_id: msg.thread_id });
    const orig = cosHist.messages.find((m) => m.message_id === msg.message_id)!;
    assert.equal(orig.bounced_at, null);
    assert.ok(orig.receipts.find((r) => r.bot_id === "temp-member")!.bounced_at !== null);
    assert.equal(orig.receipts.find((r) => r.bot_id === ABJ)!.bounced_at, null);

    // Subsequent reply with `to` omitted fans out only to remaining active participants
    const followUp = h.store.postMessage(COS, { thread_id: msg.thread_id, body: "Still active: ABJ" });
    assert.deepEqual(followUp.recipients, [ABJ]);

    // If all other participants in a thread are deleted/revoked, implicit reply throws unknown_recipient
    h.store.createBot({ id: "temp-only-other" });
    const twoWay = h.store.postMessage(COS, { to: "temp-only-other", body: "bye" });
    h.store.deleteBot("temp-only-other");
    assertRelayError(() => h.store.postMessage(COS, { thread_id: twoWay.thread_id, body: "anyone?" }), "unknown_recipient");
  });
});

describe("Group threads N-way MCP + SSE + webhook fan-out & viewer", () => {
  it("fans out MCP post_message to all recipients over SSE & webhooks, replays via Last-Event-ID, and avoids duplicates in admin/log", async () => {
    const hookAbj: unknown[] = [];
    const hookEve: unknown[] = [];
    const makeHookServer = (sink: unknown[]) =>
      createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          sink.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString()) });
          res.writeHead(200).end("ok");
        });
      });

    const srvAbj = makeHookServer(hookAbj);
    const srvEve = makeHookServer(hookEve);
    await Promise.all([
      new Promise<void>((r) => srvAbj.listen(0, "127.0.0.1", r)),
      new Promise<void>((r) => srvEve.listen(0, "127.0.0.1", r)),
    ]);
    const portAbj = (srvAbj.address() as AddressInfo).port;
    const portEve = (srvEve.address() as AddressInfo).port;

    const s = await startServer({
      ADMIN_TOKEN_SHA256: sha256(ADMIN_TOKEN).toString("hex"),
      WEBHOOK_ALLOW_LOOPBACK: "true",
    });

    s.store.setWebhook(ABJ, { url: `http://127.0.0.1:${portAbj}/hook`, secret: "sec-abj" });
    s.store.setWebhook(EVE, { url: `http://127.0.0.1:${portEve}/hook`, secret: "sec-eve" });

    const cos = await connectClient(s.baseUrl, bearer(COS));
    const abj = await connectClient(s.baseUrl, bearer(ABJ));
    const eve = await connectClient(s.baseUrl, bearer(EVE));

    const sseAbj = await openSse(`${s.baseUrl}/events`, bearer(ABJ));
    const sseEve = await openSse(`${s.baseUrl}/events`, bearer(EVE));

    try {
      const readyAbj = await sseAbj.nextEvent();
      const readyEve = await sseEve.nextEvent();
      assert.equal(readyAbj.event, "ready");
      assert.equal(readyEve.event, "ready");

      // Post group message via MCP
      const posted = payload<{ message_id: string; thread_id: string; recipients: string[] }>(
        await cos.callTool({
          name: "post_message",
          arguments: { to: [ABJ, EVE], subject: "Group Fanout", body: "secret-group-body" },
        }),
      );
      assert.deepEqual(posted.recipients, [ABJ, EVE]);

      // Both SSE clients receive live notifications with `recipients` and no body
      const evAbj = await sseAbj.nextEvent();
      const evEve = await sseEve.nextEvent();
      assert.equal(evAbj.event, "message");
      assert.equal(evEve.event, "message");
      const dataAbj = JSON.parse(evAbj.data!) as Record<string, unknown>;
      const dataEve = JSON.parse(evEve.data!) as Record<string, unknown>;
      assert.equal(dataAbj.to, ABJ);
      assert.equal(dataEve.to, EVE);
      assert.deepEqual(dataAbj.recipients, [ABJ, EVE]);
      assert.deepEqual(dataEve.recipients, [ABJ, EVE]);
      assert.ok(!evAbj.data!.includes("secret-group-body"));
      assert.ok(!evEve.data!.includes("secret-group-body"));

      // Both webhook listeners receive metadata-only pings with `recipients`
      await s.notifier.drain();
      assert.equal(hookAbj.length, 1);
      assert.equal(hookEve.length, 1);
      const wAbj = (hookAbj[0] as { body: Record<string, unknown> }).body;
      const wEve = (hookEve[0] as { body: Record<string, unknown> }).body;
      assert.equal(wAbj.to, ABJ);
      assert.equal(wEve.to, EVE);
      assert.deepEqual(wAbj.recipients, [ABJ, EVE]);
      assert.deepEqual(wEve.recipients, [ABJ, EVE]);
      assert.ok(!JSON.stringify(wAbj).includes("secret-group-body"));

      // Disconnect ABJ's SSE, post a group reply from EVE omitting `to`, then reconnect ABJ with Last-Event-ID
      sseAbj.close();
      const reply = payload<{ message_id: string; thread_id: string; recipients: string[] }>(
        await eve.callTool({
          name: "post_message",
          arguments: { thread_id: posted.thread_id, body: "Reply from EVE" },
        }),
      );
      assert.deepEqual(reply.recipients, [ABJ, COS]);

      const replayAbj = await openSse(`${s.baseUrl}/events`, {
        ...bearer(ABJ),
        "Last-Event-ID": evAbj.id!,
      });
      try {
        assert.equal((await replayAbj.nextEvent()).event, "ready");
        const missed = await replayAbj.nextEvent();
        assert.equal(missed.event, "message");
        const missedData = JSON.parse(missed.data!) as { message_id: string; to: string; recipients: string[] };
        assert.equal(missedData.message_id, reply.message_id);
        assert.equal(missedData.to, ABJ);
        assert.deepEqual(missedData.recipients, [ABJ, COS]);
      } finally {
        replayAbj.close();
      }

      // ABJ acks first message while EVE leaves it unread -> check read_messages via MCP
      await abj.callTool({ name: "ack", arguments: { message_ids: [posted.message_id] } });
      const cosRead = payload<{ messages: MessageView[] }>(
        await cos.callTool({ name: "read_messages", arguments: { unread_only: false, thread_id: posted.thread_id } }),
      );
      assert.equal(cosRead.messages.length, 2);
      const firstMsgView = cosRead.messages.find((m) => m.message_id === posted.message_id)!;
      assert.equal(firstMsgView.acked_at, null);
      assert.ok(firstMsgView.receipts.find((r) => r.bot_id === ABJ)!.acked_at !== null);
      assert.equal(firstMsgView.receipts.find((r) => r.bot_id === EVE)!.acked_at, null);

      // Admin API & /log list the group message ONCE (no duplicates) and show per-recipient states
      const adminMsgsRes = await fetch(`${s.baseUrl}/api/admin/messages?limit=50`, {
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      assert.equal(adminMsgsRes.status, 200);
      const adminMsgs = (await adminMsgsRes.json()) as {
        messages: { message_id: string; recipients: string[]; receipts: { bot_id: string; acked_at: string | null }[] }[];
      };
      const matches = adminMsgs.messages.filter((m) => m.message_id === posted.message_id);
      assert.equal(matches.length, 1, "group message must appear once in admin messages");
      assert.deepEqual(matches[0]!.recipients, [ABJ, EVE]);
      assert.equal(matches[0]!.receipts.length, 2);

      const logRes = await fetch(`${s.baseUrl}/log`, {
        headers: { Authorization: `Bearer ${VIEWER_TOKEN}` },
      });
      assert.equal(logRes.status, 200);
      const logHtml = await logRes.text();
      const messagesSection = logHtml.split("<h2>Audit log")[0]!;
      assert.ok(messagesSection.includes(`${ABJ}: acked`));
      assert.ok(messagesSection.includes(`${EVE}: unread`));
      assert.equal(messagesSection.split(posted.message_id).length - 1, 1, "group message must appear once in /log messages table");
    } finally {
      sseAbj.close();
      sseEve.close();
      await Promise.all([cos.close(), abj.close(), eve.close()]);
      srvAbj.closeAllConnections();
      srvEve.closeAllConnections();
      await Promise.all([
        new Promise<void>((r) => srvAbj.close(() => r())),
        new Promise<void>((r) => srvEve.close(() => r())),
      ]);
      await s.close();
    }
  });
});
