import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ConfigError, loadConfig } from "../src/config.ts";
import { ADMIN_TOKEN, bearer, connectClient, payload, startServer, startSplitServer } from "./helpers.ts";

const JSON_HEADERS = { "Content-Type": "application/json" };

describe("self-service token rotation and recovery codes (Issue #6)", () => {
  it("parses and validates TOKEN_ROTATION_OVERLAP_SECONDS", () => {
    assert.equal(loadConfig({}).tokenOverlapSeconds, 300);
    assert.equal(loadConfig({ TOKEN_ROTATION_OVERLAP_SECONDS: "0" }).tokenOverlapSeconds, 0);
    assert.equal(loadConfig({ TOKEN_ROTATION_OVERLAP_SECONDS: "86400" }).tokenOverlapSeconds, 86400);

    for (const bad of ["-1", "86401", "12.5", "soon"]) {
      assert.throws(() => loadConfig({ TOKEN_ROTATION_OVERLAP_SECONDS: bad }), ConfigError, bad);
    }
  });

  it("supports MCP rotate_token with configurable overlap window, zero overlap, non-extending repeated rotation, and env rejection", async () => {
    let nowMs = Date.parse("2026-12-01T12:00:00.000Z");
    const s = await startServer(
      { VIEWER_TOKEN_SHA256: "", TOKEN_ROTATION_OVERLAP_SECONDS: "60" },
      { now: () => new Date(nowMs) },
    );

    try {
      const { code } = s.store.createInviteCode({ botId: "rot-bot" });
      const regRes = await fetch(`${s.baseUrl}/register`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ code }),
      });
      assert.equal(regRes.status, 201);
      const token1 = ((await regRes.json()) as { token: string }).token;

      // Rotate via MCP tool (uses default server overlap = 60s)
      let token2: string;
      const client1 = await connectClient(s.baseUrl, { Authorization: `Bearer ${token1}` });
      try {
        const rot = payload<{
          token_id: string;
          token: string;
          revoked_count: number;
          overlap_seconds: number;
          old_tokens_expire_at: string | null;
        }>(await client1.callTool({ name: "rotate_token", arguments: {} }));
        assert.match(rot.token_id, /^tok_/);
        assert.match(rot.token, /^relay_/);
        assert.notEqual(rot.token, token1);
        assert.equal(rot.revoked_count, 0);
        assert.equal(rot.overlap_seconds, 60);
        assert.equal(rot.old_tokens_expire_at, "2026-12-01T12:01:00.000Z");
        token2 = rot.token;
      } finally {
        await client1.close();
      }

      // Audit log contains exactly one rotate_token entry for that MCP call
      const mcpRotateAudits = s.store
        .recentAudit(50, "rot-bot")
        .filter((a) => a.tool === "rotate_token" && a.status === "ok");
      assert.equal(mcpRotateAudits.length, 1);
      assert.equal(mcpRotateAudits[0]!.detail, "overlap=60s");

      // Mid-overlap (+30s): both token1 and token2 authenticate on /me and /mcp
      nowMs += 30_000;
      assert.equal((await fetch(`${s.baseUrl}/me`, { headers: { Authorization: `Bearer ${token1}` } })).status, 200);
      assert.equal((await fetch(`${s.baseUrl}/me`, { headers: { Authorization: `Bearer ${token2}` } })).status, 200);
      assert.equal(s.store.listBots().find((b) => b.id === "rot-bot")?.active_tokens, 2);

      const clientOverlap = await connectClient(s.baseUrl, { Authorization: `Bearer ${token1}` });
      try {
        const peers = payload<{ self: string }>(await clientOverlap.callTool({ name: "list_peers", arguments: {} }));
        assert.equal(peers.self, "rot-bot");
      } finally {
        await clientOverlap.close();
      }

      // Past overlap (+31s => total 61s): token1 is rejected everywhere, token2 works, active_tokens drops to 1
      nowMs += 31_000;
      assert.equal((await fetch(`${s.baseUrl}/me`, { headers: { Authorization: `Bearer ${token1}` } })).status, 401);
      await assert.rejects(() => connectClient(s.baseUrl, { Authorization: `Bearer ${token1}` }));
      assert.equal((await fetch(`${s.baseUrl}/me`, { headers: { Authorization: `Bearer ${token2}` } })).status, 200);
      assert.equal(s.store.listBots().find((b) => b.id === "rot-bot")?.active_tokens, 1);

      // Repeated rotation must NOT extend an earlier token's expires_at:
      // Rotate token2 -> token3 with 10s overlap, then immediately token3 -> token4 with 120s overlap.
      let token3: string;
      let token4: string;
      const client2 = await connectClient(s.baseUrl, { Authorization: `Bearer ${token2}` });
      try {
        const rot2 = payload<{ token: string }>(
          await client2.callTool({ name: "rotate_token", arguments: { overlap_seconds: 10 } }),
        );
        token3 = rot2.token;
      } finally {
        await client2.close();
      }
      const client3 = await connectClient(s.baseUrl, { Authorization: `Bearer ${token3}` });
      try {
        const rot3 = payload<{ token: string }>(
          await client3.callTool({ name: "rotate_token", arguments: { overlap_seconds: 120 } }),
        );
        token4 = rot3.token;
      } finally {
        await client3.close();
      }

      // After 15s, token2 (10s overlap) is expired even though the second rotation used 120s; token3 and token4 work
      nowMs += 15_000;
      assert.equal((await fetch(`${s.baseUrl}/me`, { headers: { Authorization: `Bearer ${token2}` } })).status, 401);
      assert.equal((await fetch(`${s.baseUrl}/me`, { headers: { Authorization: `Bearer ${token3}` } })).status, 200);
      assert.equal((await fetch(`${s.baseUrl}/me`, { headers: { Authorization: `Bearer ${token4}` } })).status, 200);

      // Zero overlap revokes active tokens immediately
      let token5: string;
      const client4 = await connectClient(s.baseUrl, { Authorization: `Bearer ${token4}` });
      try {
        const rot4 = payload<{
          token: string;
          revoked_count: number;
          overlap_seconds: number;
          old_tokens_expire_at: string | null;
        }>(await client4.callTool({ name: "rotate_token", arguments: { overlap_seconds: 0 } }));
        assert.equal(rot4.revoked_count, 2); // token3 (still in 120s overlap) + token4
        assert.equal(rot4.overlap_seconds, 0);
        assert.equal(rot4.old_tokens_expire_at, null);
        token5 = rot4.token;
      } finally {
        await client4.close();
      }
      assert.equal((await fetch(`${s.baseUrl}/me`, { headers: { Authorization: `Bearer ${token3}` } })).status, 401);
      assert.equal((await fetch(`${s.baseUrl}/me`, { headers: { Authorization: `Bearer ${token4}` } })).status, 401);
      assert.equal((await fetch(`${s.baseUrl}/me`, { headers: { Authorization: `Bearer ${token5}` } })).status, 200);

      // Env-configured bot gets managed_by_env error when calling rotate_token
      const envClient = await connectClient(s.baseUrl, bearer("chief-of-staff"));
      try {
        const res = await envClient.callTool({ name: "rotate_token", arguments: {} });
        assert.equal(res.isError, true);
        assert.equal(payload<{ error: string }>(res).error, "managed_by_env");
      } finally {
        await envClient.close();
      }
    } finally {
      await s.close();
    }
  });

  it("supports HTTP POST /me/token/rotate and Admin rotate-token with overlap_seconds", async () => {
    const { sha256 } = await import("../src/auth.ts");
    let nowMs = Date.parse("2026-12-01T14:00:00.000Z");
    const s2 = await startSplitServer(
      {
        BOTS: "",
        VIEWER_TOKEN_SHA256: "",
        ADMIN_TOKEN_SHA256: sha256(ADMIN_TOKEN).toString("hex"),
      },
      { now: () => new Date(nowMs) },
    );
    try {
      const created = s2.store.createBot({ id: "http-rot-bot" });
      const tokA = created.token;

      // Invalid overlap_seconds rejected with 400
      const badOverlap = await fetch(`${s2.botUrl}/me/token/rotate`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tokA}`, ...JSON_HEADERS },
        body: JSON.stringify({ overlap_seconds: 1.5 }),
      });
      assert.equal(badOverlap.status, 400);
      assert.equal(((await badOverlap.json()) as { error: string }).error, "invalid_overlap");

      // Rotate with custom 45s overlap
      const rotRes = await fetch(`${s2.botUrl}/me/token/rotate`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tokA}`, ...JSON_HEADERS },
        body: JSON.stringify({ overlap_seconds: 45 }),
      });
      assert.equal(rotRes.status, 200);
      const rotJson = (await rotRes.json()) as { token: string; overlap_seconds: number; old_tokens_expire_at: string };
      assert.equal(rotJson.overlap_seconds, 45);
      const tokB = rotJson.token;

      // tokA still valid at +44s, rejected at +46s
      nowMs += 44_000;
      assert.equal((await fetch(`${s2.botUrl}/me`, { headers: { Authorization: `Bearer ${tokA}` } })).status, 200);
      nowMs += 2_000;
      assert.equal((await fetch(`${s2.botUrl}/me`, { headers: { Authorization: `Bearer ${tokA}` } })).status, 401);
      assert.equal((await fetch(`${s2.botUrl}/me`, { headers: { Authorization: `Bearer ${tokB}` } })).status, 200);

      // Admin rotate-token with explicit overlap_seconds respects overlap window
      const adminRot = await fetch(`${s2.adminUrl}/api/admin/bots/http-rot-bot/rotate-token`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, ...JSON_HEADERS },
        body: JSON.stringify({ overlap_seconds: 20 }),
      });
      assert.equal(adminRot.status, 200);
      const adminRotJson = (await adminRot.json()) as { token: string; overlap_seconds: number };
      assert.equal(adminRotJson.overlap_seconds, 20);
      assert.equal((await fetch(`${s2.botUrl}/me`, { headers: { Authorization: `Bearer ${tokB}` } })).status, 200);
      nowMs += 21_000;
      assert.equal((await fetch(`${s2.botUrl}/me`, { headers: { Authorization: `Bearer ${tokB}` } })).status, 401);
      assert.equal(
        (await fetch(`${s2.botUrl}/me`, { headers: { Authorization: `Bearer ${adminRotJson.token}` } })).status,
        200,
      );
    } finally {
      await s2.close();
    }
  });

  it("generates hash-only single-use recovery codes, redeems for same bot only, rejects reuse and cross-bot attempts, and audits everything", async () => {
    const { sha256 } = await import("../src/auth.ts");
    const s = await startSplitServer({
      ADMIN_TOKEN_SHA256: sha256(ADMIN_TOKEN).toString("hex"),
      VIEWER_TOKEN_SHA256: "",
    });
    const adminHeaders = { Authorization: `Bearer ${ADMIN_TOKEN}`, ...JSON_HEADERS };

    try {
      const botA = s.store.createBot({ id: "bot-a", displayName: "Bot A" });
      const botB = s.store.createBot({ id: "bot-b", displayName: "Bot B" });

      // Generate 3 recovery codes for bot-a via Admin API
      const genRes = await fetch(`${s.adminUrl}/api/admin/bots/bot-a/recovery-codes`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ count: 3 }),
      });
      assert.equal(genRes.status, 201);
      assert.equal(genRes.headers.get("cache-control"), "no-store");
      const gen = (await genRes.json()) as {
        bot_id: string;
        codes: string[];
        count: number;
        replaced_count: number;
        remaining: number;
        recover_url: string;
        curl_example: string;
      };
      assert.equal(gen.bot_id, "bot-a");
      assert.equal(gen.codes.length, 3);
      assert.equal(gen.count, 3);
      assert.equal(gen.replaced_count, 0);
      assert.equal(gen.remaining, 3);
      assert.match(gen.recover_url, /\/recover$/);
      assert.ok(gen.codes.every((c) => c.startsWith("rec_")));

      // GET /recovery-codes shows prefixes/status only (never full codes or hashes)
      const listRes = await fetch(`${s.adminUrl}/api/admin/bots/bot-a/recovery-codes`, {
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      assert.equal(listRes.status, 200);
      const listed = (await listRes.json()) as {
        bot_id: string;
        remaining: number;
        codes: Record<string, unknown>[];
      };
      assert.equal(listed.remaining, 3);
      assert.equal(listed.codes.length, 3);
      for (const item of listed.codes) {
        assert.equal(item.status, "active");
        assert.equal("code" in item, false);
        assert.equal("code_hash" in item, false);
      }

      // Neither plaintext recovery codes nor tokens are stored on disk
      s.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      for (const file of readdirSync(s.dir)) {
        if (file === ".relay.key") continue;
        const raw = readFileSync(join(s.dir, file)).toString("latin1");
        for (const c of gen.codes) {
          assert.ok(!raw.includes(c), `recovery code leaked in ${file}`);
        }
        assert.ok(!raw.includes(botA.token), `bearer token leaked in ${file}`);
      }

      // Attempt to redeem bot-a's recovery code for existing bot-b -> 400 bot_id_mismatch, code NOT consumed
      const crossExisting = await fetch(`${s.botUrl}/recover`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ code: gen.codes[0], bot_id: "bot-b" }),
      });
      assert.equal(crossExisting.status, 400);
      assert.equal(((await crossExisting.json()) as { error: string }).error, "bot_id_mismatch");
      assert.equal((await fetch(`${s.botUrl}/me`, { headers: { Authorization: `Bearer ${botB.token}` } })).status, 200);

      // Attempt to redeem bot-a's recovery code for a nonexistent bot -> 400 bot_id_mismatch, must NOT create bot
      const crossNew = await fetch(`${s.botUrl}/recover`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ code: gen.codes[0], bot_id: "brand-new-bot" }),
      });
      assert.equal(crossNew.status, 400);
      assert.equal(((await crossNew.json()) as { error: string }).error, "bot_id_mismatch");
      assert.equal(s.store.listBots().some((b) => b.id === "brand-new-bot"), false);

      // Attempt to pass recovery code to /register -> 401 invalid_invite_code, must NOT create bot
      const regAttempt = await fetch(`${s.botUrl}/register`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ code: gen.codes[0], bot_id: "brand-new-bot" }),
      });
      assert.equal(regAttempt.status, 401);
      assert.equal(s.store.listBots().some((b) => b.id === "brand-new-bot"), false);

      // Code #0 is still untouched and works for bot-a
      const rec0 = await fetch(`${s.botUrl}/recover`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ code: gen.codes[0], bot_id: "bot-a" }),
      });
      assert.equal(rec0.status, 200);
      assert.equal(rec0.headers.get("cache-control"), "no-store");
      const rec0Json = (await rec0.json()) as {
        bot_id: string;
        token: string;
        revoked_count: number;
        remaining_recovery_codes: number;
        mcp_url: string;
        events_url: string;
      };
      assert.equal(rec0Json.bot_id, "bot-a");
      assert.match(rec0Json.token, /^relay_/);
      assert.notEqual(rec0Json.token, botA.token);
      assert.equal(rec0Json.revoked_count, 1);
      assert.equal(rec0Json.remaining_recovery_codes, 2);
      assert.match(rec0Json.mcp_url, /\/mcp$/);
      assert.match(rec0Json.events_url, /\/events$/);

      // Old token for bot-a is revoked; new token works on /me and MCP
      assert.equal((await fetch(`${s.botUrl}/me`, { headers: { Authorization: `Bearer ${botA.token}` } })).status, 401);
      assert.equal(
        (await fetch(`${s.botUrl}/me`, { headers: { Authorization: `Bearer ${rec0Json.token}` } })).status,
        200,
      );
      const client = await connectClient(s.botUrl, { Authorization: `Bearer ${rec0Json.token}` });
      try {
        const peers = payload<{ self: string }>(await client.callTool({ name: "list_peers", arguments: {} }));
        assert.equal(peers.self, "bot-a");
      } finally {
        await client.close();
      }

      // Reusing code #0 fails with 403 recovery_code_used and does NOT revoke rec0Json.token
      const reuse = await fetch(`${s.botUrl}/recover`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ code: gen.codes[0] }),
      });
      assert.equal(reuse.status, 403);
      assert.equal(((await reuse.json()) as { error: string }).error, "recovery_code_used");
      assert.equal(
        (await fetch(`${s.botUrl}/me`, { headers: { Authorization: `Bearer ${rec0Json.token}` } })).status,
        200,
      );

      // Redeeming code #1 with bot_id omitted mints a token for bot-a only
      const rec1 = await fetch(`${s.botUrl}/recover`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ code: gen.codes[1] }),
      });
      assert.equal(rec1.status, 200);
      const rec1Json = (await rec1.json()) as { bot_id: string; remaining_recovery_codes: number };
      assert.equal(rec1Json.bot_id, "bot-a");
      assert.equal(rec1Json.remaining_recovery_codes, 1);

      // Check audit log entries and verify no plaintext recovery codes leaked there
      const auditA = s.store.recentAudit(50, "bot-a");
      assert.ok(auditA.some((a) => a.tool === "admin.generate_recovery_codes" && a.status === "ok"));
      assert.ok(auditA.some((a) => a.tool === "recover_token" && a.status === "ok"));
      assert.ok(auditA.some((a) => a.tool === "POST /recover" && a.status === "forbidden" && a.detail === "bot_id_mismatch"));
      assert.ok(auditA.some((a) => a.tool === "POST /recover" && a.status === "forbidden" && a.detail === "recovery_code_used"));
      for (const a of auditA) {
        for (const c of gen.codes) {
          assert.ok(!(a.detail ?? "").includes(c), "audit detail must not contain plaintext recovery code");
        }
      }

      // replace_existing: false appends up to 20, rejects exceeding 20
      const add19 = await fetch(`${s.adminUrl}/api/admin/bots/bot-a/recovery-codes`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ count: 19, replace_existing: false }),
      });
      assert.equal(add19.status, 201);
      assert.equal(((await add19.json()) as { remaining: number }).remaining, 20);
      const overflow = await fetch(`${s.adminUrl}/api/admin/bots/bot-a/recovery-codes`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ count: 1, replace_existing: false }),
      });
      assert.equal(overflow.status, 400);
      assert.equal(((await overflow.json()) as { error: string }).error, "too_many_recovery_codes");

      // Regenerating with replace_existing: true revokes the 20 existing unused codes
      const regen = await fetch(`${s.adminUrl}/api/admin/bots/bot-a/recovery-codes`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ count: 2 }),
      });
      assert.equal(regen.status, 201);
      const regenJson = (await regen.json()) as { replaced_count: number; remaining: number; codes: string[] };
      assert.equal(regenJson.replaced_count, 20);
      assert.equal(regenJson.remaining, 2);

      // Replaced code #2 now rejected as invalid_recovery_code (401)
      assert.equal(
        (
          await fetch(`${s.botUrl}/recover`, {
            method: "POST",
            headers: JSON_HEADERS,
            body: JSON.stringify({ code: gen.codes[2] }),
          })
        ).status,
        401,
      );

      // DELETE /recovery-codes revokes remaining unused codes
      const delRes = await fetch(`${s.adminUrl}/api/admin/bots/bot-a/recovery-codes`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      assert.equal(delRes.status, 200);
      assert.equal(((await delRes.json()) as { revoked_count: number }).revoked_count, 2);

      // Revoked bot: generate fresh codes then revoke bot -> recovery code is rejected
      const freshGen = s.store.generateRecoveryCodes("bot-a", { count: 1 });
      s.store.revokeBot("bot-a");
      const revokedAttempt = await fetch(`${s.botUrl}/recover`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ code: freshGen.codes[0] }),
      });
      assert.equal(revokedAttempt.status, 401);

      // Even if a recovery_codes row remained unrevoked while the bot is revoked, redemption returns 409 bot_revoked
      s.db.prepare("UPDATE recovery_codes SET revoked_at = NULL WHERE bot_id = 'bot-a' AND used_at IS NULL").run();
      const revokedBotAttempt = await fetch(`${s.botUrl}/recover`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ code: freshGen.codes[0] }),
      });
      assert.equal(revokedBotAttempt.status, 409);
      assert.equal(((await revokedBotAttempt.json()) as { error: string }).error, "bot_revoked");

      // Env-configured bot rejects recovery-code generation/revocation with 409 managed_by_env
      const envPost = await fetch(`${s.adminUrl}/api/admin/bots/chief-of-staff/recovery-codes`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ count: 2 }),
      });
      assert.equal(envPost.status, 409);
      assert.equal(((await envPost.json()) as { error: string }).error, "managed_by_env");
    } finally {
      await s.close();
    }
  });

  it("rate-limits POST /recover per IP", async () => {
    const limited = await startServer({ BOTS: "", REGISTER_RATE_LIMIT_PER_MINUTE: "2" });
    try {
      for (let i = 0; i < 2; i++) {
        const res = await fetch(`${limited.baseUrl}/recover`, {
          method: "POST",
          headers: JSON_HEADERS,
          body: JSON.stringify({ code: "rec_wrong" }),
        });
        assert.equal(res.status, 401);
      }
      const blocked = await fetch(`${limited.baseUrl}/recover`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ code: "rec_wrong" }),
      });
      assert.equal(blocked.status, 429);
      assert.ok(limited.store.recentAudit(20).some((a) => a.tool === "POST /recover" && a.status === "rate_limited"));
    } finally {
      await limited.close();
    }
  });
});
