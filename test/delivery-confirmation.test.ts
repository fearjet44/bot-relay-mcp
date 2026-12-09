import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Notifier } from "../src/notify.ts";
import { MAX_STATUS_IDS, RelayError, RelayStore, type MessageStatusView, type MessageView } from "../src/store.ts";
import { bearer, connectClient, makeHarness, payload, startServer, type Harness } from "./helpers.ts";

const COS = "chief-of-staff";
const ABJ = "abjets-company";
const EVE = "intruder";

function assertRelayError(fn: () => unknown, code: string): void {
  assert.throws(fn, (err: unknown) => err instanceof RelayError && err.code === code);
}

interface SseEvent {
  id?: string;
  event?: string;
  data?: string;
}

async function openSse(
  url: string,
  headers: Record<string, string>,
): Promise<{
  status: number;
  nextEvent(timeoutMs?: number): Promise<SseEvent>;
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
  const queue: SseEvent[] = [];
  const waiters: ((ev: SseEvent) => void)[] = [];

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
          const ev: SseEvent = {};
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
      // Aborted by caller.
    }
  })();

  return {
    status: res.status,
    nextEvent(timeoutMs = 2000) {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      return new Promise<SseEvent>((resolve, reject) => {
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

describe("RelayStore delivery confirmation", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });
  afterEach(() => h.cleanup());

  it("tracks monotonic delivered_at -> read_at -> acked_at and preserves first-delivery timestamp", () => {
    let t = Date.parse("2026-02-01T10:00:00.000Z");
    const store = new RelayStore(
      h.db,
      h.config.bots.map((b) => b.id),
      h.config,
      () => new Date((t += 1000)),
    );

    const posted = store.postMessage(COS, { to: ABJ, body: "check status" });

    // Initial state: undelivered, unread, unacked
    let status = store.getMessageStatus(COS, [posted.message_id]);
    assert.deepEqual(status.not_found, []);
    assert.equal(status.messages.length, 1);
    const initial = status.messages[0]!;
    assert.equal(initial.delivered_at, null);
    assert.equal(initial.read_at, null);
    assert.equal(initial.acked_at, null);
    assert.equal(initial.bounced_at, null);
    assert.equal(initial.receipts.length, 1);
    assert.equal(initial.receipts[0]!.delivered_at, null);

    // Pull via readMessages(mark_read=false) records delivered_at without marking read
    const pulled = store.readMessages(ABJ, {});
    assert.equal(pulled.messages.length, 1);
    const firstDelivered = pulled.messages[0]!.delivered_at;
    assert.ok(firstDelivered !== null);
    assert.equal(pulled.messages[0]!.read_at, null);

    // Repeated pulls preserve original delivered_at timestamp
    const pulledAgain = store.readMessages(ABJ, {});
    assert.equal(pulledAgain.messages[0]!.delivered_at, firstDelivered);

    status = store.getMessageStatus(COS, [posted.message_id]);
    assert.equal(status.messages[0]!.delivered_at, firstDelivered);
    assert.equal(status.messages[0]!.read_at, null);
    assert.equal(status.messages[0]!.acked_at, null);

    // mark_read=true sets read_at while preserving first delivered_at
    const marked = store.readMessages(ABJ, { mark_read: true });
    const readAt = marked.messages[0]!.read_at;
    assert.ok(readAt !== null && readAt > firstDelivered);
    assert.equal(marked.messages[0]!.delivered_at, firstDelivered);

    status = store.getMessageStatus(COS, [posted.message_id]);
    assert.equal(status.messages[0]!.delivered_at, firstDelivered);
    assert.equal(status.messages[0]!.read_at, readAt);
    assert.equal(status.messages[0]!.acked_at, null);

    // ack sets acked_at while preserving delivered_at and read_at
    assert.deepEqual(store.ack(ABJ, [posted.message_id]), { acked: [posted.message_id], not_found: [] });
    status = store.getMessageStatus(COS, [posted.message_id]);
    const final = status.messages[0]!;
    assert.equal(final.delivered_at, firstDelivered);
    assert.equal(final.read_at, readAt);
    assert.ok(final.acked_at !== null && final.acked_at > readAt);
  });

  it("backfills delivered_at and read_at monotonically when ack is called directly", () => {
    let t = Date.parse("2026-02-01T11:00:00.000Z");
    const store = new RelayStore(
      h.db,
      h.config.bots.map((b) => b.id),
      h.config,
      () => new Date((t += 1000)),
    );
    const posted = store.postMessage(COS, { to: ABJ, body: "direct ack" });
    assert.deepEqual(store.ack(ABJ, [posted.message_id]), { acked: [posted.message_id], not_found: [] });

    const st = store.getMessageStatus(COS, [posted.message_id]).messages[0]!;
    assert.ok(st.delivered_at !== null);
    assert.equal(st.read_at, st.delivered_at);
    assert.equal(st.acked_at, st.delivered_at);
  });

  it("tracks independent per-recipient delivery in groups and skips bounced recipients", () => {
    let t = Date.parse("2026-02-01T12:00:00.000Z");
    const store = new RelayStore(
      h.db,
      h.config.bots.map((b) => b.id),
      h.config,
      () => new Date((t += 1000)),
    );
    store.createBot({ id: "temp-peer" });
    const posted = store.postMessage(COS, { to: [ABJ, EVE, "temp-peer"], body: "group ping" });

    // Deliver to ABJ via push helper, delete temp-peer (bounced), leave EVE undelivered
    assert.equal(store.markDelivered(ABJ, [posted.message_id]), 1);
    assert.equal(store.markDelivered(ABJ, [posted.message_id]), 0, "idempotent once delivered");
    store.deleteBot("temp-peer");
    assert.equal(store.markDelivered("temp-peer", [posted.message_id]), 0, "bounced receipt never marked delivered");

    let st = store.getMessageStatus(COS, [posted.message_id]).messages[0]!;
    assert.equal(st.delivered_at, null, "aggregate stays null until all active recipients delivered");
    assert.equal(st.bounced_at, null);
    assert.ok(st.receipts.find((r) => r.bot_id === ABJ)!.delivered_at !== null);
    assert.equal(st.receipts.find((r) => r.bot_id === EVE)!.delivered_at, null);
    assert.equal(st.receipts.find((r) => r.bot_id === "temp-peer")!.delivered_at, null);
    assert.ok(st.receipts.find((r) => r.bot_id === "temp-peer")!.bounced_at !== null);

    // Non-sender recipient reading group thread only sees its own receipt (not other recipients')
    const abjRead = store.readMessages(ABJ, { mark_read: false }).messages.find((m) => m.message_id === posted.message_id)!;
    assert.deepEqual(abjRead.recipients, [ABJ, EVE, "temp-peer"]);
    assert.equal(abjRead.receipts.length, 1);
    assert.equal(abjRead.receipts[0]!.bot_id, ABJ);

    // Once EVE fetches, aggregate delivered_at becomes non-null despite bounced temp-peer
    store.readMessages(EVE, {});
    st = store.getMessageStatus(COS, [posted.message_id]).messages[0]!;
    assert.ok(st.delivered_at !== null);
    assert.equal(st.read_at, null);
    assert.equal(st.acked_at, null);
  });

  it("enforces strict sender-only isolation and input validation on getMessageStatus", () => {
    h.store.createBot({ id: "temp-bounce" });
    const bouncedMsg = h.store.postMessage(COS, { to: "temp-bounce", body: "will bounce" });
    const bounced = h.store.deleteBot("temp-bounce");
    const systemBounceId = bounced.bounces[0]!.message_id;

    const abjToCos = h.store.postMessage(ABJ, { to: COS, body: "incoming to cos" });
    const thirdParty = h.store.postMessage(ABJ, { to: EVE, body: "private abj->eve" });
    const cosOwned = h.store.postMessage(COS, { to: ABJ, body: "cos outgoing" });

    assertRelayError(() => h.store.getMessageStatus(COS, []), "no_ids");
    assertRelayError(
      () =>
        h.store.getMessageStatus(
          COS,
          Array.from({ length: MAX_STATUS_IDS + 1 }, (_, i) => `msg_${i}`),
        ),
      "too_many_ids",
    );

    // Sender gets only its own messages; incoming, 3rd-party, system bounce, and bogus ids go to not_found
    const res = h.store.getMessageStatus(COS, [
      cosOwned.message_id,
      abjToCos.message_id,
      thirdParty.message_id,
      systemBounceId,
      cosOwned.message_id, // duplicate deduplicated
      "msg_nonexistent",
      bouncedMsg.message_id,
    ]);
    assert.deepEqual(
      res.messages.map((m) => m.message_id),
      [cosOwned.message_id, bouncedMsg.message_id],
    );
    assert.deepEqual(res.not_found, [abjToCos.message_id, thirdParty.message_id, systemBounceId, "msg_nonexistent"]);
  });
});

describe("MCP + Webhook + SSE delivery confirmation E2E", () => {
  it("marks delivered_at on webhook 2xx (including coalesced batches) and leaves failed webhooks null", async () => {
    let nextStatus = 204;
    const deliveries: unknown[] = [];
    const srv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        deliveries.push(JSON.parse(Buffer.concat(chunks).toString()));
        res.writeHead(nextStatus).end();
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;

    let notifier!: Notifier;
    const s = await startServer(
      { WEBHOOK_ALLOW_LOOPBACK: "true" },
      (h) =>
        (notifier = new Notifier((id) => h.store.getWebhookTarget(id), h.store, {
          timeoutMs: 300,
          retryDelaysMs: [10],
          coalesceMs: 40,
        })),
    );
    s.store.setWebhook(ABJ, { url: `http://127.0.0.1:${port}/hook`, secret: "sec-deliv" });
    const cos = await connectClient(s.baseUrl, bearer(COS));
    const abj = await connectClient(s.baseUrl, bearer(ABJ));
    const eve = await connectClient(s.baseUrl, bearer(EVE));

    try {
      // 1. Coalesced 2-message webhook batch -> both marked delivered_at, read_at/acked_at still null
      const m1 = payload<{ message_id: string }>(
        await cos.callTool({ name: "post_message", arguments: { to: ABJ, body: "batch-1" } }),
      );
      const m2 = payload<{ message_id: string }>(
        await cos.callTool({ name: "post_message", arguments: { to: ABJ, body: "batch-2" } }),
      );
      await notifier.drain();
      assert.equal(deliveries.length, 1);

      const stBatch = payload<{ messages: MessageStatusView[]; not_found: string[] }>(
        await cos.callTool({ name: "message_status", arguments: { message_ids: [m1.message_id, m2.message_id] } }),
      );
      assert.deepEqual(stBatch.not_found, []);
      assert.equal(stBatch.messages.length, 2);
      assert.ok(stBatch.messages.every((m) => m.delivered_at !== null && m.read_at === null && m.acked_at === null));

      // Also reflected on read_messages(unread_only=false)
      const hist = payload<{ messages: MessageView[] }>(
        await cos.callTool({ name: "read_messages", arguments: { unread_only: false } }),
      );
      for (const id of [m1.message_id, m2.message_id]) {
        const msg = hist.messages.find((m) => m.message_id === id)!;
        assert.ok(msg.delivered_at !== null);
        assert.equal(msg.read_at, null);
      }

      // 2. Recipient and third party cannot query sender's message status
      const abjProbe = payload<{ messages: MessageStatusView[]; not_found: string[] }>(
        await abj.callTool({ name: "message_status", arguments: { message_ids: [m1.message_id] } }),
      );
      assert.deepEqual(abjProbe.messages, []);
      assert.deepEqual(abjProbe.not_found, [m1.message_id]);

      const eveProbe = payload<{ messages: MessageStatusView[]; not_found: string[] }>(
        await eve.callTool({ name: "message_status", arguments: { message_ids: [m1.message_id] } }),
      );
      assert.deepEqual(eveProbe.messages, []);
      assert.deepEqual(eveProbe.not_found, [m1.message_id]);

      // 3. Recipient reads(mark_read=true) then acks -> full lifecycle observable by sender via message_status
      await abj.callTool({ name: "read_messages", arguments: { mark_read: true } });
      await abj.callTool({ name: "ack", arguments: { message_ids: [m1.message_id] } });

      const afterAck = payload<{ messages: MessageStatusView[] }>(
        await cos.callTool({ name: "message_status", arguments: { message_ids: [m1.message_id, m2.message_id] } }),
      );
      const v1 = afterAck.messages.find((m) => m.message_id === m1.message_id)!;
      const v2 = afterAck.messages.find((m) => m.message_id === m2.message_id)!;
      assert.ok(v1.delivered_at && v1.read_at && v1.acked_at);
      assert.ok(v1.delivered_at <= v1.read_at && v1.read_at <= v1.acked_at);
      assert.ok(v2.delivered_at && v2.read_at && v2.acked_at === null);

      // 4. Failed webhook (500) leaves delivered_at null
      nextStatus = 500;
      const mFail = payload<{ message_id: string }>(
        await cos.callTool({ name: "post_message", arguments: { to: ABJ, body: "failed webhook" } }),
      );
      await notifier.drain();
      const stFail = payload<{ messages: MessageStatusView[] }>(
        await cos.callTool({ name: "message_status", arguments: { message_ids: [mFail.message_id] } }),
      );
      assert.equal(stFail.messages[0]!.delivered_at, null);

      // Audit log recorded message_status with only found ids
      const audit = s.store.recentAudit(50);
      assert.ok(audit.some((a) => a.tool === "message_status" && a.bot_id === COS && a.message_ids.includes(m1.message_id)));
      assert.ok(audit.some((a) => a.tool === "message_status" && a.bot_id === EVE && a.message_ids.length === 0));
    } finally {
      await Promise.all([cos.close(), abj.close(), eve.close()]);
      srv.closeAllConnections();
      await new Promise<void>((r) => srv.close(() => r()));
      await s.close();
    }
  });

  it("marks delivered_at on live SSE push and on Last-Event-ID reconnect replay", async () => {
    const s = await startServer();
    const cos = await connectClient(s.baseUrl, bearer(COS));
    const sseLive = await openSse(`${s.baseUrl}/events`, bearer(ABJ));

    try {
      assert.equal((await sseLive.nextEvent()).event, "ready");

      // 1. Live SSE push marks delivered_at immediately while read_at stays null
      const livePosted = payload<{ message_id: string }>(
        await cos.callTool({ name: "post_message", arguments: { to: ABJ, body: "sse live ping" } }),
      );
      const ev1 = await sseLive.nextEvent();
      assert.equal(ev1.event, "message");
      assert.equal(JSON.parse(ev1.data!).message_id, livePosted.message_id);

      let st = payload<{ messages: MessageStatusView[] }>(
        await cos.callTool({ name: "message_status", arguments: { message_ids: [livePosted.message_id] } }),
      );
      assert.ok(st.messages[0]!.delivered_at !== null);
      assert.equal(st.messages[0]!.read_at, null);
      assert.equal(st.messages[0]!.acked_at, null);

      // 2. Disconnect SSE -> next message stays undelivered until reconnected with Last-Event-ID
      sseLive.close();
      await new Promise((r) => setTimeout(r, 30));

      const offlinePosted = payload<{ message_id: string }>(
        await cos.callTool({ name: "post_message", arguments: { to: ABJ, body: "queued offline" } }),
      );
      st = payload<{ messages: MessageStatusView[] }>(
        await cos.callTool({ name: "message_status", arguments: { message_ids: [offlinePosted.message_id] } }),
      );
      assert.equal(st.messages[0]!.delivered_at, null);

      const sseReplay = await openSse(`${s.baseUrl}/events`, {
        ...bearer(ABJ),
        "Last-Event-ID": ev1.id!,
      });
      try {
        assert.equal((await sseReplay.nextEvent()).event, "ready");
        const replayed = await sseReplay.nextEvent();
        assert.equal(replayed.event, "message");
        assert.equal(JSON.parse(replayed.data!).message_id, offlinePosted.message_id);

        st = payload<{ messages: MessageStatusView[] }>(
          await cos.callTool({ name: "message_status", arguments: { message_ids: [offlinePosted.message_id] } }),
        );
        assert.ok(st.messages[0]!.delivered_at !== null);
        assert.equal(st.messages[0]!.read_at, null);
      } finally {
        sseReplay.close();
      }
    } finally {
      sseLive.close();
      await cos.close();
      await s.close();
    }
  });
});
