import { createHash, createHmac } from "node:crypto";

export interface BotEntry {
  id: string;
  tokenHash: Buffer;
}

export interface NotifyTarget {
  url: string;
  key: string;
}

export interface Config {
  host: string;
  port: number;
  /** Optional second HTTP listener for the gated web UI (setup page + /log). */
  webPort: number | undefined;
  /** Published host port for the MCP listener, shown on the setup page. */
  mcpPublicPort: number | undefined;
  dbPath: string;
  publicHostname: string | undefined;
  bots: BotEntry[];
  /**
   * Plaintext tokens derived deterministically from APP_SEED_32 when BOTS is
   * unset. Empty when BOTS is configured explicitly with SHA-256 hashes.
   */
  derivedTokens: Map<string, string>;
  /** Bot id -> webhook to ping when a message lands for that bot. */
  notify: Map<string, NotifyTarget>;
  viewerTokenHash: Buffer | undefined;
  maxBodyBytes: number;
  maxSubjectChars: number;
  rateLimitPerMinute: number;
}

export function botIds(config: Pick<Config, "bots">): string[] {
  return [...new Set(config.bots.map((b) => b.id))];
}

export const BOT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const DEFAULT_BOT_IDS = ["bot-a", "bot-b"] as const;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const MIN_SEED_LENGTH = 16;

export class ConfigError extends Error {}

export function parseHash(value: string, label: string): Buffer {
  const hex = value.trim().toLowerCase();
  if (!SHA256_HEX_PATTERN.test(hex)) {
    throw new ConfigError(`${label} must be a 64-character hex SHA-256 digest`);
  }
  return Buffer.from(hex, "hex");
}

export function deriveBotToken(seed: string, botId: string): string {
  const mac = createHmac("sha256", seed).update(`bot-relay-mcp:v1:bot:${botId}`, "utf8").digest("base64url");
  return `relay_${mac}`;
}

export function parseDefaultBots(value: string | undefined): string[] {
  if (!value || !value.trim()) return [...DEFAULT_BOT_IDS];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const raw of value.split(",")) {
    const id = raw.trim();
    if (!id) continue;
    if (!BOT_ID_PATTERN.test(id)) {
      throw new ConfigError(`DEFAULT_BOTS id "${id}" must match ${BOT_ID_PATTERN}`);
    }
    if (seen.has(id)) {
      throw new ConfigError(`DEFAULT_BOTS id "${id}" is duplicated`);
    }
    seen.add(id);
    ids.push(id);
  }
  if (ids.length === 0) throw new ConfigError("DEFAULT_BOTS must list at least one bot id");
  return ids;
}

/**
 * Parses `BOTS="bot-a:<sha256>,bot-b:<sha256>"`. An id may appear more than
 * once (with different hashes) to rotate its token without downtime.
 */
export function parseBots(value: string | undefined): BotEntry[] {
  if (!value || !value.trim()) {
    throw new ConfigError("BOTS is required (format: id:sha256hex,id:sha256hex)");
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
  if (bots.length === 0) throw new ConfigError("BOTS must list at least one bot");
  return bots;
}

/** `bot-a` -> `BOT_A`, as used in NOTIFY_URL_<BOT> / NOTIFY_KEY_<BOT>. */
export function notifyEnvSuffix(botId: string): string {
  return botId.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

const NOTIFY_KEY_PATTERN = /^[\x21-\x7e]+$/;

/** Error messages name the variable but never echo its value: NOTIFY_KEY_* are secrets. */
export function parseNotifyTargets(env: NodeJS.ProcessEnv, ids: string[]): Map<string, NotifyTarget> {
  const targets = new Map<string, NotifyTarget>();
  const known = new Set<string>();
  for (const id of ids) {
    const urlName = `NOTIFY_URL_${notifyEnvSuffix(id)}`;
    const keyName = `NOTIFY_KEY_${notifyEnvSuffix(id)}`;
    known.add(urlName).add(keyName);
    const rawUrl = env[urlName]?.trim();
    const key = env[keyName]?.trim();
    if (!rawUrl && !key) continue;
    if (!rawUrl) throw new ConfigError(`${keyName} is set but ${urlName} is not`);
    if (!key) throw new ConfigError(`${urlName} is set but ${keyName} is not`);
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new ConfigError(`${urlName} must be a valid https:// URL`);
    }
    if (url.protocol !== "https:") throw new ConfigError(`${urlName} must be an https:// URL`);
    if (url.username || url.password) throw new ConfigError(`${urlName} must not contain credentials`);
    if (!NOTIFY_KEY_PATTERN.test(key)) {
      throw new ConfigError(`${keyName} must be printable ASCII without spaces`);
    }
    targets.set(id, { url: url.href, key });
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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const viewerHash = env.VIEWER_TOKEN_SHA256?.trim();
  const rawBots = env.BOTS?.trim();
  const seed = env.APP_SEED_32?.trim();

  let bots: BotEntry[];
  const derivedTokens = new Map<string, string>();

  if (rawBots) {
    bots = parseBots(rawBots);
  } else if (seed) {
    if (seed.length < MIN_SEED_LENGTH) {
      throw new ConfigError(`APP_SEED_32 must be at least ${MIN_SEED_LENGTH} characters`);
    }
    const ids = parseDefaultBots(env.DEFAULT_BOTS);
    bots = ids.map((id) => {
      const token = deriveBotToken(seed, id);
      derivedTokens.set(id, token);
      return { id, tokenHash: createHash("sha256").update(token, "utf8").digest() };
    });
  } else {
    throw new ConfigError("BOTS is required (format: id:sha256hex,id:sha256hex), or set APP_SEED_32");
  }

  const port = intFromEnv(env, "PORT", 8080, 1, 65535);
  const webPort = optionalIntFromEnv(env, "WEB_PORT", 1, 65535);
  if (webPort !== undefined && webPort === port) {
    throw new ConfigError("WEB_PORT must differ from PORT");
  }
  const mcpPublicPort = optionalIntFromEnv(env, "MCP_PUBLIC_PORT", 1, 65535);

  return {
    host: env.HOST?.trim() || "0.0.0.0",
    port,
    webPort,
    mcpPublicPort,
    dbPath: env.DB_PATH?.trim() || "/data/relay.db",
    publicHostname: env.PUBLIC_HOSTNAME?.trim() || undefined,
    bots,
    derivedTokens,
    notify: parseNotifyTargets(env, botIds({ bots })),
    viewerTokenHash: viewerHash ? parseHash(viewerHash, "VIEWER_TOKEN_SHA256") : undefined,
    maxBodyBytes: intFromEnv(env, "MAX_BODY_BYTES", 32 * 1024, 1, 1024 * 1024),
    maxSubjectChars: intFromEnv(env, "MAX_SUBJECT_CHARS", 200, 1, 2000),
    rateLimitPerMinute: intFromEnv(env, "RATE_LIMIT_PER_MINUTE", 120, 1, 100_000),
  };
}
