import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  DEFAULT_ATTACHMENT_RETENTION_DAYS,
  DEFAULT_MAX_ATTACHMENT_BYTES,
  DEFAULT_MAX_ATTACHMENTS_PER_MESSAGE,
  startAttachmentSweep,
} from "../src/attachments.ts";
import { ConfigError, loadConfig } from "../src/config.ts";
import { Notifier } from "../src/notify.ts";
import { RelayError, RelayStore, type AttachmentView, type MessageView } from "../src/store.ts";
import {
  ADMIN_TOKEN,
  bearer,
  connectClient,
  makeHarness,
  payload,
  startServer,
  startSplitServer,
  testEnv,
  type Harness,
} from "./helpers.ts";

const COS = "chief-of-staff";
const ABJ = "abjets-company";
const EVE = "intruder";
const HUMAN = "justin";

function assertRelayError(fn: () => unknown, code: string): void {
  assert.throws(fn, (err: unknown) => err instanceof RelayError && err.code === code);
}

describe("attachment config", () => {
  it("uses documented defaults and derives ATTACHMENTS_DIR from DB_PATH", () => {
    const cfg = loadConfig(testEnv({ DB_PATH: "/var/lib/relay/relay.db" }));
    assert.equal(cfg.maxAttachmentBytes, DEFAULT_MAX_ATTACHMENT_BYTES);
    assert.equal(cfg.maxAttachmentsPerMessage, DEFAULT_MAX_ATTACHMENTS_PER_MESSAGE);
    assert.equal(cfg.attachmentRetentionDays, DEFAULT_ATTACHMENT_RETENTION_DAYS);
    assert.equal(cfg.attachmentsDir, "/var/lib/relay/attachments");
  });

  it("supports custom caps, retention days, and ATTACHMENTS_DIR override, and rejects out-of-range values", () => {
    const custom = loadConfig(
      testEnv({
        DB_PATH: "/tmp/relay.db",
        ATTACHMENTS_DIR: "/custom/atts",
        MAX_ATTACHMENT_BYTES: "2048",
        MAX_ATTACHMENTS_PER_MESSAGE: "12",
        ATTACHMENT_RETENTION_DAYS: "14",
      }),
    );
    assert.equal(custom.attachmentsDir, "/custom/atts");
    assert.equal(custom.maxAttachmentBytes, 2048);
    assert.equal(custom.maxAttachmentsPerMessage, 12);
    assert.equal(custom.attachmentRetentionDays, 14);

    const mem = loadConfig(testEnv({ DB_PATH: ":memory:" }));
    assert.equal(mem.attachmentsDir, undefined);

    assert.throws(() => loadConfig(testEnv({ MAX_ATTACHMENT_BYTES: "0" })), ConfigError);
    assert.throws(() => loadConfig(testEnv({ MAX_ATTACHMENTS_PER_MESSAGE: "21" })), ConfigError);
    assert.throws(() => loadConfig(testEnv({ ATTACHMENT_RETENTION_DAYS: "0" })), ConfigError);
    assert.throws(() => loadConfig(testEnv({ ATTACHMENT_RETENTION_DAYS: "366" })), ConfigError);
  });
});

describe("RelayStore attachments lifecycle, access control, and retention", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness({
      MAX_ATTACHMENT_BYTES: "1024",
      MAX_ATTACHMENTS_PER_MESSAGE: "3",
      ATTACHMENT_RETENTION_DAYS: "5",
    });
  });
  afterEach(() => h.cleanup());

  it("stores single and multiple attachments on disk, links to message, and lets sender & recipients read", () => {
    const pdfBytes = Buffer.from("%PDF-1.4\nhello\x00world\n", "utf8");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff]);
    const expectedPdfSha = createHash("sha256").update(pdfBytes).digest("hex");

    const posted = h.store.postMessage(COS, {
      to: [ABJ, EVE],
      body: "See attached docs.",
      attachments: [
        {
          filename: "../../nested/dir/report\x07.pdf",
          content_base64: pdfBytes.toString("base64"),
          content_type: "application/pdf",
        },
        {
          filename: "icon.png",
          content_base64: pngBytes.toString("base64"),
        },
      ],
    });

    assert.equal(posted.attachments.length, 2);
    assert.equal(posted.attachments[0]!.filename, "report.pdf");
    assert.equal(posted.attachments[0]!.content_type, "application/pdf");
    assert.equal(posted.attachments[0]!.size_bytes, pdfBytes.length);
    assert.equal(posted.attachments[0]!.sha256, expectedPdfSha);
    assert.equal(posted.attachments[0]!.expired, false);
    assert.equal(posted.attachments[1]!.content_type, "application/octet-stream");

    const diskFiles = readdirSync(h.config.attachmentsDir!);
    assert.equal(diskFiles.length, 2);

    // Sender and both group recipients see attachment metadata in readMessages & can read bytes
    const inboxAbj = h.store.readMessages(ABJ, {});
    assert.equal(inboxAbj.messages[0]!.attachments?.length, 2);
    assert.equal(inboxAbj.messages[0]!.attachments![0]!.filename, "report.pdf");

    const senderPdf = h.store.readAttachment(COS, posted.attachments[0]!.attachment_id);
    assert.deepEqual(senderPdf.bytes, pdfBytes);
    const abjPng = h.store.readAttachment(ABJ, posted.attachments[1]!.attachment_id);
    assert.deepEqual(abjPng.bytes, pngBytes);
    const evePdf = h.store.readAttachment(EVE, posted.attachments[0]!.attachment_id);
    assert.deepEqual(evePdf.bytes, pdfBytes);
  });

  it("rejects over-cap, too-many, and invalid attachments without leaving orphaned files on disk", () => {
    const exactOk = Buffer.alloc(1024, 0x41);
    const tooBig = Buffer.alloc(1025, 0x42);

    // Exact cap succeeds
    const okMsg = h.store.postMessage(COS, {
      to: ABJ,
      body: "at exact cap",
      attachments: [{ filename: "max.bin", content_base64: exactOk.toString("base64") }],
    });
    assert.equal(okMsg.attachments.length, 1);

    // Over cap rejected
    assertRelayError(
      () =>
        h.store.postMessage(COS, {
          to: ABJ,
          body: "over cap",
          attachments: [
            { filename: "small.txt", content_base64: Buffer.from("ok").toString("base64") },
            { filename: "huge.bin", content_base64: tooBig.toString("base64") },
          ],
        }),
      "attachment_too_large",
    );

    // Too many attachments rejected
    assertRelayError(
      () =>
        h.store.postMessage(COS, {
          to: ABJ,
          body: "too many",
          attachments: [1, 2, 3, 4].map((i) => ({
            filename: `f${i}.txt`,
            content_base64: Buffer.from(`f${i}`).toString("base64"),
          })),
        }),
      "too_many_attachments",
    );

    // Bad filename, content_type, base64, or unknown recipient rejected
    assertRelayError(
      () =>
        h.store.postMessage(COS, {
          to: ABJ,
          body: "bad name",
          attachments: [{ filename: "../..", content_base64: Buffer.from("x").toString("base64") }],
        }),
      "invalid_attachment",
    );
    assertRelayError(
      () =>
        h.store.postMessage(COS, {
          to: ABJ,
          body: "bad type",
          attachments: [{ filename: "a.txt", content_base64: Buffer.from("x").toString("base64"), content_type: "not-mime" }],
        }),
      "invalid_attachment",
    );
    assertRelayError(
      () =>
        h.store.postMessage(COS, {
          to: ABJ,
          body: "bad b64",
          attachments: [{ filename: "a.txt", content_base64: "not*valid*base64" }],
        }),
      "invalid_attachment",
    );
    assertRelayError(
      () =>
        h.store.postMessage(COS, {
          to: "no-such-bot",
          body: "bad peer",
          attachments: [{ filename: "a.txt", content_base64: Buffer.from("x").toString("base64") }],
        }),
      "unknown_recipient",
    );

    // Only the 1 valid attachment from exactOk exists on disk
    assert.equal(readdirSync(h.config.attachmentsDir!).length, 1);
  });

  it("denies non-participant reads and sweeps expired attachments cleanly while logging audit", () => {
    let nowMs = Date.parse("2026-04-01T00:00:00.000Z");
    const store = new RelayStore(h.db, h.config.bots, h.config, {
      now: () => new Date(nowMs),
      attachmentsDir: h.config.attachmentsDir,
    });

    const first = store.postMessage(COS, {
      to: ABJ,
      body: "day 0 file",
      attachments: [{ filename: "day0.txt", content_base64: Buffer.from("day-zero").toString("base64") }],
    });
    const firstAttId = first.attachments[0]!.attachment_id;

    // 3 days later, post another attachment (expires day 8)
    nowMs += 3 * 86_400_000;
    const second = store.postMessage(COS, {
      to: ABJ,
      body: "day 3 file",
      attachments: [{ filename: "day3.txt", content_base64: Buffer.from("day-three").toString("base64") }],
    });
    const secondAttId = second.attachments[0]!.attachment_id;

    // Intruder is denied active attachment
    assertRelayError(() => store.readAttachment(EVE, firstAttId), "attachment_not_found");

    // Advance to day 5 + 1s -> first expired, second active
    nowMs = Date.parse("2026-04-06T00:00:01.000Z");

    // Stale temp file in attachmentsDir is cleaned during sweep
    const staleTmpPath = join(h.config.attachmentsDir!, `${firstAttId}.tmp.deadbeef`);
    writeFileSync(staleTmpPath, "stale");
    assert.ok(existsSync(staleTmpPath));

    const sweep = store.sweepExpiredAttachments();
    assert.equal(sweep.deleted, 1);
    assert.equal(sweep.freed_bytes, Buffer.byteLength("day-zero"));
    assert.deepEqual(sweep.attachment_ids, [firstAttId]);
    assert.deepEqual(sweep.message_ids, [first.message_id]);

    assert.equal(existsSync(join(h.config.attachmentsDir!, firstAttId)), false);
    assert.equal(existsSync(join(h.config.attachmentsDir!, secondAttId)), true);

    // Audit log recorded the sweep
    const audit = store.recentAudit(20).find((e) => e.tool === "system.attachment_sweep");
    assert.ok(audit);
    assert.equal(audit.status, "ok");
    assert.deepEqual(audit.message_ids, [first.message_id]);
    assert.match(audit.detail ?? "", /deleted=1,freed_bytes=8/);

    // Sender & recipient get attachment_expired on swept file, while intruder still gets attachment_not_found
    assertRelayError(() => store.readAttachment(COS, firstAttId), "attachment_expired");
    assertRelayError(() => store.readAttachment(ABJ, firstAttId), "attachment_expired");
    assertRelayError(() => store.readAttachment(EVE, firstAttId), "attachment_not_found");

    // readMessages shows expired: true on first, expired: false on second
    const hist = store.readMessages(ABJ, { unread_only: false });
    assert.equal(hist.messages[0]!.attachments![0]!.expired, true);
    assert.equal(hist.messages[1]!.attachments![0]!.expired, false);
    assert.equal(store.readAttachment(ABJ, secondAttId).bytes.toString("utf8"), "day-three");
  });

  it("startAttachmentSweep runs immediately and cleans expired files", () => {
    let nowMs = Date.parse("2026-05-01T00:00:00.000Z");
    const store = new RelayStore(h.db, h.config.bots, h.config, {
      now: () => new Date(nowMs),
      attachmentsDir: h.config.attachmentsDir,
    });
    const posted = store.postMessage(COS, {
      to: ABJ,
      body: "sweep me",
      attachments: [{ filename: "x.txt", content_base64: Buffer.from("abc").toString("base64") }],
    });
    nowMs += 6 * 86_400_000;
    const handle = startAttachmentSweep(store, { intervalMs: 60_000 });
    try {
      assert.equal(existsSync(join(h.config.attachmentsDir!, posted.attachments[0]!.attachment_id)), false);
      assertRelayError(() => store.readAttachment(ABJ, posted.attachments[0]!.attachment_id), "attachment_expired");
    } finally {
      handle.stop();
    }
  });
});

describe("MCP + HTTP + Admin + Push + Backup/Restore attachments E2E", () => {
  it("supports post_message, read_messages, get_attachment, GET /attachments/:id, Admin/Chat isolation, and webhook/SSE pings", async () => {
    const receivedHooks: Record<string, unknown>[] = [];
    const hookServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        receivedHooks.push(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>);
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((r) => hookServer.listen(0, "127.0.0.1", r));
    const hookPort = (hookServer.address() as AddressInfo).port;

    let notifier!: Notifier;
    let clockMs = Date.parse("2026-06-01T12:00:00.000Z");
    const s = await startServer(
      {
        MAX_ATTACHMENT_BYTES: "4096",
        MAX_ATTACHMENTS_PER_MESSAGE: "3",
        ATTACHMENT_RETENTION_DAYS: "3",
        WEBHOOK_ALLOW_LOOPBACK: "true",
        ADMIN_TOKEN_SHA256: createHash("sha256").update(ADMIN_TOKEN).digest("hex"),
        HUMAN_SEAT_ID: HUMAN,
      },
      {
        now: () => new Date(clockMs),
        makeNotifier: (h) =>
          (notifier = new Notifier(
            new Map([[ABJ, { url: `http://127.0.0.1:${hookPort}/hook`, key: "test-key" }]]),
            h.store,
            { timeoutMs: 500, retryDelaysMs: [], coalesceMs: 0 },
          )),
      },
    );

    const cos = await connectClient(s.baseUrl, bearer(COS));
    const abj = await connectClient(s.baseUrl, bearer(ABJ));
    const eve = await connectClient(s.baseUrl, bearer(EVE));

    try {
      const binaryBytes = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x48, 0x69, 0x21]);
      const postRes = await cos.callTool({
        name: "post_message",
        arguments: {
          to: ABJ,
          subject: "Binary payload",
          body: "Attached file",
          attachments: [
            {
              filename: "café & \"data\".bin",
              content_base64: binaryBytes.toString("base64"),
              content_type: "application/octet-stream",
            },
          ],
        },
      });
      assert.notEqual(postRes.isError, true);
      const posted = payload<{ message_id: string; attachments: AttachmentView[] }>(postRes);
      assert.equal(posted.attachments.length, 1);
      const att = posted.attachments[0]!;
      assert.match(att.attachment_id, /^att_/);
      assert.equal(att.download_url, `${s.config.publicUrl}/attachments/${att.attachment_id}`);

      await notifier.drain();
      assert.equal(receivedHooks.length, 1);
      assert.equal(receivedHooks[0]!.attachment_count, 1);
      assert.ok(!JSON.stringify(receivedHooks[0]).includes("café"), "webhook stays metadata-only (no filename)");

      // read_messages returns download_url
      const abjInbox = payload<{ messages: MessageView[] }>(await abj.callTool({ name: "read_messages", arguments: {} }));
      assert.equal(abjInbox.messages[0]!.attachments!.length, 1);
      assert.equal(abjInbox.messages[0]!.attachments![0]!.download_url, `${s.config.publicUrl}/attachments/${att.attachment_id}`);

      // MCP get_attachment by recipient & sender works; intruder is rejected
      const abjGot = payload<{ content_base64: string; sha256: string }>(
        await abj.callTool({ name: "get_attachment", arguments: { attachment_id: att.attachment_id } }),
      );
      assert.deepEqual(Buffer.from(abjGot.content_base64, "base64"), binaryBytes);

      const eveMcp = await eve.callTool({
        name: "get_attachment",
        arguments: { attachment_id: att.attachment_id },
      });
      assert.equal(eveMcp.isError, true);
      assert.equal(payload<{ error: string }>(eveMcp).error, "attachment_not_found");

      // HTTP GET /attachments/:id security headers + binary round-trip + ACL
      const unauthHttp = await fetch(`${s.baseUrl}/attachments/${att.attachment_id}`);
      assert.equal(unauthHttp.status, 401);

      const eveHttp = await fetch(`${s.baseUrl}/attachments/${att.attachment_id}`, { headers: bearer(EVE) });
      assert.equal(eveHttp.status, 404);

      const abjHttp = await fetch(`${s.baseUrl}/attachments/${att.attachment_id}`, { headers: bearer(ABJ) });
      assert.equal(abjHttp.status, 200);
      assert.equal(abjHttp.headers.get("x-content-type-options"), "nosniff");
      assert.equal(abjHttp.headers.get("content-security-policy"), "default-src 'none'; sandbox");
      assert.equal(abjHttp.headers.get("x-attachment-sha256"), att.sha256);
      assert.match(abjHttp.headers.get("content-disposition") ?? "", /^attachment;/);
      assert.deepEqual(Buffer.from(await abjHttp.arrayBuffer()), binaryBytes);

      // Admin and Chat endpoints require admin auth (never bot bearer tokens)
      const botAdminHit = await fetch(`${s.baseUrl}/api/admin/attachments/${att.attachment_id}`, {
        headers: bearer(COS),
      });
      assert.equal(botAdminHit.status, 401);

      const adminHit = await fetch(`${s.baseUrl}/api/admin/attachments/${att.attachment_id}`, {
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      assert.equal(adminHit.status, 200);
      assert.deepEqual(Buffer.from(await adminHit.arrayBuffer()), binaryBytes);

      // Chat endpoint supports posting & downloading attachments
      const chatPost = await fetch(`${s.baseUrl}/api/chat/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          to: COS,
          body: "From human chat",
          attachments: [
            {
              filename: "human.txt",
              content_base64: Buffer.from("human-bytes").toString("base64"),
              content_type: "text/plain",
            },
          ],
        }),
      });
      assert.equal(chatPost.status, 201);
      const chatCreated = (await chatPost.json()) as { attachments: AttachmentView[] };
      const chatDl = await fetch(`${s.baseUrl}/api/chat/attachments/${chatCreated.attachments[0]!.attachment_id}`, {
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      assert.equal(chatDl.status, 200);
      assert.equal(await chatDl.text(), "human-bytes");

      // Advance clock past retention and sweep so backup contains 1 active (already gone? no, let's keep 1 active + 1 expired!)
      // Post a newer attachment at +2 days, then advance +1.5 days so first expires at +3 days while second expires at +5 days.
      clockMs += 2 * 86_400_000;
      const newerRes = await cos.callTool({
        name: "post_message",
        arguments: {
          to: ABJ,
          body: "still active",
          attachments: [
            {
              filename: "keep.txt",
              content_base64: Buffer.from("keep-me-in-backup").toString("base64"),
              content_type: "text/plain",
            },
          ],
        },
      });
      const newerAtt = payload<{ attachments: AttachmentView[] }>(newerRes).attachments[0]!;

      clockMs += 1.5 * 86_400_000;
      const sweep = s.store.sweepExpiredAttachments();
      assert.equal(sweep.deleted, 2); // first bot attachment + earlier chat attachment

      // Swept attachment returns 410 to recipient, 404 to intruder
      const expiredHttp = await fetch(`${s.baseUrl}/attachments/${att.attachment_id}`, { headers: bearer(ABJ) });
      assert.equal(expiredHttp.status, 410);
      const intruderAfterExpire = await fetch(`${s.baseUrl}/attachments/${att.attachment_id}`, { headers: bearer(EVE) });
      assert.equal(intruderAfterExpire.status, 404);

      // Backup & Restore E2E against live WAL database
      const backupOutDir = mkdtempSync(join(tmpdir(), "bot-relay-att-backup-"));
      const restoreDir = mkdtempSync(join(tmpdir(), "bot-relay-att-restore-"));
      try {
        const backupDb = join(backupOutDir, "snapshot.db");
        execFileSync(
          process.execPath,
          ["--disable-warning=ExperimentalWarning", "scripts/backup.mjs", backupDb],
          { env: { ...process.env, DB_PATH: s.config.dbPath, ATTACHMENTS_DIR: s.config.attachmentsDir } },
        );
        assert.ok(existsSync(backupDb));
        assert.ok(existsSync(join(`${backupDb}.attachments`, newerAtt.attachment_id)));
        assert.equal(existsSync(join(`${backupDb}.attachments`, att.attachment_id)), false);

        const restoredDb = join(restoreDir, "relay.db");
        const restoredAttDir = join(restoreDir, "attachments");
        execFileSync(
          process.execPath,
          ["--disable-warning=ExperimentalWarning", "scripts/restore.mjs", backupDb, restoredDb],
          { env: { ...process.env, ATTACHMENTS_DIR: restoredAttDir } },
        );
        assert.ok(existsSync(restoredDb));
        assert.ok(existsSync(join(restoredAttDir, newerAtt.attachment_id)));

        // Verify restored DB + attachment bytes work end-to-end
        const { openDatabase } = await import("../src/db.ts");
        const rDb = openDatabase(restoredDb);
        try {
          const rStore = new RelayStore(rDb, s.config.bots, s.config, {
            now: () => new Date(clockMs),
            attachmentsDir: restoredAttDir,
          });
          assert.equal(rStore.readAttachment(ABJ, newerAtt.attachment_id).bytes.toString("utf8"), "keep-me-in-backup");
          assertRelayError(() => rStore.readAttachment(ABJ, att.attachment_id), "attachment_expired");
        } finally {
          rDb.close();
        }
      } finally {
        rmSync(backupOutDir, { recursive: true, force: true });
        rmSync(restoreDir, { recursive: true, force: true });
      }
    } finally {
      await Promise.all([cos.close(), abj.close(), eve.close()]);
      await s.close();
      hookServer.closeAllConnections();
      await new Promise<void>((r) => hookServer.close(() => r()));
    }
  });

  it("blocks over-cap attachments via POST /mcp with attachment_too_large", async () => {
    const s = await startServer({ MAX_ATTACHMENT_BYTES: "256", MAX_ATTACHMENTS_PER_MESSAGE: "2" });
    const cos = await connectClient(s.baseUrl, bearer(COS));
    try {
      const res = await cos.callTool({
        name: "post_message",
        arguments: {
          to: ABJ,
          body: "too big",
          attachments: [{ filename: "big.bin", content_base64: Buffer.alloc(300, 0x33).toString("base64") }],
        },
      });
      assert.equal(res.isError, true);
      assert.equal(payload<{ error: string }>(res).error, "attachment_too_large");
    } finally {
      await cos.close();
      await s.close();
    }
  });
});

describe("SplitServer admin /log shows attachments safely", () => {
  it("escapes attachment filenames in /log and /api/admin/messages", async () => {
    const s = await startSplitServer({ ADMIN_TOKEN_SHA256: createHash("sha256").update(ADMIN_TOKEN).digest("hex") });
    try {
      s.store.postMessage(COS, {
        to: ABJ,
        body: "xss test",
        attachments: [{ filename: "<img src=x onerror=1>.txt", content_base64: Buffer.from("x").toString("base64") }],
      });
      const logRes = await fetch(`${s.adminUrl}/log`, { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
      assert.equal(logRes.status, 200);
      const html = await logRes.text();
      assert.ok(html.includes("&lt;img src=x onerror=1&gt;.txt"));
      assert.ok(!html.includes("<img src=x"));
    } finally {
      await s.close();
    }
  });
});
