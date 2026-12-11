import { createHash } from "node:crypto";
import express, { type NextFunction, type Request, type Response, Router } from "express";
import { buildContentDisposition } from "./attachments.ts";
import {
  ADMIN_COOKIE_NAME,
  authenticateAdmin,
  extractViewerToken,
  signAdminSession,
  tokenMatchesHash,
  type AdminAuthMethod,
} from "./auth.ts";
import { CfAccessVerifier, type CfAccessIdentity } from "./cf-access.ts";
import type { Config } from "./config.ts";
import type { EventHub } from "./events.ts";
import { SERVER_VERSION } from "./mcp.ts";
import type { Notifier } from "./notify.ts";
import { RateLimiter } from "./ratelimit.ts";
import { RelayError, type AttachmentData, type AttachmentInput, type MessageMeta, type RelayStore } from "./store.ts";
import { ADMIN_CSS, ADMIN_JS, renderAdminPage, renderLoginPage } from "./ui/admin.ts";
import { renderLogPage } from "./viewer.ts";

/** Accept both current and legacy X-Requested-With headers on UI cookie mutations. */
function isUiRequest(req: Request): boolean {
  const header = req.headers["x-requested-with"];
  return header === "botcomms-ui" || header === "bot-relay-ui";
}

export interface AdminRouterDeps {
  config: Config;
  store: RelayStore;
  notifier?: Notifier | undefined;
  events?: EventHub | undefined;
  sessionSecret: Buffer;
  /** True when mounted on the dedicated admin listener or when gateway auth is explicitly allowed. */
  allowGatewayAuth: boolean;
  /** Optional DB-stored hash from zero-config first boot. */
  fallbackAdminTokenHash?: Buffer | undefined;
}

interface HumanChatAuth {
  via: string;
  identity: string;
  sub: string | null;
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export function resolvePublicBaseUrl(
  config: Config,
  req: Request,
  store?: Pick<RelayStore, "getPublicUrlOverride">,
): string {
  const override = store?.getPublicUrlOverride();
  if (override) return override;
  if (config.publicUrl) return config.publicUrl;
  const host = req.headers.host || `127.0.0.1:${config.port}`;
  const isTls = Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
  return `${isTls ? "https" : "http"}://${host}`;
}

export function relayErrorStatus(code: string): number {
  switch (code) {
    case "invalid_invite_code":
    case "invalid_recovery_code":
      return 401;
    case "invite_expired":
    case "invite_exhausted":
    case "recovery_code_used":
    case "verified_access_required":
      return 403;
    case "unknown_bot":
    case "invite_not_found":
    case "thread_not_found":
    case "message_not_found":
    case "attachment_not_found":
      return 404;
    case "attachment_expired":
      return 410;
    case "attachment_too_large":
    case "body_too_large":
      return 413;
    case "bot_already_exists":
    case "managed_by_env":
    case "bot_revoked":
    case "reserved_human_seat":
    case "human_seat_not_configured":
      return 409;
    case "attachment_corrupted":
      return 500;
    case "attachments_disabled":
      return 503;
    default:
      return 400;
  }
}

export function sendAttachmentResponse(res: Response, att: AttachmentData): void {
  res.set({
    "Content-Type": att.content_type,
    "Content-Length": String(att.size_bytes),
    "Content-Disposition": buildContentDisposition(att.filename),
    "X-Attachment-Sha256": att.sha256,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
  });
  res.status(200).send(att.bytes);
}

function setSecurityHeaders(res: Response, allowAssets = false): void {
  res.set({
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": allowAssets
      ? "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'"
      : "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  });
}

function buildCookieHeader(value: string, maxAgeSeconds: number, secure: boolean): string {
  const parts = [
    `${ADMIN_COOKIE_NAME}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function createAdminRouter(deps: AdminRouterDeps): Router {
  const { config, store } = deps;
  const router = Router();
  const loginLimiter = new RateLimiter(10);
  const cfVerifier = config.cfAccess ? new CfAccessVerifier(config.cfAccess) : undefined;

  const effectiveAdminHash = (): Buffer | undefined => config.adminTokenHash ?? deps.fallbackAdminTokenHash;
  const isAdminEnabled = (): boolean =>
    Boolean(effectiveAdminHash() || (deps.allowGatewayAuth && config.adminGatewayKey) || cfVerifier);

  const resolveAdminAuth = async (
    req: Request,
  ): Promise<{ method: AdminAuthMethod; cfIdentity?: CfAccessIdentity; viaCookie: boolean } | null> => {
    if (!isAdminEnabled()) return null;
    const method = authenticateAdmin(req.headers, {
      gatewayKey: config.adminGatewayKey,
      allowGateway: deps.allowGatewayAuth,
      adminTokenHash: effectiveAdminHash(),
      sessionSecret: deps.sessionSecret,
    });
    if (method) {
      return { method, viaCookie: method === "cookie" };
    }
    if (cfVerifier) {
      const verified = await cfVerifier.verifyHeaders(req.headers);
      if (verified.ok) {
        return {
          method: "cf-access",
          cfIdentity: verified.identity,
          viaCookie: verified.source === "cookie",
        };
      }
    }
    return null;
  };

  // Static assets (CSS & JS)
  router.get("/assets/admin.css", (_req, res) => {
    res.set({ "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" });
    res.type("text/css").send(ADMIN_CSS);
  });
  router.get("/assets/admin.js", (_req, res) => {
    res.set({ "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" });
    res.type("application/javascript").send(ADMIN_JS);
  });

  // Login / Logout for standalone browser sessions
  router.get("/login", async (req, res) => {
    if (!isAdminEnabled()) {
      res.status(404).type("text/plain").send("Not found");
      return;
    }
    if (await resolveAdminAuth(req)) {
      res.redirect(302, "/");
      return;
    }
    setSecurityHeaders(res, true);
    if (!effectiveAdminHash()) {
      res.status(401).type("text/plain").send("Admin authentication required via Cloudflare Access or gateway.");
      return;
    }
    res.type("text/html").send(renderLoginPage());
  });

  router.post("/login", express.urlencoded({ extended: false, limit: "16kb" }), (req, res) => {
    if (!isAdminEnabled()) {
      res.status(404).type("text/plain").send("Not found");
      return;
    }
    setSecurityHeaders(res, true);
    const ip = req.socket.remoteAddress || "unknown";
    if (!loginLimiter.tryConsume(ip)) {
      store.audit(null, "POST /login", [], "rate_limited");
      res.status(429).type("text/html").send(renderLoginPage("Too many sign-in attempts. Please wait a minute."));
      return;
    }
    const password = typeof (req.body as Record<string, unknown> | undefined)?.password === "string"
      ? String((req.body as Record<string, unknown>).password)
      : undefined;
    const adminHash = effectiveAdminHash();
    if (!adminHash || !tokenMatchesHash(password, adminHash)) {
      store.audit(null, "POST /login", [], "unauthorized");
      res.status(401).type("text/html").send(renderLoginPage("Invalid admin password or token."));
      return;
    }
    const isSecure = Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
    const token = signAdminSession(deps.sessionSecret, Date.now() + SESSION_TTL_MS);
    res.set("Set-Cookie", buildCookieHeader(token, Math.floor(SESSION_TTL_MS / 1000), isSecure));
    store.audit(null, "POST /login", [], "ok");
    res.redirect(302, "/");
  });

  router.post("/logout", (req, res) => {
    const isSecure = Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
    res.set("Set-Cookie", buildCookieHeader("", 0, isSecure));
    res.status(200).json({ ok: true });
  });

  // Main Admin Dashboard HTML
  router.get("/", async (req, res) => {
    if (!isAdminEnabled()) {
      res.status(404).type("text/plain").send("Not found");
      return;
    }
    const auth = await resolveAdminAuth(req);
    if (!auth) {
      if (effectiveAdminHash()) {
        res.redirect(302, "/login");
      } else {
        setSecurityHeaders(res, false);
        res.status(401).type("text/plain").send("Authentication required");
      }
      return;
    }
    setSecurityHeaders(res, true);
    res.type("text/html").send(renderAdminPage(config.publicHostname));
  });

  // Legacy /log viewer (accepts VIEWER_TOKEN_SHA256 OR valid Admin auth)
  router.get("/log", async (req, res) => {
    const hasViewer = Boolean(config.viewerTokenHash);
    if (!hasViewer && !isAdminEnabled()) {
      res.status(404).type("text/plain").send("Not found");
      return;
    }
    res.set("Cache-Control", "no-store");
    const viewerOk = hasViewer && tokenMatchesHash(extractViewerToken(req.headers), config.viewerTokenHash);
    const adminOk = (await resolveAdminAuth(req)) !== null;
    if (!viewerOk && !adminOk) {
      store.audit(null, "GET /log", [], "unauthorized");
      res.set("WWW-Authenticate", 'Basic realm="botcomms log", charset="UTF-8"');
      res.status(401).type("text/plain").send("Unauthorized");
      return;
    }
    const requested = Number(req.query.limit ?? 100);
    const limit = Number.isInteger(requested) ? Math.max(1, Math.min(500, requested)) : 100;
    store.audit(null, "GET /log", [], "ok");
    setSecurityHeaders(res, false);
    res.type("text/html").send(
      renderLogPage({
        hostname: config.publicHostname,
        messages: store.recentMessages(limit),
        audit: store.recentAudit(limit),
        generatedAt: new Date().toISOString(),
      }),
    );
  });

  // Admin JSON API middleware
  const requireAdminApi = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    res.set("Cache-Control", "no-store");
    if (!isAdminEnabled()) {
      res.status(404).json({ error: "not_found", message: "Admin API disabled" });
      return;
    }
    const auth = await resolveAdminAuth(req);
    if (!auth) {
      store.audit(null, `${req.method} ${req.path}`, [], "unauthorized");
      res.set("WWW-Authenticate", 'Bearer realm="botcomms-admin"');
      res.status(401).json({ error: "unauthorized", message: "Admin authentication required" });
      return;
    }
    // Require explicit custom header on browser cookie mutations to block CSRF
    if (auth.viaCookie && req.method !== "GET" && req.method !== "HEAD") {
      if (!isUiRequest(req)) {
        res.status(403).json({ error: "csrf_required", message: "Missing X-Requested-With header" });
        return;
      }
    }
    res.locals.adminAuthMethod = auth.method;
    next();
  };

  const jsonBody = express.json({ limit: "64kb" });

  function handleAdmin(fn: (req: Request, res: Response) => void | Promise<void>) {
    return async (req: Request, res: Response): Promise<void> => {
      try {
        await fn(req, res);
      } catch (err) {
        if (err instanceof RelayError) {
          res.status(relayErrorStatus(err.code)).json({ error: err.code, message: err.message });
          return;
        }
        console.error(`admin ${req.method} ${req.path} failed:`, err instanceof Error ? err.message : err);
        res.status(500).json({ error: "internal_error", message: "Internal error" });
      }
    };
  }

  router.get(
    "/api/admin/overview",
    requireAdminApi,
    handleAdmin((req, res) => {
      const override = store.getPublicUrlOverride();
      const defaultBase = resolvePublicBaseUrl(config, req);
      const base = override ?? defaultBase;
      const source = override ? "db" : config.publicUrl ? "env" : "request";
      const seat = store.getHumanSeat();
      res.json({
        server: {
          version: SERVER_VERSION,
          public_url: base,
          public_url_override: override,
          public_url_source: source,
          default_public_url: defaultBase,
          mcp_url: `${base}/mcp`,
          events_url: `${base}/events`,
          register_url: `${base}/register`,
          recover_url: `${base}/recover`,
          split_port: config.adminPort !== undefined,
          auth_method: res.locals.adminAuthMethod,
          cf_access_enabled: Boolean(config.cfAccess),
        },
        human_seat: seat,
        human_unread_count: seat ? store.unreadCount(seat.id) : 0,
        bots: store.listBots(),
        sse_connections: deps.events?.connectedCounts() ?? {},
        invites: store.listInviteCodes(),
        messages: store.recentMessages(100),
        audit: store.recentAudit(100),
      });
    }),
  );

  router.put(
    "/api/admin/settings/human-seat",
    requireAdminApi,
    jsonBody,
    handleAdmin((req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (body.id !== undefined && body.id !== null && typeof body.id !== "string") {
        res.status(400).json({ error: "invalid_bot_id", message: "id must be a string or null" });
        return;
      }
      if (body.display_name !== undefined && body.display_name !== null && typeof body.display_name !== "string") {
        res.status(400).json({ error: "invalid_display_name", message: "display_name must be a string or null" });
        return;
      }
      const seat = store.setHumanSeat({
        id: body.id ?? null,
        displayName: body.display_name,
      });
      res.json({ ok: true, human_seat: seat });
    }),
  );

  router.put(
    "/api/admin/settings/public-url",
    requireAdminApi,
    jsonBody,
    handleAdmin((req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const raw = body.public_url;
      if (raw !== undefined && raw !== null && typeof raw !== "string") {
        store.audit(null, "admin.set_public_url", [], "error", "invalid_public_url");
        res.status(400).json({ error: "invalid_public_url", message: "public_url must be a string or null" });
        return;
      }
      try {
        const override = store.setPublicUrlOverride(raw);
        store.audit(null, "admin.set_public_url", [], "ok", override ?? "default");
        const defaultBase = resolvePublicBaseUrl(config, req);
        const base = override ?? defaultBase;
        const source = override ? "db" : config.publicUrl ? "env" : "request";
        res.json({
          ok: true,
          public_url: base,
          public_url_override: override,
          public_url_source: source,
          default_public_url: defaultBase,
          mcp_url: `${base}/mcp`,
          events_url: `${base}/events`,
          register_url: `${base}/register`,
          recover_url: `${base}/recover`,
        });
      } catch (err) {
        if (err instanceof RelayError) {
          store.audit(null, "admin.set_public_url", [], "error", err.code);
        }
        throw err;
      }
    }),
  );

  router.get(
    "/api/admin/bots",
    requireAdminApi,
    handleAdmin((_req, res) => {
      res.json({ bots: store.listBots(), sse_connections: deps.events?.connectedCounts() ?? {} });
    }),
  );

  router.post(
    "/api/admin/bots",
    requireAdminApi,
    jsonBody,
    handleAdmin((req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (typeof body.id !== "string" || !body.id.trim()) {
        res.status(400).json({ error: "invalid_bot_id", message: "id is required" });
        return;
      }
      const created = store.createBot({
        id: body.id,
        displayName: typeof body.display_name === "string" ? body.display_name : undefined,
        webhookUrl: typeof body.webhook_url === "string" ? body.webhook_url : undefined,
        webhookSecret: typeof body.webhook_secret === "string" ? body.webhook_secret : undefined,
      });
      res.status(201).json(created);
    }),
  );

  router.put(
    "/api/admin/bots/:id/webhook",
    requireAdminApi,
    jsonBody,
    handleAdmin((req, res) => {
      const botId = String(req.params.id ?? "");
      const body = (req.body ?? {}) as Record<string, unknown>;
      const url = body.url === null ? null : typeof body.url === "string" ? body.url : null;
      const secret = body.secret === undefined ? undefined : body.secret === null ? null : String(body.secret);
      const enabled = typeof body.enabled === "boolean" ? body.enabled : undefined;
      const info = store.setWebhook(botId, { url, secret, enabled });
      store.audit(botId, "admin.set_webhook", [], "ok");
      res.json(info);
    }),
  );

  router.post(
    "/api/admin/bots/:id/webhook/test",
    requireAdminApi,
    handleAdmin(async (req, res) => {
      const botId = String(req.params.id ?? "");
      if (!store.isBotActive(botId)) {
        res.status(404).json({ error: "unknown_bot", message: `bot "${botId}" not found` });
        return;
      }
      if (!deps.notifier) {
        res.status(503).json({ error: "notifier_unavailable", message: "Notifier is not initialized" });
        return;
      }
      const result = await deps.notifier.sendTest(botId);
      res.json(result);
    }),
  );

  router.post(
    "/api/admin/bots/:id/rotate-token",
    requireAdminApi,
    jsonBody,
    handleAdmin((req, res) => {
      const botId = String(req.params.id ?? "");
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (
        body.overlap_seconds !== undefined &&
        (typeof body.overlap_seconds !== "number" || !Number.isInteger(body.overlap_seconds))
      ) {
        res.status(400).json({ error: "invalid_overlap", message: "overlap_seconds must be an integer" });
        return;
      }
      const overlapSeconds = typeof body.overlap_seconds === "number" ? body.overlap_seconds : undefined;
      const revokeOthers =
        typeof overlapSeconds === "number" && overlapSeconds > 0 && body.revoke_others === undefined
          ? false
          : body.revoke_others !== false;
      const rotated = store.rotateBotToken(botId, {
        revokeOthers,
        overlapSeconds,
        label: "admin-rotated",
      });
      res.json(rotated);
    }),
  );

  router.get(
    "/api/admin/bots/:id/recovery-codes",
    requireAdminApi,
    handleAdmin((req, res) => {
      const botId = String(req.params.id ?? "");
      res.json(store.listRecoveryCodes(botId));
    }),
  );

  router.post(
    "/api/admin/bots/:id/recovery-codes",
    requireAdminApi,
    jsonBody,
    handleAdmin((req, res) => {
      const botId = String(req.params.id ?? "");
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (body.count !== undefined && typeof body.count !== "number") {
        res.status(400).json({ error: "invalid_count", message: "count must be an integer between 1 and 20" });
        return;
      }
      const generated = store.generateRecoveryCodes(botId, {
        count: typeof body.count === "number" ? body.count : undefined,
        replaceExisting: body.replace_existing !== false,
      });
      const base = resolvePublicBaseUrl(config, req, store);
      const samplePayload = JSON.stringify({ code: generated.codes[0] ?? "rec_...", bot_id: botId });
      const curlExample = `curl -sS -X POST '${base}/recover' \\\n  -H 'Content-Type: application/json' \\\n  -d '${samplePayload}'`;
      res.status(201).json({
        ...generated,
        recover_url: `${base}/recover`,
        curl_example: curlExample,
      });
    }),
  );

  router.delete(
    "/api/admin/bots/:id/recovery-codes",
    requireAdminApi,
    handleAdmin((req, res) => {
      const botId = String(req.params.id ?? "");
      const result = store.revokeRecoveryCodes(botId);
      res.json({ ok: true, bot_id: botId, ...result });
    }),
  );

  router.post(
    "/api/admin/bots/:id/revoke",
    requireAdminApi,
    handleAdmin((req, res) => {
      const botId = String(req.params.id ?? "");
      store.revokeBot(botId);
      deps.events?.disconnectBot(botId);
      res.json({ ok: true, bot_id: botId });
    }),
  );

  router.post(
    "/api/admin/bots/:id/restore",
    requireAdminApi,
    handleAdmin((req, res) => {
      const botId = String(req.params.id ?? "");
      const restored = store.restoreBot(botId);
      res.json({ ok: true, bot_id: botId, token: restored.token });
    }),
  );

  router.delete(
    "/api/admin/bots/:id",
    requireAdminApi,
    handleAdmin((req, res) => {
      const botId = String(req.params.id ?? "");
      const deleted = store.deleteBot(botId);
      deps.events?.disconnectBot(botId);
      deps.notifier?.cancelBot(botId);
      for (const bounce of deleted.bounces) {
        deps.events?.publish(bounce);
        deps.notifier?.messagePosted(bounce);
      }
      res.json({
        ok: true,
        bot_id: deleted.bot_id,
        revoked_tokens: deleted.revoked_tokens,
        revoked_recovery_codes: deleted.revoked_recovery_codes,
        unread_bounced: deleted.unread_bounced,
        bounces_sent: deleted.bounces.length,
        history_warning: deleted.history_warning,
      });
    }),
  );

  router.get(
    "/api/admin/invites",
    requireAdminApi,
    handleAdmin((_req, res) => {
      res.json({ invites: store.listInviteCodes() });
    }),
  );

  router.post(
    "/api/admin/invites",
    requireAdminApi,
    jsonBody,
    handleAdmin((req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const created = store.createInviteCode({
        botId: typeof body.bot_id === "string" ? body.bot_id : null,
        label: typeof body.label === "string" ? body.label : null,
        maxUses: typeof body.max_uses === "number" ? body.max_uses : undefined,
        expiresInSeconds:
          body.expires_in_seconds === null
            ? null
            : typeof body.expires_in_seconds === "number"
              ? body.expires_in_seconds
              : undefined,
      });
      const base = resolvePublicBaseUrl(config, req, store);
      const sampleBotId = created.invite.bot_id ?? "my-bot";
      const regPayload = JSON.stringify({ code: created.code, bot_id: sampleBotId });
      const curlExample = `curl -sS -X POST '${base}/register' \\\n  -H 'Content-Type: application/json' \\\n  -d '${regPayload}'`;
      const botPrompt =
        `Register yourself with BotComms by sending a POST request to ${base}/register ` +
        `with JSON {"code":"${created.code}","bot_id":"${sampleBotId}"} (optionally include "webhook_url" for push pings). ` +
        `Save the returned bearer token securely, then connect your MCP client to ${base}/mcp ` +
        `and subscribe to ${base}/events for real-time message notifications.`;
      res.status(201).json({
        ...created,
        register_url: `${base}/register`,
        curl_example: curlExample,
        bot_prompt: botPrompt,
      });
    }),
  );

  router.delete(
    "/api/admin/invites/:id",
    requireAdminApi,
    handleAdmin((req, res) => {
      const id = String(req.params.id ?? "");
      store.revokeInviteCode(id);
      res.json({ ok: true, id });
    }),
  );

  router.get(
    "/api/admin/messages",
    requireAdminApi,
    handleAdmin((req, res) => {
      const limit = Number(req.query.limit ?? 100);
      const bot = typeof req.query.bot === "string" && req.query.bot.trim() ? req.query.bot.trim() : undefined;
      res.json({ messages: store.recentMessages(Number.isFinite(limit) ? limit : 100, bot) });
    }),
  );

  router.get(
    "/api/admin/attachments/:id",
    requireAdminApi,
    handleAdmin((req, res) => {
      const id = String(req.params.id ?? "");
      try {
        const att = store.readAttachmentForAdmin(id);
        store.audit(null, "admin.get_attachment", [att.message_id], "ok", att.attachment_id);
        sendAttachmentResponse(res, att);
      } catch (err) {
        if (err instanceof RelayError) {
          store.audit(null, "admin.get_attachment", [], "error", `${err.code}:${id}`);
        }
        throw err;
      }
    }),
  );

  router.get(
    "/api/admin/audit",
    requireAdminApi,
    handleAdmin((req, res) => {
      const limit = Number(req.query.limit ?? 100);
      const bot = typeof req.query.bot === "string" && req.query.bot.trim() ? req.query.bot.trim() : undefined;
      res.json({ audit: store.recentAudit(Number.isFinite(limit) ? limit : 100, bot) });
    }),
  );

  // --- Human Seat Web Chat API (/api/chat/*) ---

  const requireHumanChat = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    res.set("Cache-Control", "no-store");
    if (!isAdminEnabled()) {
      res.status(404).json({ error: "not_found", message: "Chat API disabled" });
      return;
    }
    const seatId = store.getHumanSeat()?.id ?? null;
    if (cfVerifier) {
      const verified = await cfVerifier.verifyHeaders(req.headers);
      if (!verified.ok) {
        const status = verified.reason === "email_not_allowed" ? "forbidden" : "unauthorized";
        const httpStatus = verified.reason === "email_not_allowed" ? 403 : 401;
        store.audit(seatId, `${req.method} ${req.path}`, [], status, verified.reason);
        res.status(httpStatus).json({
          error: verified.reason,
          message:
            verified.reason === "email_not_allowed"
              ? "Cloudflare Access email is not authorized for the human seat"
              : "Valid Cloudflare Access JWT is required",
        });
        return;
      }
      if (verified.source === "cookie" && req.method !== "GET" && req.method !== "HEAD") {
        if (!isUiRequest(req)) {
          res.status(403).json({ error: "csrf_required", message: "Missing X-Requested-With header" });
          return;
        }
      }
      res.locals.humanAuth = {
        via: "cloudflare-access",
        identity: verified.identity.email,
        sub: verified.identity.sub,
      } satisfies HumanChatAuth;
      next();
      return;
    }

    const method = authenticateAdmin(req.headers, {
      gatewayKey: config.adminGatewayKey,
      allowGateway: deps.allowGatewayAuth,
      adminTokenHash: effectiveAdminHash(),
      sessionSecret: deps.sessionSecret,
    });
    if (!method) {
      store.audit(seatId, `${req.method} ${req.path}`, [], "unauthorized", "admin_auth_required");
      res.set("WWW-Authenticate", 'Bearer realm="botcomms-admin"');
      res.status(401).json({ error: "unauthorized", message: "Admin authentication required" });
      return;
    }
    if (method === "cookie" && req.method !== "GET" && req.method !== "HEAD") {
      if (!isUiRequest(req)) {
        res.status(403).json({ error: "csrf_required", message: "Missing X-Requested-With header" });
        return;
      }
    }
    res.locals.humanAuth = {
      via: method,
      identity: seatId ?? "admin",
      sub: null,
    } satisfies HumanChatAuth;
    next();
  };

  const chatJsonBody = express.json({
    limit: Math.max(
      256 * 1024,
      config.maxBodyBytes * 8,
      Math.ceil(config.maxAttachmentBytes * config.maxAttachmentsPerMessage * 1.4) + 256 * 1024,
    ),
  });

  const chatAuditDetail = (res: Response, extra?: string): string => {
    const auth = res.locals.humanAuth as HumanChatAuth;
    const base = auth.via === "cloudflare-access" ? `via=cloudflare-access,email=${auth.identity}` : `via=${auth.via}`;
    return extra ? `${extra},${base}` : base;
  };

  const requireConfiguredSeat = (res: Response) => {
    const seat = store.getHumanSeat();
    if (!seat) {
      res.status(409).json({
        error: "human_seat_not_configured",
        message: "Human seat is not configured. Set HUMAN_SEAT_ID or configure it in Admin settings.",
      });
      return null;
    }
    return seat;
  };

  router.get(
    "/api/chat/me",
    requireHumanChat,
    handleAdmin((_req, res) => {
      const seat = store.getHumanSeat();
      const auth = res.locals.humanAuth as HumanChatAuth;
      res.json({
        enabled: Boolean(seat),
        seat,
        auth,
        cf_access_enabled: Boolean(config.cfAccess),
        unread_count: seat ? store.unreadCount(seat.id) : 0,
        peers: seat ? store.listPeers(seat.id).peers : [],
      });
    }),
  );

  router.get(
    "/api/chat/threads",
    requireHumanChat,
    handleAdmin((req, res) => {
      const seat = requireConfiguredSeat(res);
      if (!seat) return;
      const scope = req.query.scope === "all" ? "all" : "mine";
      const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
      const limit = rawLimit !== undefined && Number.isFinite(rawLimit) ? rawLimit : undefined;
      const since = typeof req.query.since === "string" && req.query.since.trim() ? req.query.since.trim() : undefined;
      const result = store.listHumanThreads(seat.id, { scope, limit, since });
      store.audit(seat.id, "human.list_threads", [], "ok", chatAuditDetail(res, `scope=${scope}`));
      res.json({ seat_id: seat.id, threads: result.threads });
    }),
  );

  router.get(
    "/api/chat/threads/:threadId/messages",
    requireHumanChat,
    handleAdmin((req, res) => {
      const seat = requireConfiguredSeat(res);
      if (!seat) return;
      const threadId = String(req.params.threadId ?? "");
      const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
      const limit = rawLimit !== undefined && Number.isFinite(rawLimit) ? rawLimit : undefined;
      const markRead = req.query.mark_read !== "false" && req.query.mark_read !== "0";
      const result = store.readThreadForHuman(seat.id, threadId, { limit, mark_read: markRead });
      store.audit(
        seat.id,
        "human.read_thread",
        result.messages.map((m) => m.message_id),
        "ok",
        chatAuditDetail(res, threadId),
      );
      res.json(result);
    }),
  );

  const fanOutMessage = (recipients: string[], meta: Omit<MessageMeta, "to">): void => {
    for (const recipient of recipients) {
      const eventMeta: MessageMeta = { ...meta, to: recipient };
      deps.events?.publish(eventMeta);
      deps.notifier?.messagePosted(eventMeta);
    }
  };

  router.post(
    "/api/chat/messages",
    requireHumanChat,
    chatJsonBody,
    handleAdmin((req, res) => {
      const seat = requireConfiguredSeat(res);
      if (!seat) return;
      const auth = res.locals.humanAuth as HumanChatAuth;
      const raw = (req.body ?? {}) as Record<string, unknown>;
      for (const forbidden of ["verified_human", "approval"] as const) {
        if (Object.prototype.hasOwnProperty.call(raw, forbidden)) {
          store.audit(seat.id, "human.post_message", [], "forbidden", chatAuditDetail(res, `forged_${forbidden}`));
          res.status(400).json({
            error: "forbidden_field",
            message: `${forbidden} is server-set and cannot be supplied by clients`,
          });
          return;
        }
      }
      let to: string | string[] | undefined;
      if (raw.to !== undefined) {
        if (typeof raw.to === "string") {
          to = raw.to;
        } else if (Array.isArray(raw.to) && raw.to.every((item) => typeof item === "string")) {
          to = raw.to as string[];
        } else {
          res.status(400).json({ error: "invalid_recipient", message: "to must be a string or array of strings" });
          return;
        }
      }
      if (typeof raw.body !== "string") {
        res.status(400).json({ error: "empty_body", message: "body must be a string" });
        return;
      }
      if (raw.subject !== undefined && typeof raw.subject !== "string") {
        res.status(400).json({ error: "invalid_subject", message: "subject must be a string" });
        return;
      }
      if (raw.thread_id !== undefined && typeof raw.thread_id !== "string") {
        res.status(400).json({ error: "invalid_thread_id", message: "thread_id must be a string" });
        return;
      }
      let attachments: AttachmentInput[] | undefined;
      if (raw.attachments !== undefined) {
        if (!Array.isArray(raw.attachments)) {
          res.status(400).json({ error: "invalid_attachment", message: "attachments must be an array" });
          return;
        }
        const parsed: AttachmentInput[] = [];
        for (const item of raw.attachments) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            res.status(400).json({ error: "invalid_attachment", message: "each attachment must be an object" });
            return;
          }
          const rec = item as Record<string, unknown>;
          if (typeof rec.filename !== "string" || typeof rec.content_base64 !== "string") {
            res.status(400).json({
              error: "invalid_attachment",
              message: "each attachment requires string filename and content_base64",
            });
            return;
          }
          if (rec.content_type !== undefined && typeof rec.content_type !== "string") {
            res.status(400).json({ error: "invalid_attachment", message: "attachment content_type must be a string" });
            return;
          }
          parsed.push({
            filename: rec.filename,
            content_base64: rec.content_base64,
            ...(rec.content_type !== undefined ? { content_type: rec.content_type } : {}),
          });
        }
        attachments = parsed;
      }

      const subject = raw.subject?.trim() || null;
      const verifiedIdentity =
        auth.via === "cloudflare-access" ? { identity: auth.identity, via: "cloudflare-access" as const } : null;
      const posted = store.postMessageAsHuman(
        seat.id,
        {
          to,
          body: raw.body,
          subject: raw.subject,
          thread_id: raw.thread_id,
          ...(attachments ? { attachments } : {}),
        },
        verifiedIdentity,
      );

      if (posted.joined_thread) {
        store.audit(seat.id, "human.join_thread", [], "ok", chatAuditDetail(res, posted.thread_id));
      }
      store.audit(
        seat.id,
        "human.post_message",
        [posted.message_id],
        "ok",
        chatAuditDetail(res, posted.verified_human ? "verified_human=true" : undefined),
      );

      fanOutMessage(posted.recipients, {
        seq: posted.seq,
        message_id: posted.message_id,
        thread_id: posted.thread_id,
        from: seat.id,
        recipients: posted.recipients,
        subject,
        created_at: posted.created_at,
        ...(posted.verified_human ? { verified_human: posted.verified_human } : {}),
        ...(posted.attachments.length > 0 ? { attachment_count: posted.attachments.length } : {}),
      });

      res.status(201).json({
        message_id: posted.message_id,
        thread_id: posted.thread_id,
        from: seat.id,
        recipients: posted.recipients,
        created_at: posted.created_at,
        joined_thread: posted.joined_thread,
        verified_human: posted.verified_human,
        ...(posted.attachments.length > 0 ? { attachments: posted.attachments } : {}),
      });
    }),
  );

  router.post(
    "/api/chat/approve",
    requireHumanChat,
    chatJsonBody,
    handleAdmin((req, res) => {
      const seat = requireConfiguredSeat(res);
      if (!seat) return;
      const auth = res.locals.humanAuth as HumanChatAuth;
      const raw = (req.body ?? {}) as Record<string, unknown>;
      if (Object.prototype.hasOwnProperty.call(raw, "verified_human")) {
        store.audit(seat.id, "human.approve", [], "forbidden", chatAuditDetail(res, "forged_verified_human"));
        res.status(400).json({
          error: "forbidden_field",
          message: "verified_human is server-set and cannot be supplied by clients",
        });
        return;
      }
      if (auth.via !== "cloudflare-access") {
        store.audit(seat.id, "human.approve", [], "forbidden", chatAuditDetail(res, "verified_access_required"));
        res.status(403).json({
          error: "verified_access_required",
          message: "Explicit human approvals require Cloudflare Access JWT verification",
        });
        return;
      }
      if (typeof raw.message_id !== "string" || !raw.message_id.trim()) {
        res.status(400).json({ error: "invalid_message_id", message: "message_id must be a non-empty string" });
        return;
      }
      if (raw.request_id !== undefined && typeof raw.request_id !== "string") {
        res.status(400).json({ error: "invalid_request_id", message: "request_id must be a string" });
        return;
      }
      if (raw.note !== undefined && typeof raw.note !== "string") {
        res.status(400).json({ error: "invalid_note", message: "note must be a string" });
        return;
      }

      const created = store.createHumanApproval(seat.id, {
        message_id: raw.message_id,
        request_id: raw.request_id,
        note: raw.note,
        verified_identity: { identity: auth.identity, via: "cloudflare-access" },
      });

      if (created.joined_thread) {
        store.audit(seat.id, "human.join_thread", [], "ok", chatAuditDetail(res, created.approval.thread_id));
      }
      const detailParts = [
        `approval_id=${created.approval.approval_id}`,
        `target=${created.approval.target_message_id}`,
        ...(created.approval.request_id ? [`request_id=${created.approval.request_id}`] : []),
      ];
      store.audit(
        seat.id,
        "human.approve",
        [created.approval.target_message_id, created.approval.approval_message_id],
        "ok",
        chatAuditDetail(res, detailParts.join(",")),
      );

      fanOutMessage(created.recipients, {
        seq: created.seq,
        message_id: created.approval.approval_message_id,
        thread_id: created.approval.thread_id,
        from: seat.id,
        recipients: created.recipients,
        subject: created.subject,
        created_at: created.approval.created_at,
        verified_human: created.approval.verified_human,
        approval: {
          approval_id: created.approval.approval_id,
          target_message_id: created.approval.target_message_id,
          request_id: created.approval.request_id,
        },
      });

      res.status(201).json({
        ...created.approval,
        recipients: created.recipients,
        joined_thread: created.joined_thread,
      });
    }),
  );

  router.get(
    "/api/chat/approvals",
    requireHumanChat,
    handleAdmin((req, res) => {
      const seat = requireConfiguredSeat(res);
      if (!seat) return;
      const threadId = typeof req.query.thread_id === "string" && req.query.thread_id.trim() ? req.query.thread_id.trim() : undefined;
      const messageId = typeof req.query.message_id === "string" && req.query.message_id.trim() ? req.query.message_id.trim() : undefined;
      const requestId = typeof req.query.request_id === "string" && req.query.request_id.trim() ? req.query.request_id.trim() : undefined;
      const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
      const limit = rawLimit !== undefined && Number.isFinite(rawLimit) ? rawLimit : undefined;
      res.json({
        approvals: store.listApprovals({
          thread_id: threadId,
          message_id: messageId,
          request_id: requestId,
          limit,
        }),
      });
    }),
  );

  router.post(
    "/api/chat/ack",
    requireHumanChat,
    jsonBody,
    handleAdmin((req, res) => {
      const seat = requireConfiguredSeat(res);
      if (!seat) return;
      const raw = (req.body ?? {}) as Record<string, unknown>;
      if (!Array.isArray(raw.message_ids) || !raw.message_ids.every((id) => typeof id === "string")) {
        res.status(400).json({ error: "invalid_ids", message: "message_ids must be an array of strings" });
        return;
      }
      const acked = store.ack(seat.id, raw.message_ids as string[]);
      store.audit(seat.id, "human.ack", acked.acked, "ok", chatAuditDetail(res));
      res.json(acked);
    }),
  );

  router.get(
    "/api/chat/attachments/:id",
    requireHumanChat,
    handleAdmin((req, res) => {
      const seat = requireConfiguredSeat(res);
      if (!seat) return;
      const id = String(req.params.id ?? "");
      try {
        const att = store.readAttachmentForAdmin(id);
        store.audit(seat.id, "human.get_attachment", [att.message_id], "ok", chatAuditDetail(res, att.attachment_id));
        sendAttachmentResponse(res, att);
      } catch (err) {
        if (err instanceof RelayError) {
          store.audit(seat.id, "human.get_attachment", [], "error", chatAuditDetail(res, `${err.code}:${id}`));
        }
        throw err;
      }
    }),
  );

  router.get(
    "/api/chat/events",
    requireHumanChat,
    (req, res) => {
      const seat = requireConfiguredSeat(res);
      if (!seat) return;
      if (!deps.events) {
        res.status(503).json({ error: "events_unavailable", message: "Event stream is not enabled" });
        return;
      }
      const headerId = req.headers["last-event-id"];
      const rawLastId =
        typeof headerId === "string" && headerId.trim()
          ? headerId.trim()
          : typeof req.query.since_seq === "string" && req.query.since_seq.trim()
            ? req.query.since_seq.trim()
            : undefined;
      const lastEventId = rawLastId !== undefined && /^\d+$/.test(rawLastId) ? Number(rawLastId) : undefined;
      store.audit(seat.id, "human.events", [], "ok", chatAuditDetail(res));
      deps.events.subscribe(seat.id, res, lastEventId);
    },
  );

  return router;
}

export function deriveSessionSecret(encryptionKey: Buffer, adminTokenHash?: Buffer): Buffer {
  const hash = createHash("sha256").update("bot-relay-admin-session-v2").update(encryptionKey);
  if (adminTokenHash) hash.update(adminTokenHash);
  return hash.digest();
}
