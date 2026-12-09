import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { RelayError, RelayStore, type MessageView } from "../src/store.ts";
import { bearer, connectClient, makeHarness, payload, startServer, type Harness } from "./helpers.ts";

const COS = "chief-of-staff";
const ABJ = "abjets-company";
const EVE = "intruder";
const HUMAN = "justin";

function assertRelayError(fn: () => unknown, code: string): void {
  assert.throws(fn, (err: unknown) => err instanceof RelayError && err.code === code);
}

describe("RelayStore replies_only filter", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness({ HUMAN_SEAT_ID: HUMAN, HUMAN_DISPLAY_NAME: "Justin" });
  });
  afterEach(() => h.cleanup());

  it("preserves existing behavior when replies_only is omitted or false", () => {
    const t1 = h.store.postMessage(COS, { to: ABJ, body: "cos opens" });
    const t1Reply = h.store.postMessage(ABJ, { to: COS, thread_id: t1.thread_id, body: "abj replies in t1" });
    const t2 = h.store.postMessage(ABJ, { to: COS, body: "abj opens" });
    const t3 = h.store.postMessage(EVE, { to: COS, body: "eve opens" });

    const omitted = h.store.readMessages(COS, {});
    assert.deepEqual(
      omitted.messages.map((m) => m.message_id),
      [t1Reply.message_id, t2.message_id, t3.message_id],
    );

    const explicitFalse = h.store.readMessages(COS, { replies_only: false });
    assert.deepEqual(
      explicitFalse.messages.map((m) => m.message_id),
      [t1Reply.message_id, t2.message_id, t3.message_id],
    );

    const fullFalse = h.store.readMessages(COS, { unread_only: false, replies_only: false });
    assert.deepEqual(
      fullFalse.messages.map((m) => m.message_id),
      [t1.message_id, t1Reply.message_id, t2.message_id, t3.message_id],
    );
  });

  it("1:1 replies_only=true returns only messages from other bots in threads the caller started", () => {
    // T1: caller starts thread, peer replies twice (plus a follow-up from caller in between)
    const t1Open = h.store.postMessage(COS, { to: ABJ, body: "t1 open" });
    const t1Reply1 = h.store.postMessage(ABJ, { to: COS, thread_id: t1Open.thread_id, body: "t1 reply 1" });
    h.store.postMessage(COS, { to: ABJ, thread_id: t1Open.thread_id, body: "cos follow-up" });
    const t1Reply2 = h.store.postMessage(ABJ, { to: COS, thread_id: t1Open.thread_id, body: "t1 reply 2" });

    // T2: peer starts thread, caller replies, then peer replies again (still not caller-started)
    const t2Open = h.store.postMessage(ABJ, { to: COS, body: "t2 open" });
    h.store.postMessage(COS, { to: ABJ, thread_id: t2Open.thread_id, body: "cos replies in t2" });
    const t2Reply = h.store.postMessage(ABJ, { to: COS, thread_id: t2Open.thread_id, body: "t2 reply" });

    // T3: third bot starts thread with caller
    const t3Open = h.store.postMessage(EVE, { to: COS, body: "t3 open" });

    const filtered = h.store.readMessages(COS, { replies_only: true });
    assert.deepEqual(
      filtered.messages.map((m) => m.message_id),
      [t1Reply1.message_id, t1Reply2.message_id],
    );
    assert.ok(filtered.messages.every((m) => m.direction === "incoming" && m.from === ABJ));

    // Unfiltered inbox still has all unread messages across T1, T2, and T3
    const allUnread = h.store.readMessages(COS, {});
    assert.deepEqual(
      allUnread.messages.map((m) => m.message_id),
      [t1Reply1.message_id, t1Reply2.message_id, t2Open.message_id, t2Reply.message_id, t3Open.message_id],
    );
  });

  it("mark_read=true and delivered_at tracking only affect matched replies when replies_only=true", () => {
    const t1Open = h.store.postMessage(COS, { to: ABJ, body: "t1 open" });
    const t1Reply = h.store.postMessage(ABJ, { to: COS, thread_id: t1Open.thread_id, body: "t1 reply" });
    const t2Open = h.store.postMessage(ABJ, { to: COS, body: "t2 open" });
    const t3Open = h.store.postMessage(EVE, { to: COS, body: "t3 open" });

    const res = h.store.readMessages(COS, { replies_only: true, mark_read: true });
    assert.equal(res.marked_read, 1);
    assert.deepEqual(
      res.messages.map((m) => m.message_id),
      [t1Reply.message_id],
    );
    assert.ok(res.messages[0]!.delivered_at !== null);
    assert.ok(res.messages[0]!.read_at !== null);

    // Filtered-out messages in T2 and T3 remain undelivered and unread
    const abjStatus = h.store.getMessageStatus(ABJ, [t1Reply.message_id, t2Open.message_id]);
    const t1Status = abjStatus.messages.find((m) => m.message_id === t1Reply.message_id)!;
    const t2Status = abjStatus.messages.find((m) => m.message_id === t2Open.message_id)!;
    assert.ok(t1Status.delivered_at !== null && t1Status.read_at !== null);
    assert.equal(t2Status.delivered_at, null);
    assert.equal(t2Status.read_at, null);

    const eveStatus = h.store.getMessageStatus(EVE, [t3Open.message_id]).messages[0]!;
    assert.equal(eveStatus.delivered_at, null);
    assert.equal(eveStatus.read_at, null);

    // Subsequent default inbox read still sees T2 and T3 unread
    const remainingUnread = h.store.readMessages(COS, {});
    assert.deepEqual(
      remainingUnread.messages.map((m) => m.message_id),
      [t2Open.message_id, t3Open.message_id],
    );
  });

  it("unread_only=false with replies_only=true excludes outgoing messages and preserves limit/has_more", () => {
    const t1Open = h.store.postMessage(COS, { to: ABJ, body: "cos open" });
    const t1R1 = h.store.postMessage(ABJ, { to: COS, thread_id: t1Open.thread_id, body: "r1" });
    h.store.readMessages(COS, { replies_only: true, mark_read: true }); // mark r1 read
    h.store.postMessage(COS, { to: ABJ, thread_id: t1Open.thread_id, body: "cos followup" });
    const t1R2 = h.store.postMessage(ABJ, { to: COS, thread_id: t1Open.thread_id, body: "r2" });
    const t1R3 = h.store.postMessage(ABJ, { to: COS, thread_id: t1Open.thread_id, body: "r3" });
    // Many unrelated peer-started messages after r3 must not affect limit/has_more of replies_only
    for (let i = 0; i < 4; i++) {
      h.store.postMessage(EVE, { to: COS, body: `noise ${i}` });
    }

    const latestTwo = h.store.readMessages(COS, {
      unread_only: false,
      replies_only: true,
      limit: 2,
    });
    assert.deepEqual(
      latestTwo.messages.map((m) => m.message_id),
      [t1R2.message_id, t1R3.message_id],
    );
    assert.equal(latestTwo.has_more, true);

    const allReplies = h.store.readMessages(COS, {
      unread_only: false,
      replies_only: true,
      limit: 10,
    });
    assert.deepEqual(
      allReplies.messages.map((m) => m.message_id),
      [t1R1.message_id, t1R2.message_id, t1R3.message_id],
    );
    assert.equal(allReplies.has_more, false);
    assert.ok(allReplies.messages.every((m) => m.direction === "incoming"));
  });

  it("composes with since and thread_id cleanly", () => {
    let t = Date.parse("2026-03-01T00:00:00.000Z");
    const store = new RelayStore(
      h.db,
      h.config.bots.map((b) => b.id),
      h.config,
      () => new Date((t += 1000)),
    );

    const t1 = store.postMessage(COS, { to: ABJ, body: "t1 open" });
    store.postMessage(ABJ, { to: COS, thread_id: t1.thread_id, body: "t1 old reply" });
    const cutoff = new Date(t).toISOString();
    const t1New = store.postMessage(ABJ, { to: COS, thread_id: t1.thread_id, body: "t1 new reply" });
    const t2 = store.postMessage(ABJ, { to: COS, body: "t2 open" });
    const t3 = store.postMessage(ABJ, { to: EVE, body: "t3 unrelated" });

    const afterCutoff = store.readMessages(COS, { replies_only: true, since: cutoff });
    assert.deepEqual(
      afterCutoff.messages.map((m) => m.message_id),
      [t1New.message_id],
    );
    assertRelayError(() => store.readMessages(COS, { replies_only: true, since: "not-a-date" }), "invalid_since");

    // thread_id of caller-started thread returns only other participants' replies
    const t1Only = store.readMessages(COS, {
      unread_only: false,
      replies_only: true,
      thread_id: t1.thread_id,
    });
    assert.deepEqual(
      t1Only.messages.map((m) => m.body),
      ["t1 old reply", "t1 new reply"],
    );

    // thread_id of peer-started thread where caller participates returns empty page
    const peerThread = store.readMessages(COS, {
      unread_only: false,
      replies_only: true,
      thread_id: t2.thread_id,
    });
    assert.deepEqual(peerThread, { messages: [], has_more: false, marked_read: 0 });

    // thread_id of thread caller is not a participant in still throws thread_not_found
    assertRelayError(
      () => store.readMessages(COS, { replies_only: true, thread_id: t3.thread_id }),
      "thread_not_found",
    );
  });

  it("works in group threads with sender-scoped receipts", () => {
    const grp = h.store.postMessage(COS, { to: [ABJ, EVE], body: "group open" });
    const abjReply = h.store.postMessage(ABJ, { thread_id: grp.thread_id, body: "abj group reply" });
    const eveReply = h.store.postMessage(EVE, { thread_id: grp.thread_id, body: "eve group reply" });

    const cosReplies = h.store.readMessages(COS, { replies_only: true });
    assert.deepEqual(
      cosReplies.messages.map((m) => m.message_id),
      [abjReply.message_id, eveReply.message_id],
    );
    for (const msg of cosReplies.messages) {
      assert.deepEqual(
        msg.receipts.map((r) => r.bot_id),
        [COS],
      );
      assert.equal(msg.direction, "incoming");
    }

    // EVE did not start grp, so EVE sees neither COS's opening nor ABJ's reply
    const eveReplies = h.store.readMessages(EVE, { replies_only: true });
    assert.equal(eveReplies.messages.length, 0);
  });

  it("includes human seat replies in caller-started threads and excludes human-started threads", () => {
    const cosStarted = h.store.postMessage(COS, { to: ABJ, body: "need human check" });
    const humanReply = h.store.postMessageAsHuman(
      HUMAN,
      { thread_id: cosStarted.thread_id, body: "go ahead" },
      { identity: "justin@example.com", via: "cloudflare-access" },
    );

    const humanStarted = h.store.postMessageAsHuman(
      HUMAN,
      { to: COS, body: "human asks cos" },
      { identity: "justin@example.com", via: "cloudflare-access" },
    );
    assert.match(humanStarted.message_id, /^msg_/);

    const cosReplies = h.store.readMessages(COS, { replies_only: true });
    assert.deepEqual(
      cosReplies.messages.map((m) => m.message_id),
      [humanReply.message_id],
    );
    assert.equal(cosReplies.messages[0]!.from, HUMAN);
    assert.equal(cosReplies.messages[0]!.verified_human?.identity, "justin@example.com");
  });
});

describe("MCP E2E replies_only filter", () => {
  it("exposes replies_only on read_messages and filters over Streamable HTTP", async () => {
    const s = await startServer();
    const cos = await connectClient(s.baseUrl, bearer("chief-of-staff"));
    const abj = await connectClient(s.baseUrl, bearer("abjets-company"));
    try {
      const { tools } = await cos.listTools();
      const readTool = tools.find((t) => t.name === "read_messages")!;
      const props = Object.keys((readTool.inputSchema as { properties?: object }).properties ?? {});
      assert.ok(props.includes("replies_only"), "read_messages schema should expose replies_only");

      const t1 = payload<{ thread_id: string }>(
        await cos.callTool({ name: "post_message", arguments: { to: ABJ, body: "cos start" } }),
      );
      const t1Reply = payload<{ message_id: string }>(
        await abj.callTool({
          name: "post_message",
          arguments: { thread_id: t1.thread_id, body: "abj reply in cos thread" },
        }),
      );
      const t2 = payload<{ message_id: string }>(
        await abj.callTool({ name: "post_message", arguments: { to: COS, body: "abj unrelated start" } }),
      );

      // Filtered read marks only t1Reply read
      const replies = payload<{ messages: MessageView[]; marked_read: number }>(
        await cos.callTool({
          name: "read_messages",
          arguments: { replies_only: true, mark_read: true },
        }),
      );
      assert.equal(replies.marked_read, 1);
      assert.deepEqual(
        replies.messages.map((m) => m.message_id),
        [t1Reply.message_id],
      );

      // Default read_messages still sees t2 unread
      const remaining = payload<{ messages: MessageView[] }>(
        await cos.callTool({ name: "read_messages", arguments: {} }),
      );
      assert.deepEqual(
        remaining.messages.map((m) => m.message_id),
        [t2.message_id],
      );

      // replies_only: false matches default (plus outgoing when unread_only: false)
      const explicitFalse = payload<{ messages: MessageView[] }>(
        await cos.callTool({ name: "read_messages", arguments: { replies_only: false } }),
      );
      assert.deepEqual(
        explicitFalse.messages.map((m) => m.message_id),
        [t2.message_id],
      );

      // unread_only: false + replies_only: true still returns historical t1Reply without cos start or t2
      const histReplies = payload<{ messages: MessageView[] }>(
        await cos.callTool({
          name: "read_messages",
          arguments: { unread_only: false, replies_only: true },
        }),
      );
      assert.deepEqual(
        histReplies.messages.map((m) => m.message_id),
        [t1Reply.message_id],
      );
    } finally {
      await Promise.all([cos.close(), abj.close()]);
      await s.close();
    }
  });
});
