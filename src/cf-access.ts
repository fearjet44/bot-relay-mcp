import { createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { parseCookies } from "./auth.ts";
import type { CfAccessConfig } from "./config.ts";

const MAX_JWT_LENGTH = 8192;
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_REFRESH_COOLDOWN_MS = 10 * 1000;
const DEFAULT_CLOCK_SKEW_SECONDS = 30;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export interface CfAccessIdentity {
  email: string;
  sub: string | null;
  via: "cloudflare-access";
  iat: number | null;
  exp: number;
}

export type CfAccessVerifyFailureReason =
  | "missing_jwt"
  | "malformed_jwt"
  | "unsupported_alg"
  | "jwks_error"
  | "invalid_signature"
  | "wrong_iss"
  | "wrong_aud"
  | "expired"
  | "not_yet_valid"
  | "missing_email"
  | "email_not_allowed";

export type CfAccessVerifyResult =
  | { ok: true; identity: CfAccessIdentity; source: "header" | "cookie" }
  | { ok: false; reason: CfAccessVerifyFailureReason };

export interface CfAccessVerifierOptions {
  cacheTtlMs?: number | undefined;
  refreshCooldownMs?: number | undefined;
  clockSkewSeconds?: number | undefined;
  now?: (() => number) | undefined;
  fetchFn?: typeof fetch | undefined;
}

interface JwkEntry {
  kid?: unknown;
  kty?: unknown;
  [key: string]: unknown;
}

interface ParsedKey {
  kid: string | undefined;
  publicKey: KeyObject;
}

function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

export function extractCfAccessJwt(headers: IncomingHttpHeaders): { token: string; source: "header" | "cookie" } | null {
  const fromHeader = headerValue(headers, "cf-access-jwt-assertion")?.trim();
  if (fromHeader) return { token: fromHeader, source: "header" };
  const cookies = parseCookies(headerValue(headers, "cookie"));
  const fromCookie = cookies.CF_Authorization?.trim();
  if (fromCookie) return { token: fromCookie, source: "cookie" };
  return null;
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  if (!segment || !BASE64URL_RE.test(segment)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Verifies Cloudflare Access JWT assertions (`Cf-Access-Jwt-Assertion` or `CF_Authorization`)
 * using RS256 signatures checked against the team's JWKS endpoint.
 */
export class CfAccessVerifier {
  private readonly config: CfAccessConfig;
  private readonly cacheTtlMs: number;
  private readonly refreshCooldownMs: number;
  private readonly clockSkewSeconds: number;
  private readonly now: () => number;
  private readonly fetchFn: typeof fetch;
  private cachedKeys: ParsedKey[] = [];
  private cacheFetchedAtMs = 0;
  private lastRefreshAttemptMs = 0;
  private inflightFetch: Promise<ParsedKey[] | null> | null = null;

  constructor(config: CfAccessConfig, opts: CfAccessVerifierOptions = {}) {
    this.config = config;
    this.cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.refreshCooldownMs = opts.refreshCooldownMs ?? DEFAULT_REFRESH_COOLDOWN_MS;
    this.clockSkewSeconds = opts.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
    this.now = opts.now ?? (() => Date.now());
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  async verifyHeaders(headers: IncomingHttpHeaders): Promise<CfAccessVerifyResult> {
    const extracted = extractCfAccessJwt(headers);
    if (!extracted) return { ok: false, reason: "missing_jwt" };
    return this.verifyToken(extracted.token, extracted.source);
  }

  async verifyToken(token: string, source: "header" | "cookie" = "header"): Promise<CfAccessVerifyResult> {
    const trimmed = token.trim();
    if (!trimmed || trimmed.length > MAX_JWT_LENGTH) {
      return { ok: false, reason: "malformed_jwt" };
    }
    const parts = trimmed.split(".");
    if (parts.length !== 3) {
      return { ok: false, reason: "malformed_jwt" };
    }
    const [headerSeg, payloadSeg, sigSeg] = parts as [string, string, string];
    if (!BASE64URL_RE.test(sigSeg)) {
      return { ok: false, reason: "malformed_jwt" };
    }

    const header = decodeBase64UrlJson(headerSeg);
    const payload = decodeBase64UrlJson(payloadSeg);
    if (!header || !payload) {
      return { ok: false, reason: "malformed_jwt" };
    }
    if (header.alg !== "RS256") {
      return { ok: false, reason: "unsupported_alg" };
    }

    const kid = typeof header.kid === "string" && header.kid.trim() ? header.kid : undefined;
    const keys = await this.keysForKid(kid);
    if (keys === null) {
      return { ok: false, reason: "jwks_error" };
    }

    const candidates = kid ? keys.filter((k) => k.kid === kid) : keys;
    if (candidates.length === 0) {
      return { ok: false, reason: "invalid_signature" };
    }

    const signingInput = Buffer.from(`${headerSeg}.${payloadSeg}`, "ascii");
    const signature = Buffer.from(sigSeg, "base64url");
    let verified = false;
    for (const candidate of candidates) {
      try {
        if (verify("RSA-SHA256", signingInput, candidate.publicKey, signature)) {
          verified = true;
          break;
        }
      } catch {
        // Ignore malformed/incompatible signature length and check remaining keys.
      }
    }
    if (!verified) {
      return { ok: false, reason: "invalid_signature" };
    }

    const iss = typeof payload.iss === "string" ? payload.iss.trim().replace(/\/+$/, "") : "";
    if (iss !== this.config.teamDomain) {
      return { ok: false, reason: "wrong_iss" };
    }

    const aud = payload.aud;
    const audMatches =
      typeof aud === "string"
        ? aud === this.config.aud
        : Array.isArray(aud) && aud.some((item) => item === this.config.aud);
    if (!audMatches) {
      return { ok: false, reason: "wrong_aud" };
    }

    const nowSec = Math.floor(this.now() / 1000);
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || nowSec >= payload.exp + this.clockSkewSeconds) {
      return { ok: false, reason: "expired" };
    }
    if (payload.nbf !== undefined) {
      if (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf) || nowSec + this.clockSkewSeconds < payload.nbf) {
        return { ok: false, reason: "not_yet_valid" };
      }
    }

    const email = typeof payload.email === "string" ? payload.email.trim() : "";
    if (!email) {
      return { ok: false, reason: "missing_email" };
    }
    if (this.config.allowedEmails.length > 0 && !this.config.allowedEmails.includes(email.toLowerCase())) {
      return { ok: false, reason: "email_not_allowed" };
    }

    return {
      ok: true,
      identity: {
        email,
        sub: typeof payload.sub === "string" ? payload.sub : null,
        via: "cloudflare-access",
        iat: typeof payload.iat === "number" && Number.isFinite(payload.iat) ? payload.iat : null,
        exp: payload.exp,
      },
      source,
    };
  }

  private async keysForKid(kid: string | undefined): Promise<ParsedKey[] | null> {
    const nowMs = this.now();
    const cacheValid = this.cachedKeys.length > 0 && nowMs - this.cacheFetchedAtMs < this.cacheTtlMs;
    if (cacheValid) {
      if (!kid || this.cachedKeys.some((k) => k.kid === kid)) {
        return this.cachedKeys;
      }
      if (nowMs - this.lastRefreshAttemptMs < this.refreshCooldownMs) {
        return this.cachedKeys;
      }
    }
    const fresh = await this.fetchJwks();
    if (fresh !== null) return fresh;
    return this.cachedKeys.length > 0 ? this.cachedKeys : null;
  }

  private async fetchJwks(): Promise<ParsedKey[] | null> {
    if (this.inflightFetch) return this.inflightFetch;
    this.lastRefreshAttemptMs = this.now();
    this.inflightFetch = (async () => {
      try {
        const res = await this.fetchFn(this.config.jwksUrl, {
          headers: { Accept: "application/json" },
          redirect: "manual",
          signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) return null;
        const json = (await res.json()) as { keys?: unknown };
        if (!json || !Array.isArray(json.keys)) return null;
        const parsed: ParsedKey[] = [];
        for (const raw of json.keys as JwkEntry[]) {
          if (!raw || typeof raw !== "object" || raw.kty !== "RSA") continue;
          try {
            const publicKey = createPublicKey({ key: raw as JsonWebKey, format: "jwk" });
            parsed.push({
              kid: typeof raw.kid === "string" && raw.kid.trim() ? raw.kid : undefined,
              publicKey,
            });
          } catch {
            // Skip invalid individual JWKs while keeping valid keys.
          }
        }
        if (parsed.length === 0) return null;
        this.cachedKeys = parsed;
        this.cacheFetchedAtMs = this.now();
        return parsed;
      } catch {
        return null;
      } finally {
        this.inflightFetch = null;
      }
    })();
    return this.inflightFetch;
  }
}
