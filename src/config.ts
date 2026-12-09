import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import {
  DEFAULT_ATTACHMENT_RETENTION_DAYS,
  DEFAULT_MAX_ATTACHMENT_BYTES,
  DEFAULT_MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_ATTACHMENT_RETENTION_DAYS,
  MAX_CONFIGURABLE_ATTACHMENT_BYTES,
  MAX_CONFIGURABLE_ATTACHMENTS_PER_MESSAGE,
} from "./attachments.ts";
import {
  DEFAULT_WEBHOOK_POLICY,
  validateWebhookSecret,
  validateWebhookUrl,
  WebhookUrlError,
  type WebhookHttpPolicy,
  type WebhookPolicy,
} from "./webhook-url.ts";

export interface BotEntry {
  id: string;
  tokenHash: Buffer;
}

export interface NotifyTarget {
  url: string;
  key: string | null;
}

export interface BootstrapInviteConfig {
  code: string;
  maxUses: number;
  expiresInSeconds: number | null;
  botId: string | null;
}

export interface HumanSeatConfig {
  id: string;
  displayName?: string | undefined;
}

export interface CfAccessConfig {
  teamDomain: string;
  jwksUrl: string;
  aud: string;
  allowedEmails: string[];
}

export interface Config {
  host: string;
  port: number;
  adminHost: string;
  adminPort: number | undefined;
  dbPath: string;
  publicHostname: string | undefined;
  publicUrl: string | undefined;
  bots: BotEntry[];
  /** Bot id -> static env webhook to ping when a message lands for that bot. */
  notify: Map<string, NotifyTarget>;
  viewerTokenHash: Buffer | undefined;
  adminTokenHash: Buffer | undefined;
  adminGatewayKey: string | undefined;
  encryptionKey: string | undefined;
  bootstrapInviteCode: string | undefined;
  bootstrapInvite: BootstrapInviteConfig | undefined;
  humanSeat: HumanSeatConfig | undefined;
  cfAccess: CfAccessConfig | undefined;
  webhookPolicy: WebhookPolicy;
  maxBodyBytes: number;
  maxSubjectChars: number;
  attachmentsDir: string | undefined;
  maxAttachmentBytes: number;
  maxAttachmentsPerMessage: number;
  attachmentRetentionDays: number;
  rateLimitPerMinute: number;
  registerRateLimitPerMinute: number;
  tokenOverlapSeconds: number;
}

export function botIds(config: Pick<Config, "bots">): string[] {
  return [...new Set(config.bots.map((b) => b.id))];
}

export const BOT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export class ConfigError extends Error {}

export function parseHash(value: string, label: string): Buffer {
  const hex = value.trim().toLowerCase();
  if (!SHA256_HEX_PATTERN.test(hex)) {
    throw new ConfigError(`${label} must be a 64-character hex SHA-256 digest`);
  }
  return Buffer.from(hex, "hex");
}

/**
 * Parses `BOTS="bot-a:<sha256>,bot-b:<sha256>"`. Optional in v2 (returns `[]`
 * when unset/empty so bots can be registered dynamically in SQLite). An id may
 * appear more than once (with different hashes) to rotate its token without downtime.
 */
export function parseBots(value: string | undefined): BotEntry[] {
  if (!value || !value.trim()) {
    return [];
  }
  const bots: BotEntry[] = [];
  const seenHashes = new Set<string>();
  for (const raw of value.split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    const sep = entry.indexOf(":");
    if (sep <= 0) throw new ConfigError(`BOTS entry #${bots.length + 1} must look like id:sha256hex`);
    const id = entry.slice(0, sep).trim();
    if (!BOT_ID_PATTERN.test(id)) {
      throw new ConfigError(`BOTS id "${id}" must match ${BOT_ID_PATTERN}`);
    }
    const tokenHash = parseHash(entry.slice(sep + 1), `BOTS hash for "${id}"`);
    if (seenHashes.has(tokenHash.toString("hex"))) {
      throw new ConfigError(`BOTS hash for "${id}" duplicates another entry's hash`);
    }
    seenHashes.add(tokenHash.toString("hex"));
    bots.push({ id, tokenHash });
  }
  if (bots.length === 0) throw new ConfigError("BOTS must list at least one bot when set");
  return bots;
}

/** `chief-of-staff` -> `CHIEF_OF_STAFF`, as used in NOTIFY_URL_<BOT> / NOTIFY_KEY_<BOT>. */
export function notifyEnvSuffix(botId: string): string {
  return botId.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

/** Error messages name the variable but never echo its value: NOTIFY_KEY_* are secrets. */
export function parseNotifyTargets(
  env: NodeJS.ProcessEnv,
  ids: string[],
  webhookPolicy: WebhookPolicy = DEFAULT_WEBHOOK_POLICY,
): Map<string, NotifyTarget> {
  const targets = new Map<string, NotifyTarget>();
  const known = new Set<string>();
  for (const id of ids) {
    const urlName = `NOTIFY_URL_${notifyEnvSuffix(id)}`;
    const keyName = `NOTIFY_KEY_${notifyEnvSuffix(id)}`;
    known.add(urlName).add(keyName);
    const rawUrl = env[urlName]?.trim();
    const rawKey = env[keyName]?.trim();
    if (!rawUrl && !rawKey) continue;
    if (!rawUrl) throw new ConfigError(`${keyName} is set but ${urlName} is not`);
    if (!rawKey) throw new ConfigError(`${urlName} is set but ${keyName} is not`);
    let href: string;
    try {
      href = validateWebhookUrl(rawUrl, webhookPolicy);
    } catch (err) {
      const msg = err instanceof WebhookUrlError ? err.message : "must be a valid webhook URL";
      throw new ConfigError(`${urlName} ${msg}`);
    }
    let key: string;
    try {
      key = validateWebhookSecret(rawKey);
    } catch {
      throw new ConfigError(`${keyName} must be printable ASCII without spaces`);
    }
    targets.set(id, { url: href, key });
  }
  for (const name of Object.keys(env)) {
    if (/^NOTIFY_(URL|KEY)_/.test(name) && env[name]?.trim() && !known.has(name)) {
      throw new ConfigError(`${name} does not match any bot id in BOTS`);
    }
  }
  return targets;
}

function intFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ConfigError(`${name} must be an integer between ${min} and ${max}`);
  }
  return n;
}

function optionalIntFromEnv(env: NodeJS.ProcessEnv, name: string, min: number, max: number): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ConfigError(`${name} must be an integer between ${min} and ${max}`);
  }
  return n;
}

function boolFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === "true" || raw === "1" || raw === "yes") return true;
  if (raw === "false" || raw === "0" || raw === "no") return false;
  throw new ConfigError(`${name} must be true or false`);
}

function parseWebhookHttpPolicy(env: NodeJS.ProcessEnv): WebhookHttpPolicy {
  const raw = env.WEBHOOK_ALLOW_HTTP?.trim().toLowerCase();
  if (!raw) return "private";
  if (raw === "private" || raw === "always" || raw === "never") return raw;
  if (raw === "true") return "always";
  if (raw === "false") return "never";
  throw new ConfigError('WEBHOOK_ALLOW_HTTP must be "private", "always", or "never"');
}

export function normalizePublicUrl(raw: string, label = "PUBLIC_URL"): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ConfigError(`${label} must be a valid http:// or https:// URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(`${label} must use http:// or https://`);
  }
  if (!parsed.hostname) {
    throw new ConfigError(`${label} must include a hostname or IP address`);
  }
  if (parsed.username || parsed.password) {
    throw new ConfigError(`${label} must not embed credentials`);
  }
  if (parsed.search || parsed.hash) {
    throw new ConfigError(`${label} must not include a query string or fragment`);
  }
  return trimmed.replace(/\/+$/, "");
}

function parsePublicUrl(raw: string | undefined, hostname: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return hostname ? `https://${hostname}` : undefined;
  return normalizePublicUrl(trimmed, "PUBLIC_URL");
}

function normalizeCfTeamDomain(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new ConfigError("CF_ACCESS_TEAM_DOMAIN must be a valid https:// team domain");
  }
  if (parsed.protocol !== "https:") {
    throw new ConfigError("CF_ACCESS_TEAM_DOMAIN must use https://");
  }
  if (!parsed.hostname) {
    throw new ConfigError("CF_ACCESS_TEAM_DOMAIN must include a hostname");
  }
  if (parsed.username || parsed.password) {
    throw new ConfigError("CF_ACCESS_TEAM_DOMAIN must not embed credentials");
  }
  if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
    throw new ConfigError("CF_ACCESS_TEAM_DOMAIN must not include a path, query string, or fragment");
  }
  return parsed.origin;
}

const MIN_INVITE_TTL_SECONDS = 60;
const MAX_INVITE_TTL_SECONDS = 365 * 86400;
const DEFAULT_BOOTSTRAP_INVITE_TTL_SECONDS = 24 * 3600;

export function parseInviteTtlSeconds(
  raw: string | undefined,
  fallbackSeconds: number | null,
  label: string,
): number | null {
  const trimmed = raw?.trim();
  if (!trimmed) return fallbackSeconds;
  if (trimmed.toLowerCase() === "never") return null;
  const match = trimmed.match(/^(\d+)([smhd])$/i);
  if (!match) {
    throw new ConfigError(
      `${label} must be a duration (<n>s, <n>m, <n>h, or <n>d) between 60 seconds and 365 days, or "never"`,
    );
  }
  const n = Number(match[1]);
  const unit = match[2]!.toLowerCase() as "s" | "m" | "h" | "d";
  const mult = { s: 1, m: 60, h: 3600, d: 86400 }[unit];
  const seconds = n * mult;
  if (!Number.isSafeInteger(seconds) || seconds < MIN_INVITE_TTL_SECONDS || seconds > MAX_INVITE_TTL_SECONDS) {
    throw new ConfigError(`${label} must be between 60 seconds and 365 days, or "never"`);
  }
  return seconds;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const host = env.HOST?.trim() || "0.0.0.0";
  const port = intFromEnv(env, "PORT", 8080, 1, 65535);
  const adminHost = env.ADMIN_HOST?.trim() || host;
  const adminPort = optionalIntFromEnv(env, "ADMIN_PORT", 1, 65535);
  if (adminPort !== undefined && adminPort === port && adminHost === host) {
    throw new ConfigError("ADMIN_PORT must differ from PORT when bound to the same host");
  }

  const viewerHash = env.VIEWER_TOKEN_SHA256?.trim();
  const adminHashRaw = env.ADMIN_TOKEN_SHA256?.trim();
  const adminPassword = env.ADMIN_PASSWORD?.trim();
  const adminTokenHash = adminHashRaw
    ? parseHash(adminHashRaw, "ADMIN_TOKEN_SHA256")
    : adminPassword
      ? createHash("sha256").update(adminPassword, "utf8").digest()
      : undefined;

  const webhookPolicy: WebhookPolicy = {
    allowHttp: parseWebhookHttpPolicy(env),
    allowLoopback: boolFromEnv(env, "WEBHOOK_ALLOW_LOOPBACK", false),
  };

  const bots = parseBots(env.BOTS);
  const publicHostname = env.PUBLIC_HOSTNAME?.trim() || undefined;
  const publicUrl = parsePublicUrl(env.PUBLIC_URL, publicHostname);

  const bootstrapInviteCode = env.BOOTSTRAP_INVITE_CODE?.trim() || undefined;
  const bootstrapInviteUses = intFromEnv(env, "BOOTSTRAP_INVITE_USES", 1, 1, 100);
  const bootstrapInviteTtl = parseInviteTtlSeconds(
    env.BOOTSTRAP_INVITE_TTL,
    DEFAULT_BOOTSTRAP_INVITE_TTL_SECONDS,
    "BOOTSTRAP_INVITE_TTL",
  );
  const bootstrapInviteBotRaw = env.BOOTSTRAP_INVITE_BOT?.trim() || null;
  if (bootstrapInviteBotRaw !== null && !BOT_ID_PATTERN.test(bootstrapInviteBotRaw)) {
    throw new ConfigError(`BOOTSTRAP_INVITE_BOT "${bootstrapInviteBotRaw}" must match ${BOT_ID_PATTERN}`);
  }
  const bootstrapInvite: BootstrapInviteConfig | undefined = bootstrapInviteCode
    ? {
        code: bootstrapInviteCode,
        maxUses: bootstrapInviteUses,
        expiresInSeconds: bootstrapInviteTtl,
        botId: bootstrapInviteBotRaw,
      }
    : undefined;

  const humanSeatIdRaw = env.HUMAN_SEAT_ID?.trim() || undefined;
  let humanSeat: HumanSeatConfig | undefined;
  if (humanSeatIdRaw) {
    if (!BOT_ID_PATTERN.test(humanSeatIdRaw)) {
      throw new ConfigError(`HUMAN_SEAT_ID "${humanSeatIdRaw}" must match ${BOT_ID_PATTERN}`);
    }
    if (humanSeatIdRaw === "relay") {
      throw new ConfigError('HUMAN_SEAT_ID "relay" is reserved for relay system messages');
    }
    if (bots.some((b) => b.id === humanSeatIdRaw)) {
      throw new ConfigError(`HUMAN_SEAT_ID "${humanSeatIdRaw}" conflicts with a bot id in BOTS`);
    }
    const humanDisplayRaw = env.HUMAN_DISPLAY_NAME?.trim();
    if (humanDisplayRaw && humanDisplayRaw.length > 100) {
      throw new ConfigError("HUMAN_DISPLAY_NAME must be at most 100 characters");
    }
    humanSeat = {
      id: humanSeatIdRaw,
      ...(humanDisplayRaw ? { displayName: humanDisplayRaw } : {}),
    };
  }

  const cfTeamRaw = env.CF_ACCESS_TEAM_DOMAIN?.trim() || "";
  const cfAudRaw = env.CF_ACCESS_AUD?.trim() || "";
  if (Boolean(cfTeamRaw) !== Boolean(cfAudRaw)) {
    throw new ConfigError("CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD must both be set when configuring Cloudflare Access");
  }
  let cfAccess: CfAccessConfig | undefined;
  if (cfTeamRaw && cfAudRaw) {
    const teamDomain = normalizeCfTeamDomain(cfTeamRaw);
    const cfJwksRaw = env.CF_ACCESS_JWKS_URL?.trim();
    const jwksUrl = cfJwksRaw
      ? normalizePublicUrl(cfJwksRaw, "CF_ACCESS_JWKS_URL")
      : `${teamDomain}/cdn-cgi/access/certs`;
    const allowedEmails = (env.CF_ACCESS_ALLOWED_EMAILS ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length > 0);
    cfAccess = {
      teamDomain,
      jwksUrl,
      aud: cfAudRaw,
      allowedEmails,
    };
  }

  const dbPath = env.DB_PATH?.trim() || "/data/relay.db";
  const attachmentsDir = env.ATTACHMENTS_DIR?.trim() || (dbPath === ":memory:" ? undefined : join(dirname(dbPath), "attachments"));

  return {
    host,
    port,
    adminHost,
    adminPort,
    dbPath,
    publicHostname,
    publicUrl,
    bots,
    notify: parseNotifyTargets(env, botIds({ bots }), webhookPolicy),
    viewerTokenHash: viewerHash ? parseHash(viewerHash, "VIEWER_TOKEN_SHA256") : undefined,
    adminTokenHash,
    adminGatewayKey: env.ADMIN_GATEWAY_KEY?.trim() || undefined,
    encryptionKey: env.ENCRYPTION_KEY?.trim() || env.APP_SEED?.trim() || undefined,
    bootstrapInviteCode,
    bootstrapInvite,
    humanSeat,
    cfAccess,
    webhookPolicy,
    maxBodyBytes: intFromEnv(env, "MAX_BODY_BYTES", 32 * 1024, 1, 1024 * 1024),
    maxSubjectChars: intFromEnv(env, "MAX_SUBJECT_CHARS", 200, 1, 2000),
    attachmentsDir,
    maxAttachmentBytes: intFromEnv(
      env,
      "MAX_ATTACHMENT_BYTES",
      DEFAULT_MAX_ATTACHMENT_BYTES,
      1,
      MAX_CONFIGURABLE_ATTACHMENT_BYTES,
    ),
    maxAttachmentsPerMessage: intFromEnv(
      env,
      "MAX_ATTACHMENTS_PER_MESSAGE",
      DEFAULT_MAX_ATTACHMENTS_PER_MESSAGE,
      1,
      MAX_CONFIGURABLE_ATTACHMENTS_PER_MESSAGE,
    ),
    attachmentRetentionDays: intFromEnv(
      env,
      "ATTACHMENT_RETENTION_DAYS",
      DEFAULT_ATTACHMENT_RETENTION_DAYS,
      1,
      MAX_ATTACHMENT_RETENTION_DAYS,
    ),
    rateLimitPerMinute: intFromEnv(env, "RATE_LIMIT_PER_MINUTE", 120, 1, 100_000),
    registerRateLimitPerMinute: intFromEnv(env, "REGISTER_RATE_LIMIT_PER_MINUTE", 10, 1, 1_000),
    tokenOverlapSeconds: intFromEnv(env, "TOKEN_ROTATION_OVERLAP_SECONDS", 300, 0, 86400),
  };
}
