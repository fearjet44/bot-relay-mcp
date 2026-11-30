import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { bearer, rpc, startServer, TOKENS, VIEWER_TOKEN, type ServerHarness } from "./helpers.ts";

const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "curl", version: "0" } },
};

describe("HTTP surface", () => {
  let s: ServerHarness;
  before(async () => {
    s = await startServer();
  });
  after(async () => {
    await s.close();
  });

  it("GET /healthz needs no auth and returns no data", async () => {
    const res = await fetch(`${s.baseUrl}/healthz`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "ok" });
  });

  it("POST /mcp rejects a missing token with 401", async () => {
    const res = await rpc(s.baseUrl, {}, INIT);
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate") ?? "", /^Bearer/);
    const body = (await res.json()) as { error: { message: string } };
    assert.equal(body.error.message, "Unauthorized");
  });

  it("POST /mcp rejects a bad token, a non-Bearer scheme, and the viewer token", async () => {
    const attempts: Record<string, string>[] = [
      { Authorization: "Bearer relay_not-a-real-token" },
      { Authorization: `Basic ${Buffer.from(`x:${TOKENS["chief-of-staff"]}`).toString("base64")}` },
      { Authorization: `Bearer ${VIEWER_TOKEN}` },
      { "X-Relay-Token": "relay_wrong" },
    ];
    for (const headers of attempts) {
      const res = await rpc(s.baseUrl, headers, INIT);
      assert.equal(res.status, 401, JSON.stringify(Object.keys(headers)));
    }
  });

  it("POST /mcp accepts a valid bearer token and reports serverInfo 0.2.0", async () => {
    const res = await rpc(s.baseUrl, bearer("chief-of-staff"), INIT);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { result: { serverInfo: { name: string; version: string } } };
    assert.equal(body.result.serverInfo.name, "bot-relay");
    assert.equal(body.result.serverInfo.version, "0.2.0");
  });

  it("POST /mcp accepts X-Relay-Token even when Authorization carries something else", async () => {
    const res = await rpc(
      s.baseUrl,
      {
        Authorization: '{"cf-access-client-id":"id.access","cf-access-client-secret":"secret"}',
        "X-Relay-Token": TOKENS["abjets-company"],
      },
      INIT,
    );
    assert.equal(res.status, 200);
  });

  it("unauthenticated attempts are audited without the presented token", async () => {
    await rpc(s.baseUrl, { Authorization: "Bearer relay_leak-canary" }, INIT);
    const entries = s.store.recentAudit(50).filter((e) => e.status === "unauthorized");
    assert.ok(entries.length > 0);
    assert.ok(entries.every((e) => e.bot_id === null));
    const dump = JSON.stringify(s.store.recentAudit(500));
    assert.ok(!dump.includes("relay_leak-canary"));
    assert.ok(!dump.includes(TOKENS["chief-of-staff"]));
  });

  it("GET and DELETE /mcp return 405 for authenticated bots, 401 otherwise", async () => {
    assert.equal((await rpc(s.baseUrl, bearer("chief-of-staff"), undefined, "GET")).status, 405);
    assert.equal((await rpc(s.baseUrl, bearer("chief-of-staff"), undefined, "DELETE")).status, 405);
    assert.equal((await rpc(s.baseUrl, {}, undefined, "GET")).status, 401);
  });

  it("rejects malformed JSON with 400", async () => {
    const res = await fetch(`${s.baseUrl}/mcp`, {
      method: "POST",
      headers: { ...bearer("chief-of-staff"), "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: "{not json",
    });
    assert.equal(res.status, 400);
  });

  describe("GET /log viewer", () => {
    it("requires the viewer token", async () => {
      const res = await fetch(`${s.baseUrl}/log`);
      assert.equal(res.status, 401);
      assert.match(res.headers.get("www-authenticate") ?? "", /^Basic/);
      assert.equal((await fetch(`${s.baseUrl}/log`, { headers: bearer("chief-of-staff") })).status, 401);
    });

    it("renders escaped HTML for Bearer and Basic auth", async () => {
      s.store.postMessage("chief-of-staff", { to: "abjets-company", body: "<script>alert(1)</script>", subject: "x&y" });
      const viaBearer = await fetch(`${s.baseUrl}/log`, { headers: { Authorization: `Bearer ${VIEWER_TOKEN}` } });
      assert.equal(viaBearer.status, 200);
      assert.match(viaBearer.headers.get("content-type") ?? "", /text\/html/);
      assert.match(viaBearer.headers.get("content-security-policy") ?? "", /default-src 'none'/);
      const html = await viaBearer.text();
      assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
      assert.ok(!html.includes("<script>"));
      assert.ok(html.includes("x&amp;y"));
      assert.ok(html.includes("Audit log"));

      const basic = Buffer.from(`justin:${VIEWER_TOKEN}`).toString("base64");
      const viaBasic = await fetch(`${s.baseUrl}/log`, { headers: { Authorization: `Basic ${basic}` } });
      assert.equal(viaBasic.status, 200);
    });

    it("only supports GET", async () => {
      const res = await fetch(`${s.baseUrl}/log`, { method: "POST", headers: { Authorization: `Bearer ${VIEWER_TOKEN}` } });
      assert.equal(res.status, 404);
    });
  });
});

describe("HTTP surface with the viewer disabled", () => {
  it("returns 404 for /log when VIEWER_TOKEN_SHA256 is unset", async () => {
    const s = await startServer({ VIEWER_TOKEN_SHA256: "" });
    try {
      const res = await fetch(`${s.baseUrl}/log`, { headers: { Authorization: `Bearer ${VIEWER_TOKEN}` } });
      assert.equal(res.status, 404);
    } finally {
      await s.close();
    }
  });
});

describe("Gated web UI listener (:8081)", () => {
  it("serves setup page with derived tokens when BOTS is unset and authenticates them on /mcp", async () => {
    const s = await startServer({
      BOTS: "",
      APP_SEED_32: "0123456789abcdef0123456789abcdef",
      MCP_PUBLIC_PORT: "8780",
      VIEWER_TOKEN_SHA256: "",
    });
    try {
      const health = await fetch(`${s.webUrl}/healthz`);
      assert.equal(health.status, 200);

      const setupRes = await fetch(`${s.webUrl}/`);
      assert.equal(setupRes.status, 200);
      assert.equal(setupRes.headers.get("x-frame-options"), null);
      const html = await setupRes.text();
      assert.ok(html.includes("bot-a"));
      assert.ok(html.includes("bot-b"));
      assert.ok(html.includes(":8780/mcp"));
      const tokenA = s.config.derivedTokens.get("bot-a")!;
      assert.ok(html.includes(tokenA));

      // Derived token works on the MCP listener
      const mcpRes = await rpc(s.baseUrl, { Authorization: `Bearer ${tokenA}` }, INIT);
      assert.equal(mcpRes.status, 200);

      // /mcp is NOT mounted on the web UI listener
      const wrongPort = await rpc(s.webUrl, { Authorization: `Bearer ${tokenA}` }, INIT);
      assert.equal(wrongPort.status, 404);

      // /log works on the gated web UI listener even when VIEWER_TOKEN_SHA256 is unset
      const logRes = await fetch(`${s.webUrl}/log`);
      assert.equal(logRes.status, 200);
      const logHtml = await logRes.text();
      assert.ok(logHtml.includes("Audit log"));
      assert.ok(logHtml.includes('href="/"'));
    } finally {
      await s.close();
    }
  });

  it("does not display plaintext tokens on setup page when explicit BOTS hashes are set", async () => {
    const s = await startServer({ MCP_PUBLIC_PORT: "8780" });
    try {
      const setupRes = await fetch(`${s.webUrl}/`);
      assert.equal(setupRes.status, 200);
      const html = await setupRes.text();
      assert.ok(html.includes("chief-of-staff"));
      assert.ok(html.includes("Explicit <code>BOTS</code> hashes"));
      assert.ok(!html.includes(TOKENS["chief-of-staff"]));
    } finally {
      await s.close();
    }
  });
});
