import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, type JsonWebKey, type KeyObject } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { ADMIN_COOKIE_NAME, sha256 } from "../src/auth.ts";
import { CfAccessVerifier } from "../src/cf-access.ts";
import { ConfigError, loadConfig } from "../src/config.ts";
import { RelayError } from "../src/store.ts";
import { ADMIN_TOKEN, bearer, connectClient, makeHarness, payload, startSplitServer, testEnv } from "./helpers.ts";

interface TestRsaKey {
  kid: string;
  publicJwk: JsonWebKey & { kid: string; use: string; alg: string };
  privateKey: KeyObject;
}

function generateTestRsaKey(kid: string): TestRsaKey {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" }) as JsonWebKey;
  return {
    kid,
    publicJwk: { ...jwk, kid, use: "sig", alg: "RS256" },
    privateKey,
  };
}

function b64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function signJwt(
  key: TestRsaKey,
  claims: Record<string, unknown>,
  headerOverrides: Record<string, unknown> = {},
): string {
  const header = b64urlJson({ alg: "RS256", typ: "JWT", kid: key.kid, ...headerOverrides });
  const body = b64urlJson(claims);
  const input = `${header}.${body}`;
  const signer = createSign("RSA-SHA256");
  signer.update(input, "ascii");
  const sig = signer.sign(key.privateKey).toString("base64url");
  return `${input}.${sig}`;
}

async function startJwksServer(initialKeys: TestRsaKey[]): Promise<{
  url: string;
  setKeys: (keys: TestRsaKey[]) => void;
  close: () => Promise<void>;
}> {
  let keys = initialKeys;
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ keys: keys.map((k) => k.publicJwk) }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/cdn-cgi/access/certs`,
    setKeys(next) {
      keys = next;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("Human seat & Cloudflare Access config", () => {
  it("validates HUMAN_SEAT_ID and CF_ACCESS_* configuration", () => {
    assert.throws(() => loadConfig(testEnv({ HUMAN_SEAT_ID: "Invalid_Id" })), ConfigError);
    assert.throws(() => loadConfig(testEnv({ HUMAN_SEAT_ID: "relay" })), ConfigError);
    assert.throws(() => loadConfig(testEnv({ HUMAN_SEAT_ID: "chief-of-staff" })), ConfigError);
    assert.throws(
      () => loadConfig(testEnv({ HUMAN_SEAT_ID: "justin", HUMAN_DISPLAY_NAME: "x".repeat(101) })),
      ConfigError,
    );
    assert.throws(() => loadConfig(testEnv({ CF_ACCESS_TEAM_DOMAIN: "myteam.cloudflareaccess.com" })), ConfigError);
    assert.throws(() => loadConfig(testEnv({ CF_ACCESS_AUD: "aud-123" })), ConfigError);
    assert.throws(
      () => loadConfig(testEnv({ CF_ACCESS_TEAM_DOMAIN: "http://myteam.cloudflareaccess.com", CF_ACCESS_AUD: "aud-123" })),
      ConfigError,
    );

    const cfg = loadConfig(
      testEnv({
        HUMAN_SEAT_ID: "justin",
        HUMAN_DISPLAY_NAME: "Justin",
        CF_ACCESS_TEAM_DOMAIN: "myteam.cloudflareaccess.com/",
        CF_ACCESS_AUD: "aud-tag-xyz",
        CF_ACCESS_ALLOWED_EMAILS: " Justin@Example.com, admin@example.com ",
      }),
    );
    assert.deepEqual(cfg.humanSeat, { id: "justin", displayName: "Justin" });
    assert.deepEqual(cfg.cfAccess, {
      teamDomain: "https://myteam.cloudflareaccess.com",
      jwksUrl: "https://myteam.cloudflareaccess.com/cdn-cgi/access/certs",
      aud: "aud-tag-xyz",
      allowedEmails: ["justin@example.com", "admin@example.com"],
    });
  });
});

describe("CfAccessVerifier JWT checks", () => {
  it("verifies valid RS256 Access JWTs, supports key rotation, and rejects forged/wrong-AUD/expired tokens", async () => {
    const key1 = generateTestRsaKey("key-1");
    const key2 = generateTestRsaKey("key-2");
    const rogueKey = generateTestRsaKey("key-1");
    const jwks = await startJwksServer([key1]);
    let nowMs = 1_700_000_000_000;

    try {
      const verifier = new CfAccessVerifier(
        {
          teamDomain: "https://team.cloudflareaccess.com",
          jwksUrl: jwks.url,
          aud: "expected-aud",
          allowedEmails: ["justin@example.com"],
        },
        { now: () => nowMs, refreshCooldownMs: 5_000 },
      );

      const baseClaims = () => ({
        iss: "https://team.cloudflareaccess.com",
        aud: ["expected-aud"],
        sub: "user-123",
        email: "justin@example.com",
        iat: Math.floor(nowMs / 1000) - 10,
        exp: Math.floor(nowMs / 1000) + 300,
      });

      // Valid header JWT
      const validHeaderToken = signJwt(key1, baseClaims());
      const okHeader = await verifier.verifyHeaders({ "cf-access-jwt-assertion": validHeaderToken });
      assert.deepEqual(okHeader, {
        ok: true,
        source: "header",
        identity: {
          email: "justin@example.com",
          sub: "user-123",
          via: "cloudflare-access",
          iat: Math.floor(nowMs / 1000) - 10,
          exp: Math.floor(nowMs / 1000) + 300,
        },
      });

      // Valid cookie JWT fallback
      const okCookie = await verifier.verifyHeaders({ cookie: `other=1; CF_Authorization=${validHeaderToken}` });
      assert.equal(okCookie.ok, true);
      if (okCookie.ok) assert.equal(okCookie.source, "cookie");

      // Missing JWT
      assert.deepEqual(await verifier.verifyHeaders({}), { ok: false, reason: "missing_jwt" });

      // Unsupported alg ("none" and "HS256")
      const algNone = `${b64urlJson({ alg: "none", typ: "JWT" })}.${b64urlJson(baseClaims())}.sig`;
      assert.deepEqual(await verifier.verifyToken(algNone), { ok: false, reason: "unsupported_alg" });
      assert.deepEqual(
        await verifier.verifyToken(signJwt(key1, baseClaims(), { alg: "HS256" })),
        { ok: false, reason: "unsupported_alg" },
      );

      // Forged signature (signed with rogue RSA key matching same kid)
      const forged = signJwt(rogueKey, baseClaims());
      assert.deepEqual(await verifier.verifyToken(forged), { ok: false, reason: "invalid_signature" });

      // Wrong AUD
      assert.deepEqual(
        await verifier.verifyToken(signJwt(key1, { ...baseClaims(), aud: ["other-aud"] })),
        { ok: false, reason: "wrong_aud" },
      );

      // Wrong ISS
      assert.deepEqual(
        await verifier.verifyToken(signJwt(key1, { ...baseClaims(), iss: "https://evil.cloudflareaccess.com" })),
        { ok: false, reason: "wrong_iss" },
      );

      // Expired
      assert.deepEqual(
        await verifier.verifyToken(signJwt(key1, { ...baseClaims(), exp: Math.floor(nowMs / 1000) - 60 })),
        { ok: false, reason: "expired" },
      );

      // Future nbf
      assert.deepEqual(
        await verifier.verifyToken(signJwt(key1, { ...baseClaims(), nbf: Math.floor(nowMs / 1000) + 120 })),
        { ok: false, reason: "not_yet_valid" },
      );

      // Missing email (e.g. CF service token)
      assert.deepEqual(
        await verifier.verifyToken(signJwt(key1, { ...baseClaims(), email: undefined })),
        { ok: false, reason: "missing_email" },
      );

      // Disallowed email
      assert.deepEqual(
        await verifier.verifyToken(signJwt(key1, { ...baseClaims(), email: "attacker@example.com" })),
        { ok: false, reason: "email_not_allowed" },
      );

      // Key rotation: unknown kid triggers JWKS refresh after cooldown
      jwks.setKeys([key1, key2]);
      nowMs += 10_000;
      const rotatedToken = signJwt(key2, baseClaims());
      const rotatedRes = await verifier.verifyToken(rotatedToken);
      assert.equal(rotatedRes.ok, true);
    } finally {
      await jwks.close();
    }
  });
});

describe("Human seat Web Chat API, Cloudflare Access enforcement, and group/thread flows", () => {
  it("enforces Access JWT on /api/chat/*, supports 1:1/group/join flows, SSE, webhooks, and audit logging", async () => {
    const key = generateTestRsaKey("cf-main");
    const rogueKey = generateTestRsaKey("cf-main");
    const jwks = await startJwksServer([key]);

    // Webhook receiver for abjets-company to verify fan-out from human messages
    const webhookPayloads: Record<string, unknown>[] = [];
    const hookServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        webhookPayloads.push(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>);
        res.writeHead(200).end();
      });
    });
    await new Promise<void>((resolve) => hookServer.listen(0, "127.0.0.1", resolve));
    const hookPort = (hookServer.address() as AddressInfo).port;

    const gatewayKey = "gw-secret-cf-test";
    const s = await startSplitServer({
      HUMAN_SEAT_ID: "justin",
      HUMAN_DISPLAY_NAME: "Justin",
      ADMIN_TOKEN_SHA256: sha256(ADMIN_TOKEN).toString("hex"),
      ADMIN_GATEWAY_KEY: gatewayKey,
      CF_ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
      CF_ACCESS_AUD: "relay-chat-aud",
      CF_ACCESS_JWKS_URL: jwks.url,
      CF_ACCESS_ALLOWED_EMAILS: "justin@example.com",
      WEBHOOK_ALLOW_LOOPBACK: "true",
    });

    const cosClient = await connectClient(s.botUrl, bearer("chief-of-staff"));
    const abClient = await connectClient(s.botUrl, bearer("abjets-company"));

    const makeJwt = (claims: Record<string, unknown> = {}, signingKey = key) => {
      const nowSec = Math.floor(Date.now() / 1000);
      return signJwt(signingKey, {
        iss: "https://team.cloudflareaccess.com",
        aud: ["relay-chat-aud"],
        sub: "sub-justin",
        email: "justin@example.com",
        iat: nowSec - 5,
        exp: nowSec + 300,
        ...claims,
      });
    };

    try {
      // Configure webhook for abjets-company
      await abClient.callTool({
        name: "set_webhook",
        arguments: { url: `http://127.0.0.1:${hookPort}/hook` },
      });

      // Bot port must NOT expose /api/chat/* or human seat settings
      assert.equal((await fetch(`${s.botUrl}/api/chat/me`)).status, 404);
      assert.equal(
        (await fetch(`${s.botUrl}/api/chat/messages`, { method: "POST" })).status,
        404,
      );

      // Strictly reject missing JWT, bot bearer token, Admin Bearer token, and MODC gateway on /api/chat/* when CF Access is configured
      assert.equal((await fetch(`${s.adminUrl}/api/chat/me`)).status, 401);
      assert.equal(
        (await fetch(`${s.adminUrl}/api/chat/me`, { headers: bearer("chief-of-staff") })).status,
        401,
      );
      assert.equal(
        (await fetch(`${s.adminUrl}/api/chat/me`, { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } })).status,
        401,
      );
      assert.equal(
        (await fetch(`${s.adminUrl}/api/chat/me`, { headers: { "x-omarchy-gateway": gatewayKey } })).status,
        401,
      );

      // Reject forged JWT, wrong AUD, disallowed email
      assert.equal(
        (await fetch(`${s.adminUrl}/api/chat/me`, { headers: { "Cf-Access-Jwt-Assertion": makeJwt({}, rogueKey) } })).status,
        401,
      );
      assert.equal(
        (await fetch(`${s.adminUrl}/api/chat/me`, { headers: { "Cf-Access-Jwt-Assertion": makeJwt({ aud: ["wrong-aud"] }) } })).status,
        401,
      );
      assert.equal(
        (await fetch(`${s.adminUrl}/api/chat/me`, { headers: { "Cf-Access-Jwt-Assertion": makeJwt({ email: "other@example.com" }) } })).status,
        403,
      );

      const jwt = makeJwt();
      const cfHeaders = { "Cf-Access-Jwt-Assertion": jwt };

      // Cookie JWT mutations enforce X-Requested-With CSRF check
      const csrfFail = await fetch(`${s.adminUrl}/api/chat/messages`, {
        method: "POST",
        headers: { Cookie: `CF_Authorization=${jwt}`, "Content-Type": "application/json" },
        body: JSON.stringify({ to: "chief-of-staff", body: "csrf test" }),
      });
      assert.equal(csrfFail.status, 403);

      // Bots see human seat in list_peers
      const cosPeers = payload<{ self: string; peers: string[] }>(
        await cosClient.callTool({ name: "list_peers", arguments: {} }),
      );
      assert.ok(cosPeers.peers.includes("justin"));

      // Human GET /api/chat/me
      const meRes = await fetch(`${s.adminUrl}/api/chat/me`, { headers: cfHeaders });
      assert.equal(meRes.status, 200);
      const meJson = (await meRes.json()) as {
        enabled: boolean;
        seat: { id: string; display_name: string | null; source: string };
        auth: { via: string; identity: string };
        cf_access_enabled: boolean;
        peers: string[];
      };
      assert.equal(meJson.enabled, true);
      assert.equal(meJson.seat.id, "justin");
      assert.equal(meJson.seat.source, "env");
      assert.equal(meJson.auth.via, "cloudflare-access");
      assert.equal(meJson.auth.identity, "justin@example.com");
      assert.equal(meJson.cf_access_enabled, true);
      assert.ok(meJson.peers.includes("chief-of-staff"));
      assert.ok(meJson.peers.includes("abjets-company"));

      // Subscribe bot SSE (/events) for chief-of-staff and human SSE (/api/chat/events)
      const sseAbort = new AbortController();
      const humanSseRes = await fetch(`${s.adminUrl}/api/chat/events`, {
        headers: cfHeaders,
        signal: sseAbort.signal,
      });
      assert.equal(humanSseRes.status, 200);
      const humanReader = humanSseRes.body!.getReader();
      const decoder = new TextDecoder();
      let humanSseBuffer = "";
      const readHumanChunkUntil = async (needle: string): Promise<string> => {
        const deadline = Date.now() + 2000;
        while (!humanSseBuffer.includes(needle) && Date.now() < deadline) {
          const { value, done } = await humanReader.read();
          if (done) break;
          humanSseBuffer += decoder.decode(value, { stream: true });
        }
        return humanSseBuffer;
      };
      assert.ok((await readHumanChunkUntil("event: ready")).includes('"bot_id":"justin"'));

      // Human starts a 3-way group thread with chief-of-staff + abjets-company
      const postGroupRes = await fetch(`${s.adminUrl}/api/chat/messages`, {
        method: "POST",
        headers: { ...cfHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          to: ["chief-of-staff", "abjets-company"],
          subject: "Morning sync",
          body: "Status from both of you?",
        }),
      });
      assert.equal(postGroupRes.status, 201);
      const groupPost = (await postGroupRes.json()) as {
        message_id: string;
        thread_id: string;
        from: string;
        recipients: string[];
        joined_thread: boolean;
      };
      assert.equal(groupPost.from, "justin");
      assert.deepEqual(groupPost.recipients, ["abjets-company", "chief-of-staff"]);
      assert.equal(groupPost.joined_thread, false);

      // Bots receive human message via read_messages
      const cosInbox = payload<{ messages: { message_id: string; from: string; recipients: string[]; body: string }[] }>(
        await cosClient.callTool({ name: "read_messages", arguments: { mark_read: true } }),
      );
      assert.equal(cosInbox.messages.length, 1);
      assert.equal(cosInbox.messages[0]!.from, "justin");
      assert.equal(cosInbox.messages[0]!.body, "Status from both of you?");

      // Wait briefly for abjets-company webhook delivery
      await s.notifier.drain();
      assert.ok(
        webhookPayloads.some(
          (p) => p.event === "relay.message" && p.from === "justin" && p.message_id === groupPost.message_id,
        ),
      );

      // chief-of-staff replies in the group thread (to omitted) -> pushes to abjets-company and justin!
      const reply1 = payload<{ message_id: string; thread_id: string; recipients: string[] }>(
        await cosClient.callTool({
          name: "post_message",
          arguments: { thread_id: groupPost.thread_id, body: "All green from CoS" },
        }),
      );
      assert.deepEqual(reply1.recipients, ["abjets-company", "justin"]);

      // Human receives live SSE notification
      const sseText = await readHumanChunkUntil(reply1.message_id);
      assert.ok(sseText.includes(`"from":"chief-of-staff"`));

      // Human reads the thread (mark_read=true) and sees CoS's read_at and marks reply1 read
      const readThreadRes = await fetch(
        `${s.adminUrl}/api/chat/threads/${encodeURIComponent(groupPost.thread_id)}/messages?mark_read=true`,
        { headers: cfHeaders },
      );
      assert.equal(readThreadRes.status, 200);
      const readThreadJson = (await readThreadRes.json()) as {
        thread: { participants: string[]; is_participant: boolean };
        messages: { message_id: string; from: string; read_at: string | null }[];
        marked_read: number;
      };
      assert.equal(readThreadJson.thread.is_participant, true);
      assert.deepEqual(readThreadJson.thread.participants, ["abjets-company", "chief-of-staff", "justin"]);
      assert.equal(readThreadJson.marked_read, 1);
      assert.equal(readThreadJson.messages.length, 2);

      // Human acks reply1
      const ackRes = await fetch(`${s.adminUrl}/api/chat/ack`, {
        method: "POST",
        headers: { ...cfHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ message_ids: [reply1.message_id] }),
      });
      assert.equal(ackRes.status, 200);
      assert.deepEqual(await ackRes.json(), { acked: [reply1.message_id], not_found: [] });

      // Existing bot-to-bot thread: create one between chief-of-staff and abjets-company
      const botThread = payload<{ message_id: string; thread_id: string }>(
        await cosClient.callTool({
          name: "post_message",
          arguments: { to: "abjets-company", subject: "Bot-only", body: "Private bot chat" },
        }),
      );

      // In scope=mine, human does NOT see botThread yet
      const mineRes = await fetch(`${s.adminUrl}/api/chat/threads?scope=mine`, { headers: cfHeaders });
      const mineJson = (await mineRes.json()) as { threads: { thread_id: string }[] };
      assert.ok(!mineJson.threads.some((t) => t.thread_id === botThread.thread_id));

      // In scope=all, human DOES see botThread with is_participant=false
      const allRes = await fetch(`${s.adminUrl}/api/chat/threads?scope=all`, { headers: cfHeaders });
      const allJson = (await allRes.json()) as {
        threads: { thread_id: string; is_participant: boolean }[];
      };
      const foundBotThread = allJson.threads.find((t) => t.thread_id === botThread.thread_id);
      assert.ok(foundBotThread);
      assert.equal(foundBotThread.is_participant, false);

      // Human jumps into botThread by posting into it
      const joinRes = await fetch(`${s.adminUrl}/api/chat/messages`, {
        method: "POST",
        headers: { ...cfHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ thread_id: botThread.thread_id, body: "Justin jumping in!" }),
      });
      assert.equal(joinRes.status, 201);
      const joinJson = (await joinRes.json()) as { joined_thread: boolean; recipients: string[] };
      assert.equal(joinJson.joined_thread, true);
      assert.deepEqual(joinJson.recipients, ["abjets-company", "chief-of-staff"]);

      // Now subsequent reply by abjets-company with `to` omitted fans out to both chief-of-staff and justin
      const followUp = payload<{ recipients: string[] }>(
        await abClient.callTool({
          name: "post_message",
          arguments: { thread_id: botThread.thread_id, body: "Welcome Justin!" },
        }),
      );
      assert.deepEqual(followUp.recipients, ["chief-of-staff", "justin"]);

      // Verify human actions were written to the append-only audit log
      const audit = s.store.recentAudit(100, "justin");
      const tools = new Set(audit.map((a) => a.tool));
      assert.ok(tools.has("human.list_threads"));
      assert.ok(tools.has("human.read_thread"));
      assert.ok(tools.has("human.join_thread"));
      assert.ok(tools.has("human.post_message"));
      assert.ok(tools.has("human.ack"));
      assert.ok(audit.some((a) => a.tool === "human.post_message" && a.detail?.includes("email=justin@example.com")));

      // Verify rejected requests were also audited
      const allAudit = s.store.recentAudit(100);
      assert.ok(allAudit.some((a) => a.status === "unauthorized" && a.detail === "wrong_aud"));
      assert.ok(allAudit.some((a) => a.status === "forbidden" && a.detail === "email_not_allowed"));

      sseAbort.abort();
    } finally {
      await cosClient.close();
      await abClient.close();
      hookServer.closeAllConnections();
      await new Promise<void>((resolve) => hookServer.close(() => resolve()));
      await jwks.close();
      await s.close();
    }
  });

  it("supports DB human seat config with Admin auth fallback, reserves human ID from bots, and bounces deleted bot mail", async () => {
    const gatewayKey = "gw-fallback-secret";
    const s = await startSplitServer({
      ADMIN_TOKEN_SHA256: sha256(ADMIN_TOKEN).toString("hex"),
      ADMIN_GATEWAY_KEY: gatewayKey,
    });

    try {
      // Login via admin form for cookie auth test
      const loginRes = await fetch(`${s.adminUrl}/login`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `password=${encodeURIComponent(ADMIN_TOKEN)}`,
        redirect: "manual",
      });
      assert.equal(loginRes.status, 302);
      const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] ?? "";
      assert.ok(cookie.startsWith(`${ADMIN_COOKIE_NAME}=`));

      // Before setting human seat, GET /api/chat/me returns enabled: false and POST /api/chat/messages returns 409
      const uncfgMe = await fetch(`${s.adminUrl}/api/chat/me`, { headers: { Cookie: cookie } });
      assert.equal(uncfgMe.status, 200);
      assert.equal(((await uncfgMe.json()) as { enabled: boolean }).enabled, false);

      const uncfgPost = await fetch(`${s.adminUrl}/api/chat/messages`, {
        method: "POST",
        headers: { Cookie: cookie, "X-Requested-With": "bot-relay-ui", "Content-Type": "application/json" },
        body: JSON.stringify({ to: "chief-of-staff", body: "hello" }),
      });
      assert.equal(uncfgPost.status, 409);

      // Cannot assign human seat to an existing bot ID
      const conflictSeat = await fetch(`${s.adminUrl}/api/admin/settings/human-seat`, {
        method: "PUT",
        headers: { "x-omarchy-gateway": gatewayKey, "Content-Type": "application/json" },
        body: JSON.stringify({ id: "chief-of-staff" }),
      });
      assert.equal(conflictSeat.status, 409);

      // Configure human seat via Admin settings
      const setSeat = await fetch(`${s.adminUrl}/api/admin/settings/human-seat`, {
        method: "PUT",
        headers: { "x-omarchy-gateway": gatewayKey, "Content-Type": "application/json" },
        body: JSON.stringify({ id: "justin", display_name: "Justin" }),
      });
      assert.equal(setSeat.status, 200);
      assert.deepEqual(await setSeat.json(), {
        ok: true,
        human_seat: { id: "justin", display_name: "Justin", source: "db" },
      });

      // Bot tokens must NEVER access /api/chat/* even without CF Access
      assert.equal(
        (await fetch(`${s.adminUrl}/api/chat/me`, { headers: bearer("chief-of-staff") })).status,
        401,
      );

      // Cookie POST without X-Requested-With blocked by CSRF check
      const csrfBlocked = await fetch(`${s.adminUrl}/api/chat/messages`, {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ to: "chief-of-staff", body: "blocked" }),
      });
      assert.equal(csrfBlocked.status, 403);

      // Reserved human ID cannot be used for manual bot creation, locked invites, or /register
      const createBotConflict = await fetch(`${s.adminUrl}/api/admin/bots`, {
        method: "POST",
        headers: { "x-omarchy-gateway": gatewayKey, "Content-Type": "application/json" },
        body: JSON.stringify({ id: "justin" }),
      });
      assert.equal(createBotConflict.status, 409);
      assert.equal(((await createBotConflict.json()) as { error: string }).error, "reserved_human_seat");

      const lockedInviteConflict = await fetch(`${s.adminUrl}/api/admin/invites`, {
        method: "POST",
        headers: { "x-omarchy-gateway": gatewayKey, "Content-Type": "application/json" },
        body: JSON.stringify({ bot_id: "justin" }),
      });
      assert.equal(lockedInviteConflict.status, 409);

      const openInviteRes = await fetch(`${s.adminUrl}/api/admin/invites`, {
        method: "POST",
        headers: { "x-omarchy-gateway": gatewayKey, "Content-Type": "application/json" },
        body: JSON.stringify({ max_uses: 2 }),
      });
      const openInvite = (await openInviteRes.json()) as { code: string };
      const regConflict = await fetch(`${s.botUrl}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: openInvite.code, bot_id: "justin" }),
      });
      assert.equal(regConflict.status, 409);
      assert.equal(((await regConflict.json()) as { error: string }).error, "reserved_human_seat");

      // Create a DB bot, send a message from Justin to it, then delete the bot -> bounce sent back to Justin!
      const helperRes = await fetch(`${s.adminUrl}/api/admin/bots`, {
        method: "POST",
        headers: { "x-omarchy-gateway": gatewayKey, "Content-Type": "application/json" },
        body: JSON.stringify({ id: "ephemeral-bot" }),
      });
      assert.equal(helperRes.status, 201);

      const msgToHelper = await fetch(`${s.adminUrl}/api/chat/messages`, {
        method: "POST",
        headers: { Cookie: cookie, "X-Requested-With": "bot-relay-ui", "Content-Type": "application/json" },
        body: JSON.stringify({ to: "ephemeral-bot", subject: "Task", body: "Please do X" }),
      });
      assert.equal(msgToHelper.status, 201);
      const { thread_id } = (await msgToHelper.json()) as { thread_id: string };

      const delRes = await fetch(`${s.adminUrl}/api/admin/bots/ephemeral-bot`, {
        method: "DELETE",
        headers: { "x-omarchy-gateway": gatewayKey },
      });
      assert.equal(delRes.status, 200);
      const delJson = (await delRes.json()) as { unread_bounced: number; bounces_sent: number };
      assert.equal(delJson.unread_bounced, 1);
      assert.equal(delJson.bounces_sent, 1);

      // Justin sees the Undeliverable bounce message in the thread
      const threadMsgsRes = await fetch(
        `${s.adminUrl}/api/chat/threads/${encodeURIComponent(thread_id)}/messages`,
        { headers: { "x-omarchy-gateway": gatewayKey } },
      );
      assert.equal(threadMsgsRes.status, 200);
      const threadMsgs = (await threadMsgsRes.json()) as {
        messages: { from: string; subject: string | null }[];
      };
      assert.equal(threadMsgs.messages.length, 2);
      assert.equal(threadMsgs.messages[1]!.from, "relay");
      assert.match(threadMsgs.messages[1]!.subject ?? "", /^Undeliverable:/);

      // Store-level env seat cannot be overwritten via setHumanSeat
      const envHarness = makeHarness({ HUMAN_SEAT_ID: "justin" });
      try {
        assert.throws(
          () => envHarness.store.setHumanSeat({ id: "other" }),
          (err: unknown) => err instanceof RelayError && err.code === "managed_by_env",
        );
      } finally {
        envHarness.cleanup();
      }
    } finally {
      await s.close();
    }
  });
});
