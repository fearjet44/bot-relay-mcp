import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { unlinkSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import {
  AttachmentError,
  cleanupStaleTempFiles,
  decodeBase64Strict,
  DEFAULT_ATTACHMENT_RETENTION_DAYS,
  DEFAULT_MAX_ATTACHMENT_BYTES,
  DEFAULT_MAX_ATTACHMENTS_PER_MESSAGE,
  deleteAttachmentFile,
  readAttachmentFile,
  sanitizeContentType,
  sanitizeFilename,
  writeAttachmentFile,
} from "./attachments.ts";
import { generateInviteCode, generateRecoveryCode, generateToken, sha256 } from "./auth.ts";
import { ConfigError, normalizePublicUrl, type BotEntry, type HumanSeatConfig, type NotifyTarget } from "./config.ts";
import { decryptSecret, encryptSecret } from "./crypto.ts";
import { transaction } from "./db.ts";
import {
  DEFAULT_WEBHOOK_POLICY,
  validateWebhookSecret,
  validateWebhookUrl,
  WebhookUrlError,
  type WebhookPolicy,
} from "./webhook-url.ts";

export class RelayError extends Error {
  readonly code: string;
  readonly botId?: string | undefined;
  constructor(code: string, message: string, botId?: string) {
    super(message);
    this.code = code;
    this.botId = botId;
  }
}

export interface StoreLimits {
  maxBodyBytes: number;
  maxSubjectChars: number;
  maxAttachmentBytes?: number | undefined;
  maxAttachmentsPerMessage?: number | undefined;
  attachmentRetentionDays?: number | undefined;
}

export interface RelayStoreOptions {
  now?: (() => Date) | undefined;
  encryptionKey?: Buffer | undefined;
  webhookPolicy?: WebhookPolicy | undefined;
  envNotify?: ReadonlyMap<string, NotifyTarget> | undefined;
  tokenOverlapSeconds?: number | undefined;
  humanSeat?: HumanSeatConfig | undefined;
  attachmentsDir?: string | undefined;
}

export interface AttachmentInput {
  filename: string;
  content_base64: string;
  content_type?: string | undefined;
}

export interface AttachmentView {
  attachment_id: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  created_at: string;
  expires_at: string;
  expired: boolean;
  deleted_at: string | null;
  download_path: string;
  download_url?: string | undefined;
}

export interface AttachmentData {
  attachment_id: string;
  message_id: string;
  thread_id: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  created_at: string;
  expires_at: string;
  bytes: Buffer;
}

export interface AttachmentSweepResult {
  deleted: number;
  freed_bytes: number;
  attachment_ids: string[];
  message_ids: string[];
}

export interface HumanSeatInfo {
  id: string;
  display_name: string | null;
  source: "env" | "db";
}

export interface HumanThreadView extends ThreadView {
  is_participant: boolean;
}

export interface VerifiedHumanStamp {
  identity: string;
  via: "cloudflare-access";
  at: string;
}

export interface ApprovalSummary {
  approval_id: string;
  target_message_id: string;
  request_id: string | null;
  note: string | null;
}

export interface ApprovalEventMeta {
  approval_id: string;
  target_message_id: string;
  request_id: string | null;
}

export interface ApprovalRecord {
  approval_id: string;
  target_message_id: string;
  thread_id: string;
  request_id: string | null;
  approval_message_id: string;
  approver_seat_id: string;
  note: string | null;
  verified_human: VerifiedHumanStamp;
  created_at: string;
}

export interface RecipientReceipt {
  bot_id: string;
  delivered_at: string | null;
  read_at: string | null;
  acked_at: string | null;
  bounced_at: string | null;
}

export interface MessageStatusView {
  message_id: string;
  thread_id: string;
  to: string;
  recipients: string[];
  created_at: string;
  delivered_at: string | null;
  read_at: string | null;
  acked_at: string | null;
  bounced_at: string | null;
  receipts: RecipientReceipt[];
}

export interface MessageStatusResult {
  messages: MessageStatusView[];
  not_found: string[];
}

export interface MessageView {
  message_id: string;
  thread_id: string;
  from: string;
  /** Comma-joined recipients (identical to the single bot id for 1:1 messages). */
  to: string;
  recipients: string[];
  subject: string | null;
  body: string;
  created_at: string;
  direction: "incoming" | "outgoing";
  /** Incoming: caller's receipt; outgoing: aggregate across non-bounced recipients (same as peer receipt in 1:1). */
  delivered_at: string | null;
  read_at: string | null;
  acked_at: string | null;
  bounced_at: string | null;
  receipts: RecipientReceipt[];
  verified_human: VerifiedHumanStamp | null;
  approval?: ApprovalSummary | undefined;
  attachments?: AttachmentView[] | undefined;
}

export interface MessageMeta {
  seq: number;
  message_id: string;
  thread_id: string;
  from: string;
  to: string;
  recipients: string[];
  subject: string | null;
  created_at: string;
  verified_human?: VerifiedHumanStamp | undefined;
  approval?: ApprovalEventMeta | undefined;
  attachment_count?: number | undefined;
}

export interface ThreadView {
  thread_id: string;
  subject: string | null;
  /** For 1:1 threads, the other participant; null for 3+ participant group threads. */
  peer: string | null;
  participants: string[];
  created_by: string;
  created_at: string;
  last_message_at: string;
  message_count: number;
  unread_count: number;
}

export type AuditStatus = "ok" | "error" | "rate_limited" | "unauthorized" | "forbidden" | "delivered" | "failed";

export interface AuditEntry {
  id: number;
  ts: string;
  bot_id: string | null;
  tool: string;
  message_ids: string[];
  status: string;
  detail: string | null;
}

export interface ViewerMessage {
  message_id: string;
  thread_id: string;
  from: string;
  to: string;
  recipients: string[];
  subject: string | null;
  body: string;
  created_at: string;
  delivered_at: string | null;
  read_at: string | null;
  acked_at: string | null;
  bounced_at: string | null;
  receipts: RecipientReceipt[];
  verified_human: VerifiedHumanStamp | null;
  approval?: ApprovalSummary | undefined;
  attachments?: AttachmentView[] | undefined;
}

export interface WebhookInfo {
  registered: boolean;
  url: string | null;
  enabled: boolean;
  has_secret: boolean;
  source: "db" | "env" | "none";
  last_status: string | null;
  last_at: string | null;
  consecutive_failures: number;
}

export interface BotSummary {
  id: string;
  display_name: string | null;
  source: "db" | "env";
  status: "active" | "revoked";
  created_at: string | null;
  last_seen_at: string | null;
  revoked_at: string | null;
  active_tokens: number;
  recovery_codes_remaining: number;
  unread_count: number;
  webhook: WebhookInfo;
}

export interface TokenRotationResult {
  token_id: string;
  token: string;
  revoked_count: number;
  overlap_seconds: number;
  old_tokens_expire_at: string | null;
}

export interface RecoveryCodeSummary {
  id: string;
  code_prefix: string;
  created_at: string;
  used_at: string | null;
  revoked_at: string | null;
  status: "active" | "used" | "revoked";
}

export interface RecoveryResult {
  bot_id: string;
  display_name: string | null;
  token_id: string;
  token: string;
  revoked_count: number;
  overlap_seconds: number;
  old_tokens_expire_at: string | null;
  remaining_recovery_codes: number;
}

export interface InviteSummary {
  id: string;
  code_prefix: string;
  bot_id: string | null;
  label: string | null;
  max_uses: number;
  uses: number;
  expires_at: string | null;
  created_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
  status: "active" | "expired" | "exhausted" | "revoked";
}

export interface RegistrationResult {
  bot_id: string;
  display_name: string | null;
  token: string;
  webhook: { url: string; secret: string | null; enabled: boolean } | null;
  inherited_history: boolean;
  history_warning?: string | undefined;
}

export interface DeleteBotResult {
  bot_id: string;
  revoked_tokens: number;
  revoked_recovery_codes: number;
  unread_bounced: number;
  bounces: MessageMeta[];
  history_warning: string;
}

interface MessageRow {
  seq?: number;
  id: string;
  thread_id: string;
  sender: string;
  subject: string | null;
  body: string;
  verified_human_json: string | null;
  created_at: string;
}

interface ApprovalRow {
  id: string;
  target_message_id: string;
  thread_id: string;
  request_id: string | null;
  approval_message_id: string;
  approver_seat_id: string;
  note: string | null;
  verified_human_json: string;
  created_at: string;
}

interface ThreadRow {
  id: string;
  subject: string | null;
  created_by: string;
  created_at: string;
  last_message_at: string;
}

interface BotRow {
  id: string;
  display_name: string | null;
  created_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
  webhook_url: string | null;
  webhook_secret_enc: string | null;
  webhook_enabled: number;
  webhook_last_status: string | null;
  webhook_last_at: string | null;
  webhook_consecutive_failures: number;
}

interface InviteRow {
  id: string;
  code_hash: string;
  code_prefix: string;
  bot_id: string | null;
  label: string | null;
  max_uses: number;
  uses: number;
  expires_at: string | null;
  created_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
}

interface RecoveryCodeRow {
  id: string;
  bot_id: string;
  code_hash: string;
  code_prefix: string;
  created_at: string;
  used_at: string | null;
  revoked_at: string | null;
}

export const MAX_READ_LIMIT = 200;
export const MAX_ACK_IDS = 200;
export const MAX_STATUS_IDS = 200;
export const MAX_THREAD_PARTICIPANTS = 50;
export const DEFAULT_TOKEN_OVERLAP_SECONDS = 300;
export const MAX_TOKEN_OVERLAP_SECONDS = 86400;
export const DEFAULT_RECOVERY_CODE_COUNT = 5;
export const MAX_RECOVERY_CODES = 20;
export const SYSTEM_SENDER_ID = "relay";
const RESERVED_BOT_IDS = new Set([SYSTEM_SENDER_ID]);
const BOT_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const LAST_SEEN_THROTTLE_MS = 60_000;

function normalizeRecipients(to: string | string[] | undefined, me: string): string[] | undefined {
  if (to === undefined) return undefined;
  const raw = Array.isArray(to) ? to : [to];
  if (raw.length === 0) {
    throw new RelayError("invalid_recipient", "at least one recipient is required");
  }
  const trimmed = raw.map((item) => item.trim());
  if (trimmed.some((item) => item.length === 0)) {
    throw new RelayError("invalid_recipient", "recipient must not be empty");
  }
  const unique = [...new Set(trimmed)].sort();
  if (unique.includes(me)) {
    throw new RelayError("invalid_recipient", "cannot send a message to yourself");
  }
  if (unique.length > MAX_THREAD_PARTICIPANTS - 1) {
    throw new RelayError(
      "too_many_recipients",
      `at most ${MAX_THREAD_PARTICIPANTS - 1} recipients per message`,
    );
  }
  return unique;
}

function maxIsoTimestamp(values: (string | null)[]): string | null {
  let latest: string | null = null;
  for (const val of values) {
    if (val !== null && (latest === null || val > latest)) latest = val;
  }
  return latest;
}

function summarizeReceipts(rcpts: RecipientReceipt[]): {
  delivered_at: string | null;
  read_at: string | null;
  acked_at: string | null;
  bounced_at: string | null;
} {
  if (rcpts.length === 0) return { delivered_at: null, read_at: null, acked_at: null, bounced_at: null };
  if (rcpts.length === 1) {
    return {
      delivered_at: rcpts[0]!.delivered_at,
      read_at: rcpts[0]!.read_at,
      acked_at: rcpts[0]!.acked_at,
      bounced_at: rcpts[0]!.bounced_at,
    };
  }
  const allBounced = rcpts.every((r) => r.bounced_at !== null);
  const bouncedAt = allBounced ? maxIsoTimestamp(rcpts.map((r) => r.bounced_at)) : null;
  const active = rcpts.filter((r) => r.bounced_at === null);
  const deliveredAt =
    active.length > 0 && active.every((r) => r.delivered_at !== null)
      ? maxIsoTimestamp(active.map((r) => r.delivered_at))
      : null;
  const readAt =
    active.length > 0 && active.every((r) => r.read_at !== null)
      ? maxIsoTimestamp(active.map((r) => r.read_at))
      : null;
  const ackedAt =
    active.length > 0 && active.every((r) => r.acked_at !== null)
      ? maxIsoTimestamp(active.map((r) => r.acked_at))
      : null;
  return { delivered_at: deliveredAt, read_at: readAt, acked_at: ackedAt, bounced_at: bouncedAt };
}

function validateValidBotId(id: string): void {
  if (!BOT_ID_RE.test(id)) {
    throw new RelayError("invalid_bot_id", "bot_id must be lowercase letters, digits and dashes (max 63 chars)");
  }
  if (RESERVED_BOT_IDS.has(id)) {
    throw new RelayError("reserved_bot_id", `bot_id "${id}" is reserved for relay system messages`);
  }
}

function parseOverlapSeconds(overlapSeconds: number): number {
  if (!Number.isInteger(overlapSeconds) || overlapSeconds < 0 || overlapSeconds > MAX_TOKEN_OVERLAP_SECONDS) {
    throw new RelayError(
      "invalid_overlap",
      `overlap_seconds must be an integer between 0 and ${MAX_TOKEN_OVERLAP_SECONDS}`,
    );
  }
  return overlapSeconds;
}

function normalizeSince(since: string | undefined): string | undefined {
  if (since === undefined) return undefined;
  const ms = Date.parse(since);
  if (Number.isNaN(ms)) throw new RelayError("invalid_since", "since must be an ISO-8601 timestamp");
  return new Date(ms).toISOString();
}

function clampLimit(limit: number | undefined, fallback: number): number {
  if (limit === undefined) return fallback;
  return Math.max(1, Math.min(MAX_READ_LIMIT, Math.floor(limit)));
}

function normalizeDisplayName(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 100) throw new RelayError("invalid_display_name", "display_name must be at most 100 characters");
  return trimmed;
}

function parseVerifiedHuman(raw: string | null | undefined): VerifiedHumanStamp | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed.identity === "string" &&
      parsed.via === "cloudflare-access" &&
      typeof parsed.at === "string"
    ) {
      return {
        identity: parsed.identity,
        via: "cloudflare-access",
        at: parsed.at,
      };
    }
  } catch {
    // Ignore malformed stamp JSON.
  }
  return null;
}

function buildVerifiedStamp(
  verifiedIdentity: { identity: string; via: "cloudflare-access" } | null | undefined,
  createdAt: string,
): VerifiedHumanStamp | null {
  if (!verifiedIdentity || verifiedIdentity.via !== "cloudflare-access") return null;
  const identity = verifiedIdentity.identity.trim();
  if (!identity) return null;
  return { identity, via: "cloudflare-access", at: createdAt };
}

export class RelayStore {
  private readonly db: DatabaseSync;
  private readonly envBotIds: ReadonlySet<string>;
  private readonly envBotEntries: readonly BotEntry[];
  private readonly envNotify: ReadonlyMap<string, NotifyTarget>;
  private readonly limits: StoreLimits;
  private readonly now: () => Date;
  private readonly encryptionKey: Buffer;
  private readonly webhookPolicy: WebhookPolicy;
  private readonly defaultTokenOverlapSeconds: number;
  private readonly envHumanSeat: HumanSeatConfig | undefined;
  private readonly attachmentsDir: string | undefined;
  private readonly maxAttachmentBytes: number;
  private readonly maxAttachmentsPerMessage: number;
  private readonly attachmentRetentionDays: number;
  private readonly lastSeenCache = new Map<string, number>();

  constructor(
    db: DatabaseSync,
    envBots: Iterable<string | BotEntry>,
    limits: StoreLimits,
    optsOrNow?: (() => Date) | RelayStoreOptions,
  ) {
    this.db = db;
    const ids = new Set<string>();
    const entries: BotEntry[] = [];
    for (const item of envBots) {
      if (typeof item === "string") {
        ids.add(item);
      } else {
        ids.add(item.id);
        entries.push(item);
      }
    }
    this.envBotIds = ids;
    this.envBotEntries = entries;
    this.limits = limits;
    this.maxAttachmentBytes = limits.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
    this.maxAttachmentsPerMessage = limits.maxAttachmentsPerMessage ?? DEFAULT_MAX_ATTACHMENTS_PER_MESSAGE;
    this.attachmentRetentionDays = limits.attachmentRetentionDays ?? DEFAULT_ATTACHMENT_RETENTION_DAYS;
    if (typeof optsOrNow === "function") {
      this.now = optsOrNow;
      this.encryptionKey = randomBytes(32);
      this.webhookPolicy = DEFAULT_WEBHOOK_POLICY;
      this.envNotify = new Map();
      this.defaultTokenOverlapSeconds = DEFAULT_TOKEN_OVERLAP_SECONDS;
      this.envHumanSeat = undefined;
      this.attachmentsDir = undefined;
    } else {
      this.now = optsOrNow?.now ?? (() => new Date());
      this.encryptionKey = optsOrNow?.encryptionKey ?? randomBytes(32);
      this.webhookPolicy = optsOrNow?.webhookPolicy ?? DEFAULT_WEBHOOK_POLICY;
      this.envNotify = optsOrNow?.envNotify ?? new Map();
      this.defaultTokenOverlapSeconds =
        optsOrNow?.tokenOverlapSeconds !== undefined
          ? parseOverlapSeconds(optsOrNow.tokenOverlapSeconds)
          : DEFAULT_TOKEN_OVERLAP_SECONDS;
      this.envHumanSeat = optsOrNow?.humanSeat;
      this.attachmentsDir = optsOrNow?.attachmentsDir;
    }
  }

  private hasHistoryForBot(botId: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM messages WHERE sender = ?
           UNION ALL
           SELECT 1 FROM receipts WHERE bot_id = ?
           UNION ALL
           SELECT 1 FROM thread_participants WHERE participant_id = ?
           LIMIT 1`,
        )
        .get(botId, botId, botId) !== undefined
    );
  }

  private historyWarningFor(botId: string, inherited: boolean): string | undefined {
    return inherited
      ? `Historical threads and messages already exist for "${botId}". This bot will inherit visibility into that history.`
      : undefined;
  }

  private timestamp(): string {
    return this.now().toISOString();
  }

  private allActiveBotIds(): Set<string> {
    const active = new Set<string>(this.envBotIds);
    const rows = this.db.prepare("SELECT id FROM bots WHERE revoked_at IS NULL").all() as unknown as { id: string }[];
    for (const row of rows) active.add(row.id);
    return active;
  }

  getHumanSeat(): HumanSeatInfo | null {
    if (this.envHumanSeat) {
      return {
        id: this.envHumanSeat.id,
        display_name: this.envHumanSeat.displayName ?? null,
        source: "env",
      };
    }
    const rawId = this.getSetting("human_seat_id")?.trim();
    if (!rawId || !BOT_ID_RE.test(rawId) || RESERVED_BOT_IDS.has(rawId)) return null;
    const rawDisplay = this.getSetting("human_display_name")?.trim() || null;
    return { id: rawId, display_name: rawDisplay, source: "db" };
  }

  isHumanSeat(id: string): boolean {
    const seat = this.getHumanSeat();
    return seat !== null && seat.id === id;
  }

  setHumanSeat(input: { id: string | null; displayName?: string | null | undefined }): HumanSeatInfo | null {
    if (this.envHumanSeat) {
      throw new RelayError(
        "managed_by_env",
        `human seat "${this.envHumanSeat.id}" is configured via HUMAN_SEAT_ID env var`,
        this.envHumanSeat.id,
      );
    }
    const trimmedId = input.id?.trim() ?? "";
    if (!trimmedId) {
      return transaction(this.db, () => {
        this.deleteSetting("human_seat_id");
        this.deleteSetting("human_display_name");
        this.audit(null, "admin.set_human_seat", [], "ok", "disabled");
        return null;
      });
    }
    validateValidBotId(trimmedId);
    const displayName = normalizeDisplayName(input.displayName);

    return transaction(this.db, () => {
      if (this.envBotIds.has(trimmedId) || this.db.prepare("SELECT 1 FROM bots WHERE id = ?").get(trimmedId)) {
        throw new RelayError(
          "bot_already_exists",
          `id "${trimmedId}" already belongs to a bot and cannot be used for the human seat`,
          trimmedId,
        );
      }
      this.setSetting("human_seat_id", trimmedId);
      if (displayName) {
        this.setSetting("human_display_name", displayName);
      } else {
        this.deleteSetting("human_display_name");
      }
      this.audit(trimmedId, "admin.set_human_seat", [], "ok", trimmedId);
      return { id: trimmedId, display_name: displayName, source: "db" };
    });
  }

  isBotActive(botId: string): boolean {
    if (this.envBotIds.has(botId)) return true;
    const row = this.db
      .prepare("SELECT 1 AS ok FROM bots WHERE id = ? AND revoked_at IS NULL")
      .get(botId) as { ok: number } | undefined;
    return row !== undefined;
  }

  isParticipantActive(id: string): boolean {
    return this.isBotActive(id) || this.isHumanSeat(id);
  }

  private allActiveParticipantIds(): Set<string> {
    const active = this.allActiveBotIds();
    const seat = this.getHumanSeat();
    if (seat) active.add(seat.id);
    return active;
  }

  listActiveAuthEntries(): BotEntry[] {
    const seatId = this.getHumanSeat()?.id;
    const entries: BotEntry[] = this.envBotEntries.filter((e) => e.id !== seatId);
    const rows = this.db
      .prepare(
        `SELECT t.bot_id, t.token_hash
         FROM bot_tokens t
         JOIN bots b ON b.id = t.bot_id
         WHERE t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > ?) AND b.revoked_at IS NULL`,
      )
      .all(this.timestamp()) as unknown as { bot_id: string; token_hash: string }[];
    for (const row of rows) {
      if (row.bot_id === seatId) continue;
      entries.push({ id: row.bot_id, tokenHash: Buffer.from(row.token_hash, "hex") });
    }
    return entries;
  }

  touchBotSeen(botId: string, tokenHashHex?: string): void {
    const nowMs = this.now().getTime();
    const prev = this.lastSeenCache.get(botId);
    if (prev !== undefined && nowMs - prev < LAST_SEEN_THROTTLE_MS) return;
    this.lastSeenCache.set(botId, nowMs);
    const ts = new Date(nowMs).toISOString();
    try {
      this.db.prepare("UPDATE bots SET last_seen_at = ? WHERE id = ?").run(ts, botId);
      if (tokenHashHex) {
        this.db.prepare("UPDATE bot_tokens SET last_used_at = ? WHERE token_hash = ?").run(ts, tokenHashHex);
      }
    } catch {
      // Best-effort telemetry; never break a request.
    }
  }

  listPeers(me: string): { self: string; peers: string[] } {
    return { self: me, peers: [...this.allActiveParticipantIds()].filter((id) => id !== me).sort() };
  }

  postMessage(
    me: string,
    input: {
      to?: string | string[] | undefined;
      body: string;
      subject?: string | undefined;
      thread_id?: string | undefined;
      attachments?: AttachmentInput[] | undefined;
    },
  ): { seq: number; message_id: string; thread_id: string; recipients: string[]; created_at: string; attachments: AttachmentView[] } {
    const posted = transaction(this.db, () => this.postMessageInTx(me, input, false, null));
    return {
      seq: posted.seq,
      message_id: posted.message_id,
      thread_id: posted.thread_id,
      recipients: posted.recipients,
      created_at: posted.created_at,
      attachments: posted.attachments,
    };
  }

  postMessageAsHuman(
    humanId: string,
    input: {
      to?: string | string[] | undefined;
      body: string;
      subject?: string | undefined;
      thread_id?: string | undefined;
      attachments?: AttachmentInput[] | undefined;
    },
    verifiedIdentity?: { identity: string; via: "cloudflare-access" } | null,
  ): {
    seq: number;
    message_id: string;
    thread_id: string;
    recipients: string[];
    created_at: string;
    joined_thread: boolean;
    verified_human: VerifiedHumanStamp | null;
    attachments: AttachmentView[];
  } {
    return transaction(this.db, () => this.postMessageInTx(humanId, input, true, verifiedIdentity));
  }

  createHumanApproval(
    humanId: string,
    input: {
      message_id: string;
      request_id?: string | undefined;
      note?: string | undefined;
      verified_identity: { identity: string; via: "cloudflare-access" };
    },
  ): {
    seq: number;
    approval: ApprovalRecord;
    recipients: string[];
    subject: string | null;
    joined_thread: boolean;
  } {
    const targetMessageId = input.message_id.trim();
    if (!targetMessageId) {
      throw new RelayError("message_not_found", "message_id is required");
    }
    const requestId = input.request_id?.trim() || null;
    if (requestId !== null && requestId.length > 128) {
      throw new RelayError("invalid_request_id", "request_id must be at most 128 characters");
    }
    const note = input.note?.trim() || null;

    return transaction(this.db, () => {
      const target = this.db
        .prepare("SELECT id, thread_id, sender, subject FROM messages WHERE id = ?")
        .get(targetMessageId) as { id: string; thread_id: string; sender: string; subject: string | null } | undefined;
      if (!target) {
        throw new RelayError("message_not_found", `message ${targetMessageId} not found`);
      }
      if (target.sender === SYSTEM_SENDER_ID || target.sender === humanId) {
        throw new RelayError(
          "invalid_approval_target",
          `cannot approve a ${target.sender === SYSTEM_SENDER_ID ? "system" : "human"} message`,
        );
      }

      const createdAt = this.timestamp();
      const stamp = buildVerifiedStamp(input.verified_identity, createdAt);
      if (!stamp) {
        throw new RelayError("verified_access_required", "Verified Cloudflare Access identity is required");
      }

      const existingParticipants = this.getThreadParticipants(target.thread_id);
      let joinedThread = false;
      if (!existingParticipants.includes(humanId)) {
        if (existingParticipants.length >= MAX_THREAD_PARTICIPANTS) {
          throw new RelayError(
            "too_many_recipients",
            `thread ${target.thread_id} already has the maximum of ${MAX_THREAD_PARTICIPANTS} participants`,
          );
        }
        this.db
          .prepare("INSERT INTO thread_participants (thread_id, participant_id, joined_at) VALUES (?, ?, ?)")
          .run(target.thread_id, humanId, createdAt);
        joinedThread = true;
      }

      const activeOthers = existingParticipants.filter((p) => p !== humanId && this.isParticipantActive(p));
      if (activeOthers.length === 0) {
        throw new RelayError("unknown_recipient", `no active recipients remain in thread ${target.thread_id}`);
      }

      const body = `Approved ${target.id}${requestId ? ` (request ${requestId})` : ""}${note ? `: ${note}` : ""}`;
      const bodyBytes = Buffer.byteLength(body, "utf8");
      if (bodyBytes > this.limits.maxBodyBytes) {
        throw new RelayError(
          "body_too_large",
          `approval note exceeds the ${this.limits.maxBodyBytes}-byte message limit`,
        );
      }

      const stampJson = JSON.stringify(stamp);
      const { seq, messageId } = this.insertMessageAndReceipts(
        target.thread_id,
        humanId,
        target.subject,
        body,
        stampJson,
        createdAt,
        activeOthers,
      );

      const approvalId = `apr_${randomUUID()}`;
      this.db
        .prepare(
          `INSERT INTO approvals
             (id, target_message_id, thread_id, request_id, approval_message_id, approver_seat_id, note, verified_human_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(approvalId, target.id, target.thread_id, requestId, messageId, humanId, note, stampJson, createdAt);

      return {
        seq,
        approval: {
          approval_id: approvalId,
          target_message_id: target.id,
          thread_id: target.thread_id,
          request_id: requestId,
          approval_message_id: messageId,
          approver_seat_id: humanId,
          note,
          verified_human: stamp,
          created_at: createdAt,
        },
        recipients: activeOthers,
        subject: target.subject,
        joined_thread: joinedThread,
      };
    });
  }

  listApprovals(filter: { thread_id?: string | undefined; message_id?: string | undefined; request_id?: string | undefined; limit?: number | undefined } = {}): ApprovalRecord[] {
    const limit = clampLimit(filter.limit, 50);
    const where: string[] = ["1 = 1"];
    const params: (string | number)[] = [];
    if (filter.thread_id) {
      where.push("thread_id = ?");
      params.push(filter.thread_id);
    }
    if (filter.message_id) {
      where.push("target_message_id = ?");
      params.push(filter.message_id);
    }
    if (filter.request_id) {
      where.push("request_id = ?");
      params.push(filter.request_id);
    }
    params.push(limit);
    const rows = this.db
      .prepare(
        `SELECT id, target_message_id, thread_id, request_id, approval_message_id, approver_seat_id, note, verified_human_json, created_at
         FROM approvals
         WHERE ${where.join(" AND ")}
         ORDER BY created_at ASC, rowid ASC
         LIMIT ?`,
      )
      .all(...params) as unknown as ApprovalRow[];
    return rows.map((r) => ({
      approval_id: r.id,
      target_message_id: r.target_message_id,
      thread_id: r.thread_id,
      request_id: r.request_id,
      approval_message_id: r.approval_message_id,
      approver_seat_id: r.approver_seat_id,
      note: r.note,
      verified_human: parseVerifiedHuman(r.verified_human_json)!,
      created_at: r.created_at,
    }));
  }

  private insertMessageAndReceipts(
    threadId: string,
    sender: string,
    subject: string | null,
    body: string,
    verifiedHumanJson: string | null,
    createdAt: string,
    recipients: string[],
  ): { seq: number; messageId: string } {
    this.db.prepare("UPDATE threads SET last_message_at = ? WHERE id = ?").run(createdAt, threadId);
    const messageId = `msg_${randomUUID()}`;
    const inserted = this.db
      .prepare(
        `INSERT INTO messages (id, thread_id, sender, subject, body, verified_human_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(messageId, threadId, sender, subject, body, verifiedHumanJson, createdAt);
    const insertReceipt = this.db.prepare("INSERT INTO receipts (message_id, bot_id) VALUES (?, ?)");
    for (const recipient of recipients) {
      insertReceipt.run(messageId, recipient);
    }
    return { seq: Number(inserted.lastInsertRowid), messageId };
  }

  private prepareAttachments(raw: AttachmentInput[] | undefined): {
    id: string;
    filename: string;
    contentType: string;
    bytes: Buffer;
    sizeBytes: number;
    sha256: string;
    storagePath: string;
  }[] {
    if (!raw || raw.length === 0) return [];
    if (!this.attachmentsDir) {
      throw new RelayError("attachments_disabled", "attachments storage is not configured");
    }
    if (raw.length > this.maxAttachmentsPerMessage) {
      throw new RelayError(
        "too_many_attachments",
        `at most ${this.maxAttachmentsPerMessage} attachments per message`,
      );
    }
    try {
      return raw.map((item) => {
        const filename = sanitizeFilename(item.filename);
        const contentType = sanitizeContentType(item.content_type);
        const bytes = decodeBase64Strict(item.content_base64, this.maxAttachmentBytes);
        const digest = createHash("sha256").update(bytes).digest("hex");
        const id = `att_${randomUUID()}`;
        return {
          id,
          filename,
          contentType,
          bytes,
          sizeBytes: bytes.length,
          sha256: digest,
          storagePath: id,
        };
      });
    } catch (err) {
      if (err instanceof AttachmentError) {
        throw new RelayError(err.code, err.message);
      }
      throw err;
    }
  }

  private postMessageInTx(
    me: string,
    input: {
      to?: string | string[] | undefined;
      body: string;
      subject?: string | undefined;
      thread_id?: string | undefined;
      attachments?: AttachmentInput[] | undefined;
    },
    allowJoinThread: boolean,
    verifiedIdentity?: { identity: string; via: "cloudflare-access" } | null,
  ): {
    seq: number;
    message_id: string;
    thread_id: string;
    recipients: string[];
    created_at: string;
    joined_thread: boolean;
    verified_human: VerifiedHumanStamp | null;
    attachments: AttachmentView[];
  } {
    const requested = normalizeRecipients(input.to, me);
    if (!input.thread_id) {
      if (requested === undefined) {
        throw new RelayError("invalid_recipient", "to is required when starting a new thread");
      }
      for (const r of requested) {
        if (!this.isParticipantActive(r)) {
          throw new RelayError("unknown_recipient", `unknown recipient "${r}"; call list_peers`);
        }
      }
    }
    if (input.body.length === 0) throw new RelayError("empty_body", "body must not be empty");
    const bodyBytes = Buffer.byteLength(input.body, "utf8");
    if (bodyBytes > this.limits.maxBodyBytes) {
      throw new RelayError(
        "body_too_large",
        `body is ${bodyBytes} bytes; the limit is ${this.limits.maxBodyBytes} bytes`,
      );
    }
    const subject = input.subject?.trim() || null;
    if (subject !== null && subject.length > this.limits.maxSubjectChars) {
      throw new RelayError("subject_too_long", `subject exceeds ${this.limits.maxSubjectChars} characters`);
    }
    const preparedAttachments = this.prepareAttachments(input.attachments);

    const createdAt = this.timestamp();
    let threadId: string;
    let recipients: string[];
    let joinedThread = false;
    let newThreadToCreate: { id: string; subject: string | null; participants: string[] } | undefined;
    let participantJoinToInsert: { threadId: string; participantId: string } | undefined;
    if (input.thread_id) {
      let thread: ThreadRow;
      let existingParticipants: string[];
      if (allowJoinThread) {
        const found = this.db.prepare("SELECT * FROM threads WHERE id = ?").get(input.thread_id) as ThreadRow | undefined;
        if (!found) {
          throw new RelayError("thread_not_found", `thread ${input.thread_id} not found`);
        }
        thread = found;
        existingParticipants = this.getThreadParticipants(thread.id);
        if (!existingParticipants.includes(me)) {
          if (existingParticipants.length >= MAX_THREAD_PARTICIPANTS) {
            throw new RelayError(
              "too_many_recipients",
              `thread ${thread.id} already has the maximum of ${MAX_THREAD_PARTICIPANTS} participants`,
            );
          }
          participantJoinToInsert = { threadId: thread.id, participantId: me };
          joinedThread = true;
        }
      } else {
        thread = this.getThreadFor(me, input.thread_id);
        existingParticipants = this.getThreadParticipants(thread.id);
      }

      const otherParticipants = existingParticipants.filter((p) => p !== me);
      const activeOthers = otherParticipants.filter((p) => this.isParticipantActive(p));
      if (requested === undefined) {
        if (activeOthers.length === 0) {
          throw new RelayError("unknown_recipient", `no active recipients remain in thread ${thread.id}`);
        }
        recipients = activeOthers;
      } else {
        for (const r of requested) {
          if (!this.isParticipantActive(r)) {
            throw new RelayError("unknown_recipient", `unknown recipient "${r}"; call list_peers`);
          }
        }
        const matchesParticipants =
          requested.every((r) => otherParticipants.includes(r)) &&
          requested.length === activeOthers.length &&
          activeOthers.every((p) => requested.includes(p));
        if (!matchesParticipants) {
          if (otherParticipants.length === 1 && activeOthers.length === 1) {
            throw new RelayError(
              "thread_mismatch",
              `thread ${thread.id} is with "${otherParticipants[0]}", not "${requested.join(", ")}"`,
            );
          }
          throw new RelayError(
            "thread_mismatch",
            `thread ${thread.id} is a group thread with [${activeOthers.join(", ")}]; omit "to" to reply to all participants or include all of them`,
          );
        }
        recipients = requested;
      }
      threadId = thread.id;
    } else {
      recipients = requested!;
      threadId = `thr_${randomUUID()}`;
      newThreadToCreate = { id: threadId, subject, participants: [me, ...recipients].sort() };
    }

    const writtenPaths: string[] = [];
    try {
      if (newThreadToCreate) {
        this.db
          .prepare(
            `INSERT INTO threads (id, subject, created_by, created_at, last_message_at)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(newThreadToCreate.id, newThreadToCreate.subject, me, createdAt, createdAt);
        const insertParticipant = this.db.prepare(
          "INSERT INTO thread_participants (thread_id, participant_id, joined_at) VALUES (?, ?, ?)",
        );
        for (const participantId of newThreadToCreate.participants) {
          insertParticipant.run(newThreadToCreate.id, participantId, createdAt);
        }
      }
      if (participantJoinToInsert) {
        this.db
          .prepare("INSERT INTO thread_participants (thread_id, participant_id, joined_at) VALUES (?, ?, ?)")
          .run(participantJoinToInsert.threadId, participantJoinToInsert.participantId, createdAt);
      }

      const stamp = buildVerifiedStamp(verifiedIdentity, createdAt);
      const { seq, messageId } = this.insertMessageAndReceipts(
        threadId,
        me,
        subject,
        input.body,
        stamp ? JSON.stringify(stamp) : null,
        createdAt,
        recipients,
      );

      const attachmentViews: AttachmentView[] = [];
      if (preparedAttachments.length > 0) {
        const expiresAt = new Date(Date.parse(createdAt) + this.attachmentRetentionDays * 86_400_000).toISOString();
        const insertAttachment = this.db.prepare(
          `INSERT INTO attachments (id, message_id, filename, content_type, size_bytes, sha256, storage_path, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const att of preparedAttachments) {
          const written = writeAttachmentFile(this.attachmentsDir!, att.storagePath, att.bytes);
          writtenPaths.push(written);
          insertAttachment.run(
            att.id,
            messageId,
            att.filename,
            att.contentType,
            att.sizeBytes,
            att.sha256,
            att.storagePath,
            createdAt,
            expiresAt,
          );
          attachmentViews.push({
            attachment_id: att.id,
            filename: att.filename,
            content_type: att.contentType,
            size_bytes: att.sizeBytes,
            sha256: att.sha256,
            created_at: createdAt,
            expires_at: expiresAt,
            expired: false,
            deleted_at: null,
            download_path: `/attachments/${att.id}`,
          });
        }
      }

      return {
        seq,
        message_id: messageId,
        thread_id: threadId,
        recipients,
        created_at: createdAt,
        joined_thread: joinedThread,
        verified_human: stamp,
        attachments: attachmentViews,
      };
    } catch (err) {
      for (const p of writtenPaths) {
        try {
          unlinkSync(p);
        } catch {
          // Best-effort cleanup of orphaned files on rollback.
        }
      }
      throw err;
    }
  }

  /**
   * - `unread_only` (default): messages addressed to `me` that are not yet read, oldest first.
   * - `replies_only`: when true, restricts results to messages from other participants in threads created by `me`
   *   (excluding threads started by others and excluding `me`'s own outgoing messages even when `unread_only=false`).
   * - otherwise with `since`: incoming and outgoing messages after `since`, oldest first.
   * - otherwise: the most recent `limit` incoming and outgoing messages, in chronological order.
   */
  readMessages(
    me: string,
    input: {
      unread_only?: boolean | undefined;
      replies_only?: boolean | undefined;
      since?: string | undefined;
      thread_id?: string | undefined;
      limit?: number | undefined;
      mark_read?: boolean | undefined;
    },
  ): { messages: MessageView[]; has_more: boolean; marked_read: number } {
    const unreadOnly = input.unread_only ?? true;
    const repliesOnly = input.replies_only ?? false;
    const since = normalizeSince(input.since);
    const limit = clampLimit(input.limit, 50);
    if (input.thread_id) this.getThreadFor(me, input.thread_id);

    const where: string[] = [];
    const params: (string | number)[] = [];
    let fromClause: string;
    if (unreadOnly) {
      fromClause = "FROM messages m JOIN receipts r ON r.message_id = m.id AND r.bot_id = ?";
      params.push(me);
      where.push("r.read_at IS NULL", "r.bounced_at IS NULL");
    } else if (repliesOnly) {
      fromClause = "FROM messages m JOIN receipts r ON r.message_id = m.id AND r.bot_id = ?";
      params.push(me);
    } else {
      fromClause = "FROM messages m";
      where.push("(m.sender = ? OR EXISTS (SELECT 1 FROM receipts r WHERE r.message_id = m.id AND r.bot_id = ?))");
      params.push(me, me);
    }
    if (repliesOnly) {
      fromClause += " JOIN threads t ON t.id = m.thread_id";
      where.push("t.created_by = ?", "m.sender != ?");
      params.push(me, me);
    }
    if (since) {
      where.push("m.created_at > ?");
      params.push(since);
    }
    if (input.thread_id) {
      where.push("m.thread_id = ?");
      params.push(input.thread_id);
    }
    const newestFirst = !unreadOnly && !since;
    const sql = `
      SELECT m.id, m.thread_id, m.sender, m.subject, m.body, m.verified_human_json, m.created_at
      ${fromClause}
      WHERE ${where.join(" AND ")}
      ORDER BY m.seq ${newestFirst ? "DESC" : "ASC"}
      LIMIT ?`;

    return transaction(this.db, () => {
      const rows = this.db.prepare(sql).all(...params, limit + 1) as unknown as MessageRow[];
      const hasMore = rows.length > limit;
      const page = rows.slice(0, limit);
      if (newestFirst) page.reverse();

      const msgIds = page.map((r) => r.id);
      const receiptsMap = this.fetchReceiptsByMessageIds(msgIds);
      const approvalsMap = this.fetchApprovalsByApprovalMessageIds(msgIds);
      const attachmentsMap = this.fetchAttachmentsByMessageIds(msgIds);
      const markedRead = this.advanceReceiptsOnRead(me, page, receiptsMap, Boolean(input.mark_read));

      return {
        messages: page.map((row) =>
          this.toView(me, row, receiptsMap.get(row.id) ?? [], approvalsMap.get(row.id), false, attachmentsMap.get(row.id)),
        ),
        has_more: hasMore,
        marked_read: markedRead,
      };
    });
  }

  unreadCount(me: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM receipts
         WHERE bot_id = ? AND read_at IS NULL AND bounced_at IS NULL`,
      )
      .get(me) as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  /** Metadata-only unread messages after `afterSeq`, for SSE `Last-Event-ID` catch-up. */
  unreadMessagesAfterSeq(me: string, afterSeq: number, limit = 100): MessageMeta[] {
    const rows = this.db
      .prepare(
        `SELECT m.seq, m.id, m.thread_id, m.sender, m.subject, m.verified_human_json, m.created_at
         FROM receipts r JOIN messages m ON m.id = r.message_id
         WHERE r.bot_id = ? AND r.read_at IS NULL AND r.bounced_at IS NULL AND m.seq > ?
         ORDER BY m.seq ASC
         LIMIT ?`,
      )
      .all(me, Math.max(0, Math.floor(afterSeq)), clampLimit(limit, 100)) as unknown as {
      seq: number;
      id: string;
      thread_id: string;
      sender: string;
      subject: string | null;
      verified_human_json: string | null;
      created_at: string;
    }[];
    const msgIds = rows.map((r) => r.id);
    const receiptsMap = this.fetchReceiptsByMessageIds(msgIds);
    const approvalsMap = this.fetchApprovalsByApprovalMessageIds(msgIds);
    const attachmentCountsMap = this.fetchAttachmentCountsByMessageIds(msgIds);
    return rows.map((r) => {
      const recipients = (receiptsMap.get(r.id) ?? []).map((rc) => rc.bot_id);
      const stamp = parseVerifiedHuman(r.verified_human_json);
      const appr = approvalsMap.get(r.id);
      const attCount = attachmentCountsMap.get(r.id) ?? 0;
      return {
        seq: Number(r.seq),
        message_id: r.id,
        thread_id: r.thread_id,
        from: r.sender,
        to: me,
        recipients: recipients.length > 0 ? recipients : [me],
        subject: r.subject,
        created_at: r.created_at,
        ...(stamp ? { verified_human: stamp } : {}),
        ...(appr
          ? {
              approval: {
                approval_id: appr.approval_id,
                target_message_id: appr.target_message_id,
                request_id: appr.request_id,
              },
            }
          : {}),
        ...(attCount > 0 ? { attachment_count: attCount } : {}),
      };
    });
  }

  listThreads(me: string, input: { limit?: number | undefined; since?: string | undefined }): { threads: ThreadView[] } {
    const since = normalizeSince(input.since);
    const limit = clampLimit(input.limit, 20);
    const params: (string | number)[] = [me, me, me, me, me, me];
    let sinceClause = "";
    if (since) {
      sinceClause = "AND t.last_message_at > ?";
      params.push(since);
    }
    params.push(limit);
    const rows = this.db
      .prepare(
        `SELECT t.*,
           (SELECT COUNT(*) FROM messages m
             WHERE m.thread_id = t.id
               AND (m.sender = ? OR EXISTS (SELECT 1 FROM receipts r WHERE r.message_id = m.id AND r.bot_id = ?))) AS message_count,
           (SELECT COUNT(*) FROM messages m JOIN receipts r ON r.message_id = m.id
             WHERE m.thread_id = t.id AND r.bot_id = ? AND r.read_at IS NULL AND r.bounced_at IS NULL) AS unread_count
         FROM threads t
         JOIN thread_participants tp ON tp.thread_id = t.id AND tp.participant_id = ?
         WHERE 1 = 1 ${sinceClause}
         ORDER BY (SELECT MAX(m.seq) FROM messages m
                   WHERE m.thread_id = t.id
                     AND (m.sender = ? OR EXISTS (SELECT 1 FROM receipts r WHERE r.message_id = m.id AND r.bot_id = ?))) DESC,
                  t.last_message_at DESC
         LIMIT ?`,
      )
      .all(...params) as unknown as (ThreadRow & { message_count: number; unread_count: number })[];
    const participantsMap = this.fetchParticipantsByThreadIds(rows.map((t) => t.id));
    return {
      threads: rows.map((t) => {
        const participants = participantsMap.get(t.id) ?? [];
        const others = participants.filter((p) => p !== me);
        return {
          thread_id: t.id,
          subject: t.subject,
          peer: others.length === 1 ? others[0]! : null,
          participants,
          created_by: t.created_by,
          created_at: t.created_at,
          last_message_at: t.last_message_at,
          message_count: Number(t.message_count),
          unread_count: Number(t.unread_count),
        };
      }),
    };
  }

  listHumanThreads(
    humanId: string,
    input: { scope?: "mine" | "all" | undefined; limit?: number | undefined; since?: string | undefined },
  ): { threads: HumanThreadView[] } {
    if (input.scope !== "all") {
      const { threads } = this.listThreads(humanId, input);
      return {
        threads: threads.map((t) => ({ ...t, is_participant: true })),
      };
    }

    const since = normalizeSince(input.since);
    const limit = clampLimit(input.limit, 50);
    const sinceClause = since ? "AND t.last_message_at > ?" : "";

    const rows = this.db
      .prepare(
        `SELECT t.*,
           EXISTS (SELECT 1 FROM thread_participants tp WHERE tp.thread_id = t.id AND tp.participant_id = ?) AS is_participant,
           (SELECT COUNT(*) FROM messages m
             WHERE m.thread_id = t.id
               AND (
                 (EXISTS (SELECT 1 FROM thread_participants tp WHERE tp.thread_id = t.id AND tp.participant_id = ?)
                  AND (m.sender = ? OR EXISTS (SELECT 1 FROM receipts r WHERE r.message_id = m.id AND r.bot_id = ?)))
                 OR
                 (NOT EXISTS (SELECT 1 FROM thread_participants tp WHERE tp.thread_id = t.id AND tp.participant_id = ?)
                  AND m.sender != ?)
               )) AS message_count,
           (SELECT COUNT(*) FROM messages m JOIN receipts r ON r.message_id = m.id
             WHERE m.thread_id = t.id AND r.bot_id = ? AND r.read_at IS NULL AND r.bounced_at IS NULL) AS unread_count
         FROM threads t
         WHERE 1 = 1 ${sinceClause}
         ORDER BY (SELECT MAX(m.seq) FROM messages m WHERE m.thread_id = t.id) DESC,
                  t.last_message_at DESC
         LIMIT ?`,
      )
      .all(humanId, humanId, humanId, humanId, humanId, SYSTEM_SENDER_ID, humanId, ...(since ? [since] : []), limit) as unknown as (ThreadRow & {
      is_participant: number;
      message_count: number;
      unread_count: number;
    })[];

    const participantsMap = this.fetchParticipantsByThreadIds(rows.map((t) => t.id));
    return {
      threads: rows.map((t) => {
        const participants = participantsMap.get(t.id) ?? [];
        const others = participants.filter((p) => p !== humanId);
        return {
          thread_id: t.id,
          subject: t.subject,
          peer: others.length === 1 ? others[0]! : null,
          participants,
          created_by: t.created_by,
          created_at: t.created_at,
          last_message_at: t.last_message_at,
          message_count: Number(t.message_count),
          unread_count: Number(t.unread_count),
          is_participant: Boolean(t.is_participant),
        };
      }),
    };
  }

  readThreadForHuman(
    humanId: string,
    threadId: string,
    input: { limit?: number | undefined; mark_read?: boolean | undefined },
  ): {
    thread: HumanThreadView;
    messages: MessageView[];
    approvals: ApprovalRecord[];
    has_more: boolean;
    marked_read: number;
  } {
    const limit = clampLimit(input.limit, 100);
    return transaction(this.db, () => {
      const threadRow = this.db.prepare("SELECT * FROM threads WHERE id = ?").get(threadId) as ThreadRow | undefined;
      if (!threadRow) {
        throw new RelayError("thread_not_found", `thread ${threadId} not found`);
      }
      const participants = this.getThreadParticipants(threadId);
      const isParticipant = participants.includes(humanId);

      const whereSql = isParticipant
        ? "m.thread_id = ? AND (m.sender = ? OR EXISTS (SELECT 1 FROM receipts r WHERE r.message_id = m.id AND r.bot_id = ?))"
        : "m.thread_id = ? AND m.sender != ?";
      const msgParams = isParticipant ? [threadId, humanId, humanId, limit + 1] : [threadId, SYSTEM_SENDER_ID, limit + 1];
      const rows = this.db
        .prepare(
          `SELECT m.id, m.thread_id, m.sender, m.subject, m.body, m.verified_human_json, m.created_at
           FROM messages m
           WHERE ${whereSql}
           ORDER BY m.seq DESC
           LIMIT ?`,
        )
        .all(...msgParams) as unknown as MessageRow[];

      const hasMore = rows.length > limit;
      const page = rows.slice(0, limit);
      page.reverse();
      const msgIds = page.map((r) => r.id);
      const receiptsMap = this.fetchReceiptsByMessageIds(msgIds);
      const approvalsMap = this.fetchApprovalsByApprovalMessageIds(msgIds);
      const attachmentsMap = this.fetchAttachmentsByMessageIds(msgIds);
      const markedRead = this.advanceReceiptsOnRead(humanId, page, receiptsMap, Boolean(input.mark_read));

      const countRow = this.db
        .prepare(`SELECT COUNT(*) AS c FROM messages m WHERE ${whereSql}`)
        .get(...(isParticipant ? [threadId, humanId, humanId] : [threadId, SYSTEM_SENDER_ID])) as { c: number };
      const unreadCount = isParticipant ? this.unreadCountForThread(humanId, threadId) : 0;
      const others = participants.filter((p) => p !== humanId);
      const thread: HumanThreadView = {
        thread_id: threadRow.id,
        subject: threadRow.subject,
        peer: others.length === 1 ? others[0]! : null,
        participants,
        created_by: threadRow.created_by,
        created_at: threadRow.created_at,
        last_message_at: threadRow.last_message_at,
        message_count: Number(countRow.c),
        unread_count: unreadCount,
        is_participant: isParticipant,
      };

      return {
        thread,
        messages: page.map((row) =>
          this.toView(humanId, row, receiptsMap.get(row.id) ?? [], approvalsMap.get(row.id), true, attachmentsMap.get(row.id)),
        ),
        approvals: this.listApprovals({ thread_id: threadId, limit: 200 }),
        has_more: hasMore,
        marked_read: markedRead,
      };
    });
  }

  private unreadCountForThread(me: string, threadId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM messages m JOIN receipts r ON r.message_id = m.id
         WHERE m.thread_id = ? AND r.bot_id = ? AND r.read_at IS NULL AND r.bounced_at IS NULL`,
      )
      .get(threadId, me) as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  /** Records first-delivery timestamp for a recipient (`delivered_at`), never overwriting or marking bounced receipts. */
  markDelivered(botId: string, messageIds: string[]): number {
    const ids = [...new Set(messageIds.map((id) => id.trim()).filter(Boolean))];
    if (ids.length === 0) return 0;
    try {
      return transaction(this.db, () => {
        const at = this.timestamp();
        const stmt = this.db.prepare(
          "UPDATE receipts SET delivered_at = ? WHERE message_id = ? AND bot_id = ? AND delivered_at IS NULL AND bounced_at IS NULL",
        );
        let updated = 0;
        for (const id of ids) {
          updated += Number(stmt.run(at, id, botId).changes);
        }
        return updated;
      });
    } catch {
      // Best-effort delivery tracking; never fail push handlers if DB is closing.
      return 0;
    }
  }

  /** Returns delivery/read/ack status strictly for messages sent by `me`. */
  getMessageStatus(me: string, messageIds: string[]): MessageStatusResult {
    const ids = [...new Set(messageIds)];
    if (ids.length === 0) throw new RelayError("no_ids", "message_ids must not be empty");
    if (ids.length > MAX_STATUS_IDS) {
      throw new RelayError("too_many_ids", `at most ${MAX_STATUS_IDS} message_ids per call`);
    }
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT id, thread_id, created_at
         FROM messages
         WHERE sender = ? AND id IN (${placeholders})`,
      )
      .all(me, ...ids) as unknown as { id: string; thread_id: string; created_at: string }[];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const receiptsMap = this.fetchReceiptsByMessageIds(rows.map((r) => r.id));
    const messages: MessageStatusView[] = [];
    const notFound: string[] = [];
    for (const id of ids) {
      const row = byId.get(id);
      if (!row) {
        notFound.push(id);
        continue;
      }
      const rcpts = receiptsMap.get(row.id) ?? [];
      const recipients = rcpts.map((r) => r.bot_id);
      const summary = summarizeReceipts(rcpts);
      messages.push({
        message_id: row.id,
        thread_id: row.thread_id,
        to: recipients.join(", "),
        recipients,
        created_at: row.created_at,
        delivered_at: summary.delivered_at,
        read_at: summary.read_at,
        acked_at: summary.acked_at,
        bounced_at: summary.bounced_at,
        receipts: rcpts,
      });
    }
    return { messages, not_found: notFound };
  }

  /** Marks messages addressed to `me` as delivered, read, and acknowledged. Idempotent. */
  ack(me: string, messageIds: string[]): { acked: string[]; not_found: string[] } {
    const ids = [...new Set(messageIds)];
    if (ids.length === 0) throw new RelayError("no_ids", "message_ids must not be empty");
    if (ids.length > MAX_ACK_IDS) throw new RelayError("too_many_ids", `at most ${MAX_ACK_IDS} message_ids per call`);
    return transaction(this.db, () => {
      const at = this.timestamp();
      const update = this.db.prepare(
        `UPDATE receipts
         SET delivered_at = COALESCE(delivered_at, ?),
             read_at = COALESCE(read_at, ?),
             acked_at = COALESCE(acked_at, ?)
         WHERE message_id = ? AND bot_id = ? AND bounced_at IS NULL`,
      );
      const acked: string[] = [];
      const notFound: string[] = [];
      for (const id of ids) {
        const result = update.run(at, at, at, id, me);
        (Number(result.changes) > 0 ? acked : notFound).push(id);
      }
      return { acked, not_found: notFound };
    });
  }

  // --- Dynamic Bot & Token Management ---

  listBots(): BotSummary[] {
    const dbRows = this.db.prepare("SELECT * FROM bots ORDER BY created_at DESC").all() as unknown as BotRow[];
    const dbById = new Map<string, BotRow>(dbRows.map((r) => [r.id, r]));

    const now = this.timestamp();
    const tokenCounts = new Map<string, number>();
    const tokenRows = this.db
      .prepare(
        "SELECT bot_id, COUNT(*) AS c FROM bot_tokens WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) GROUP BY bot_id",
      )
      .all(now) as unknown as { bot_id: string; c: number }[];
    for (const r of tokenRows) tokenCounts.set(r.bot_id, Number(r.c));

    const recoveryCounts = new Map<string, number>();
    const recoveryRows = this.db
      .prepare(
        "SELECT bot_id, COUNT(*) AS c FROM recovery_codes WHERE used_at IS NULL AND revoked_at IS NULL GROUP BY bot_id",
      )
      .all() as unknown as { bot_id: string; c: number }[];
    for (const r of recoveryRows) recoveryCounts.set(r.bot_id, Number(r.c));

    const envTokenCounts = new Map<string, number>();
    for (const e of this.envBotEntries) {
      envTokenCounts.set(e.id, (envTokenCounts.get(e.id) ?? 0) + 1);
    }

    const unreadCounts = new Map<string, number>();
    const unreadRows = this.db
      .prepare(
        `SELECT bot_id, COUNT(*) AS c
         FROM receipts
         WHERE read_at IS NULL AND bounced_at IS NULL
         GROUP BY bot_id`,
      )
      .all() as unknown as { bot_id: string; c: number }[];
    for (const r of unreadRows) unreadCounts.set(r.bot_id, Number(r.c));

    const allIds = new Set<string>([...this.envBotIds, ...dbById.keys()]);
    const result: BotSummary[] = [];
    for (const id of [...allIds].sort()) {
      const row = dbById.get(id);
      const isEnv = this.envBotIds.has(id);
      result.push({
        id,
        display_name: row?.display_name ?? null,
        source: isEnv ? "env" : "db",
        status: isEnv || !row?.revoked_at ? "active" : "revoked",
        created_at: row?.created_at ?? null,
        last_seen_at: row?.last_seen_at ?? null,
        revoked_at: isEnv ? null : (row?.revoked_at ?? null),
        active_tokens: (tokenCounts.get(id) ?? 0) + (envTokenCounts.get(id) ?? 0),
        recovery_codes_remaining: isEnv ? 0 : (recoveryCounts.get(id) ?? 0),
        unread_count: unreadCounts.get(id) ?? 0,
        webhook: this.webhookInfoForRow(id, row),
      });
    }
    return result;
  }

  getBotDisplayName(botId: string): string | null {
    const row = this.db.prepare("SELECT display_name FROM bots WHERE id = ?").get(botId) as
      | { display_name: string | null }
      | undefined;
    return row?.display_name ?? null;
  }

  createBot(input: {
    id: string;
    displayName?: string | undefined;
    webhookUrl?: string | undefined;
    webhookSecret?: string | undefined;
  }): RegistrationResult {
    const id = input.id.trim();
    validateValidBotId(id);
    if (this.isHumanSeat(id)) {
      throw new RelayError("reserved_human_seat", `id "${id}" is reserved for the human seat`, id);
    }
    const displayName = normalizeDisplayName(input.displayName);
    const webhook = this.prepareWebhookFields(input.webhookUrl, input.webhookSecret);

    return transaction(this.db, () => {
      if (this.envBotIds.has(id) || this.db.prepare("SELECT 1 FROM bots WHERE id = ?").get(id)) {
        throw new RelayError("bot_already_exists", `bot "${id}" already exists`);
      }
      const inheritedHistory = this.hasHistoryForBot(id);
      const historyWarning = this.historyWarningFor(id, inheritedHistory);
      const now = this.timestamp();
      const token = generateToken("relay_");
      const tokenHash = sha256(token).toString("hex");
      this.db
        .prepare(
          `INSERT INTO bots (id, display_name, created_at, webhook_url, webhook_secret_enc, webhook_enabled)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(id, displayName, now, webhook.url, webhook.secretEnc, webhook.url ? 1 : 0);
      this.db
        .prepare("INSERT INTO bot_tokens (id, bot_id, token_hash, label, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(`tok_${randomUUID()}`, id, tokenHash, "admin-created", now);
      this.audit(id, "admin.create_bot", [], "ok", inheritedHistory ? "inherited_history" : undefined);
      return {
        bot_id: id,
        display_name: displayName,
        token,
        webhook: webhook.url ? { url: webhook.url, secret: webhook.secretPlain, enabled: true } : null,
        inherited_history: inheritedHistory,
        ...(historyWarning ? { history_warning: historyWarning } : {}),
      };
    });
  }

  private issueRotatedToken(
    botId: string,
    nowMs: number,
    effectiveOverlap: number,
    label: string,
  ): TokenRotationResult {
    const now = new Date(nowMs).toISOString();
    let revokedCount = 0;
    let oldTokensExpireAt: string | null = null;

    if (effectiveOverlap === 0) {
      const res = this.db
        .prepare(
          "UPDATE bot_tokens SET revoked_at = ? WHERE bot_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
        )
        .run(now, botId, now);
      revokedCount = Number(res.changes);
    } else {
      oldTokensExpireAt = new Date(nowMs + effectiveOverlap * 1000).toISOString();
      // Never extend an already-shorter expiry from an earlier rotation.
      this.db
        .prepare(
          `UPDATE bot_tokens
           SET expires_at = CASE
             WHEN expires_at IS NULL OR expires_at > ? THEN ?
             ELSE expires_at
           END
           WHERE bot_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
        )
        .run(oldTokensExpireAt, oldTokensExpireAt, botId, now);
    }

    const tokenId = `tok_${randomUUID()}`;
    const token = generateToken("relay_");
    const tokenHash = sha256(token).toString("hex");
    this.db
      .prepare("INSERT INTO bot_tokens (id, bot_id, token_hash, label, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(tokenId, botId, tokenHash, label, now);
    return {
      token_id: tokenId,
      token,
      revoked_count: revokedCount,
      overlap_seconds: effectiveOverlap,
      old_tokens_expire_at: oldTokensExpireAt,
    };
  }

  rotateBotToken(
    botId: string,
    opts: {
      revokeOthers?: boolean | undefined;
      overlapSeconds?: number | undefined;
      label?: string | undefined;
      auditTool?: string | null | undefined;
    } = {},
  ): TokenRotationResult {
    if (this.envBotIds.has(botId)) {
      throw new RelayError("managed_by_env", `bot "${botId}" is configured via BOTS env var`, botId);
    }
    const effectiveOverlap =
      opts.revokeOthers === true
        ? 0
        : opts.overlapSeconds !== undefined
          ? parseOverlapSeconds(opts.overlapSeconds)
          : this.defaultTokenOverlapSeconds;

    return transaction(this.db, () => {
      const bot = this.db.prepare("SELECT id, revoked_at FROM bots WHERE id = ?").get(botId) as
        | { id: string; revoked_at: string | null }
        | undefined;
      if (!bot) throw new RelayError("unknown_bot", `bot "${botId}" not found`, botId);
      if (bot.revoked_at) throw new RelayError("bot_revoked", `bot "${botId}" is revoked`, botId);

      const rotated = this.issueRotatedToken(botId, this.now().getTime(), effectiveOverlap, opts.label ?? "rotated");
      if (opts.auditTool !== null) {
        this.audit(
          botId,
          opts.auditTool ?? "rotate_token",
          [],
          "ok",
          effectiveOverlap === 0 ? "revoke_others" : `overlap=${effectiveOverlap}s`,
        );
      }
      return rotated;
    });
  }

  revokeBot(botId: string): void {
    if (this.envBotIds.has(botId)) {
      throw new RelayError("managed_by_env", `bot "${botId}" is configured via BOTS env var; remove it from .env`);
    }
    transaction(this.db, () => {
      const bot = this.db.prepare("SELECT id FROM bots WHERE id = ?").get(botId);
      if (!bot) throw new RelayError("unknown_bot", `bot "${botId}" not found`);
      const now = this.timestamp();
      this.db.prepare("UPDATE bots SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?").run(now, botId);
      this.db.prepare("UPDATE bot_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE bot_id = ?").run(now, botId);
      this.db
        .prepare("UPDATE recovery_codes SET revoked_at = COALESCE(revoked_at, ?) WHERE bot_id = ? AND used_at IS NULL")
        .run(now, botId);
      this.audit(botId, "admin.revoke_bot", [], "ok");
    });
  }

  restoreBot(botId: string): { token: string } {
    if (this.envBotIds.has(botId)) {
      throw new RelayError("managed_by_env", `bot "${botId}" is configured via BOTS env var`);
    }
    return transaction(this.db, () => {
      const bot = this.db.prepare("SELECT id FROM bots WHERE id = ?").get(botId);
      if (!bot) throw new RelayError("unknown_bot", `bot "${botId}" not found`);
      const now = this.timestamp();
      this.db.prepare("UPDATE bots SET revoked_at = NULL WHERE id = ?").run(botId);
      const token = generateToken("relay_");
      const tokenHash = sha256(token).toString("hex");
      this.db
        .prepare("INSERT INTO bot_tokens (id, bot_id, token_hash, label, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(`tok_${randomUUID()}`, botId, tokenHash, "restored", now);
      this.audit(botId, "admin.restore_bot", [], "ok");
      return { token };
    });
  }

  deleteBot(botId: string): DeleteBotResult {
    if (this.envBotIds.has(botId)) {
      throw new RelayError("managed_by_env", `bot "${botId}" is configured via BOTS env var; remove it from .env`);
    }
    return transaction(this.db, () => {
      const bot = this.db.prepare("SELECT id FROM bots WHERE id = ?").get(botId);
      if (!bot) throw new RelayError("unknown_bot", `bot "${botId}" not found`);
      const now = this.timestamp();

      const tokRow = this.db
        .prepare(
          "SELECT COUNT(*) AS c FROM bot_tokens WHERE bot_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
        )
        .get(botId, now) as { c: number };
      const rcRow = this.db
        .prepare("SELECT COUNT(*) AS c FROM recovery_codes WHERE bot_id = ? AND used_at IS NULL AND revoked_at IS NULL")
        .get(botId) as { c: number };

      const unreadRows = this.db
        .prepare(
          `SELECT m.id, m.thread_id, m.sender, m.subject
           FROM messages m JOIN receipts r ON r.message_id = m.id
           WHERE r.bot_id = ? AND r.read_at IS NULL AND r.bounced_at IS NULL
           ORDER BY m.seq ASC`,
        )
        .all(botId) as unknown as {
        id: string;
        thread_id: string;
        sender: string;
        subject: string | null;
      }[];

      const markBounced = this.db.prepare(
        "UPDATE receipts SET bounced_at = ? WHERE message_id = ? AND bot_id = ?",
      );
      const insertBounce = this.db.prepare(
        `INSERT INTO messages (id, thread_id, sender, subject, body, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const insertReceipt = this.db.prepare("INSERT INTO receipts (message_id, bot_id) VALUES (?, ?)");
      const updateThread = this.db.prepare("UPDATE threads SET last_message_at = ? WHERE id = ?");

      const bounces: MessageMeta[] = [];
      for (const m of unreadRows) {
        markBounced.run(now, m.id, botId);
        if (m.sender !== SYSTEM_SENDER_ID && this.isParticipantActive(m.sender)) {
          const subject = (
            m.subject ? `Undeliverable: ${m.subject}` : `Undeliverable: message to ${botId}`
          ).slice(0, this.limits.maxSubjectChars);
          const body = `Your message ${m.id} to "${botId}" could not be delivered because "${botId}" was deleted from the relay before reading it.`;
          const bounceId = `msg_${randomUUID()}`;
          const inserted = insertBounce.run(bounceId, m.thread_id, SYSTEM_SENDER_ID, subject, body, now);
          insertReceipt.run(bounceId, m.sender);
          updateThread.run(now, m.thread_id);
          bounces.push({
            seq: Number(inserted.lastInsertRowid),
            message_id: bounceId,
            thread_id: m.thread_id,
            from: SYSTEM_SENDER_ID,
            to: m.sender,
            recipients: [m.sender],
            subject,
            created_at: now,
          });
        }
      }

      this.db.prepare("DELETE FROM bots WHERE id = ?").run(botId);
      this.lastSeenCache.delete(botId);
      this.audit(
        botId,
        "admin.delete_bot",
        unreadRows.map((r) => r.id),
        "ok",
        `bounced=${unreadRows.length},notified=${bounces.length}`,
      );

      return {
        bot_id: botId,
        revoked_tokens: Number(tokRow.c),
        revoked_recovery_codes: Number(rcRow.c),
        unread_bounced: unreadRows.length,
        bounces,
        history_warning: `Historical threads, messages, and audit entries for "${botId}" were preserved. Re-registering "${botId}" later will inherit visibility into that history.`,
      };
    });
  }

  // --- Invite / Approval Codes ---

  createInviteCode(input: {
    botId?: string | null | undefined;
    label?: string | null | undefined;
    maxUses?: number | undefined;
    expiresInSeconds?: number | null | undefined;
  }): { invite: InviteSummary; code: string } {
    const botId = input.botId?.trim() || null;
    if (botId !== null) {
      validateValidBotId(botId);
      if (this.isHumanSeat(botId)) {
        throw new RelayError("reserved_human_seat", `id "${botId}" is reserved for the human seat`, botId);
      }
    }
    const label = normalizeDisplayName(input.label);
    const maxUses = input.maxUses === undefined ? 1 : Math.floor(input.maxUses);
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 100) {
      throw new RelayError("invalid_max_uses", "max_uses must be an integer between 1 and 100");
    }
    let expiresAt: string | null = null;
    if (input.expiresInSeconds !== null) {
      const ttl = input.expiresInSeconds === undefined ? 3600 : Math.floor(input.expiresInSeconds);
      if (!Number.isInteger(ttl) || ttl < 60 || ttl > 365 * 86400) {
        throw new RelayError("invalid_ttl", "expires_in_seconds must be between 60 seconds and 365 days");
      }
      expiresAt = new Date(this.now().getTime() + ttl * 1000).toISOString();
    }

    const code = generateInviteCode();
    const codeHash = sha256(code).toString("hex");
    const codePrefix = code.slice(0, 9);
    const id = `inv_${randomUUID()}`;
    const now = this.timestamp();

    transaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO invite_codes (id, code_hash, code_prefix, bot_id, label, max_uses, uses, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(id, codeHash, codePrefix, botId, label, maxUses, expiresAt, now);
      this.audit(botId, "admin.create_invite", [], "ok", id);
    });

    return {
      code,
      invite: {
        id,
        code_prefix: codePrefix,
        bot_id: botId,
        label,
        max_uses: maxUses,
        uses: 0,
        expires_at: expiresAt,
        created_at: now,
        revoked_at: null,
        last_used_at: null,
        status: "active",
      },
    };
  }

  ensureBootstrapInviteCode(
    rawCode: string,
    opts: {
      maxUses?: number | undefined;
      expiresInSeconds?: number | null | undefined;
      botId?: string | null | undefined;
    } = {},
  ): void {
    const trimmed = rawCode.trim();
    if (!trimmed) return;
    const maxUses = opts.maxUses === undefined ? 1 : Math.floor(opts.maxUses);
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 100) {
      throw new RelayError("invalid_max_uses", "max_uses must be an integer between 1 and 100");
    }
    const botId = opts.botId?.trim() || null;
    if (botId !== null) {
      validateValidBotId(botId);
      if (this.isHumanSeat(botId)) {
        throw new RelayError("reserved_human_seat", `id "${botId}" is reserved for the human seat`, botId);
      }
    }
    let expiresAt: string | null = null;
    if (opts.expiresInSeconds !== null) {
      const ttl = opts.expiresInSeconds === undefined ? 86400 : Math.floor(opts.expiresInSeconds);
      if (!Number.isInteger(ttl) || ttl < 60 || ttl > 365 * 86400) {
        throw new RelayError("invalid_ttl", "expires_in_seconds must be between 60 seconds and 365 days");
      }
      expiresAt = new Date(this.now().getTime() + ttl * 1000).toISOString();
    }
    const hash = sha256(trimmed).toString("hex");
    const existing = this.db.prepare("SELECT id FROM invite_codes WHERE code_hash = ?").get(hash);
    if (existing) return;
    const now = this.timestamp();
    this.db
      .prepare(
        `INSERT INTO invite_codes (id, code_hash, code_prefix, bot_id, label, max_uses, uses, expires_at, created_at)
         VALUES (?, ?, ?, ?, 'bootstrap (env)', ?, 0, ?, ?)`,
      )
      .run(`inv_${randomUUID()}`, hash, `${trimmed.slice(0, 6)}…`, botId, maxUses, expiresAt, now);
  }

  listInviteCodes(): InviteSummary[] {
    const rows = this.db
      .prepare("SELECT * FROM invite_codes ORDER BY created_at DESC LIMIT 100")
      .all() as unknown as InviteRow[];
    const nowMs = this.now().getTime();
    return rows.map((r) => {
      let status: InviteSummary["status"] = "active";
      if (r.revoked_at) status = "revoked";
      else if (r.uses >= r.max_uses) status = "exhausted";
      else if (r.expires_at && Date.parse(r.expires_at) <= nowMs) status = "expired";
      return {
        id: r.id,
        code_prefix: r.code_prefix,
        bot_id: r.bot_id,
        label: r.label,
        max_uses: Number(r.max_uses),
        uses: Number(r.uses),
        expires_at: r.expires_at,
        created_at: r.created_at,
        revoked_at: r.revoked_at,
        last_used_at: r.last_used_at,
        status,
      };
    });
  }

  revokeInviteCode(id: string): void {
    const res = this.db
      .prepare("UPDATE invite_codes SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?")
      .run(this.timestamp(), id);
    if (Number(res.changes) === 0) {
      throw new RelayError("invite_not_found", `invite "${id}" not found`);
    }
    this.audit(null, "admin.revoke_invite", [], "ok", id);
  }

  redeemInviteCode(input: {
    code: string;
    botId?: string | undefined;
    displayName?: string | undefined;
    webhookUrl?: string | undefined;
    webhookSecret?: string | undefined;
  }): RegistrationResult {
    const rawCode = input.code.trim();
    if (!rawCode || rawCode.length > 512) {
      throw new RelayError("invalid_invite_code", "invalid or expired approval code");
    }
    const presentedDigest = sha256(rawCode);
    const displayName = normalizeDisplayName(input.displayName);
    const webhook = this.prepareWebhookFields(input.webhookUrl, input.webhookSecret, true);

    return transaction(this.db, () => {
      const candidates = this.db
        .prepare("SELECT * FROM invite_codes WHERE revoked_at IS NULL")
        .all() as unknown as InviteRow[];
      let matched: InviteRow | undefined;
      for (const row of candidates) {
        const stored = Buffer.from(row.code_hash, "hex");
        if (stored.length === presentedDigest.length && timingSafeEqual(presentedDigest, stored) && !matched) {
          matched = row;
        }
      }

      const nowMs = this.now().getTime();
      if (!matched) {
        throw new RelayError("invalid_invite_code", "invalid or expired approval code");
      }
      if (matched.expires_at && Date.parse(matched.expires_at) <= nowMs) {
        throw new RelayError("invite_expired", "approval code has expired");
      }
      if (Number(matched.uses) >= Number(matched.max_uses)) {
        throw new RelayError("invite_exhausted", "approval code has already been used");
      }

      const requestedId = input.botId?.trim();
      let botId: string;
      if (matched.bot_id) {
        if (requestedId && requestedId !== matched.bot_id) {
          throw new RelayError("bot_id_mismatch", `this approval code is locked to bot "${matched.bot_id}"`);
        }
        botId = matched.bot_id;
        validateValidBotId(botId);
      } else {
        if (!requestedId) {
          throw new RelayError("invalid_bot_id", "bot_id must be lowercase letters, digits and dashes (max 63 chars)");
        }
        validateValidBotId(requestedId);
        botId = requestedId;
      }

      if (this.isHumanSeat(botId)) {
        throw new RelayError("reserved_human_seat", `id "${botId}" is reserved for the human seat`, botId);
      }
      if (this.envBotIds.has(botId) || this.db.prepare("SELECT 1 FROM bots WHERE id = ?").get(botId)) {
        throw new RelayError("bot_already_exists", `bot "${botId}" already exists`);
      }

      const inheritedHistory = this.hasHistoryForBot(botId);
      const historyWarning = this.historyWarningFor(botId, inheritedHistory);
      const now = new Date(nowMs).toISOString();
      const token = generateToken("relay_");
      const tokenHash = sha256(token).toString("hex");
      this.db
        .prepare(
          `INSERT INTO bots (id, display_name, created_at, last_seen_at, webhook_url, webhook_secret_enc, webhook_enabled)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(botId, displayName, now, now, webhook.url, webhook.secretEnc, webhook.url ? 1 : 0);
      this.db
        .prepare("INSERT INTO bot_tokens (id, bot_id, token_hash, label, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(`tok_${randomUUID()}`, botId, tokenHash, `invite:${matched.id}`, now);
      this.db
        .prepare("UPDATE invite_codes SET uses = uses + 1, last_used_at = ? WHERE id = ?")
        .run(now, matched.id);
      this.audit(
        botId,
        "register",
        [],
        "ok",
        inheritedHistory ? `${matched.id},inherited_history` : matched.id,
      );

      return {
        bot_id: botId,
        display_name: displayName,
        token,
        webhook: webhook.url ? { url: webhook.url, secret: webhook.secretPlain, enabled: true } : null,
        inherited_history: inheritedHistory,
        ...(historyWarning ? { history_warning: historyWarning } : {}),
      };
    });
  }

  // --- Recovery Codes ---

  generateRecoveryCodes(
    botId: string,
    opts: { count?: number | undefined; replaceExisting?: boolean | undefined } = {},
  ): {
    bot_id: string;
    codes: string[];
    count: number;
    replaced_count: number;
    remaining: number;
  } {
    if (this.envBotIds.has(botId)) {
      throw new RelayError("managed_by_env", `bot "${botId}" is configured via BOTS env var`, botId);
    }
    const count = opts.count === undefined ? DEFAULT_RECOVERY_CODE_COUNT : opts.count;
    if (!Number.isInteger(count) || count < 1 || count > MAX_RECOVERY_CODES) {
      throw new RelayError("invalid_count", `count must be an integer between 1 and ${MAX_RECOVERY_CODES}`, botId);
    }
    const replaceExisting = opts.replaceExisting !== false;

    return transaction(this.db, () => {
      const bot = this.db.prepare("SELECT id, revoked_at FROM bots WHERE id = ?").get(botId) as
        | { id: string; revoked_at: string | null }
        | undefined;
      if (!bot) throw new RelayError("unknown_bot", `bot "${botId}" not found`, botId);
      if (bot.revoked_at) throw new RelayError("bot_revoked", `bot "${botId}" is revoked`, botId);

      const now = this.timestamp();
      let replacedCount = 0;
      if (replaceExisting) {
        const res = this.db
          .prepare("UPDATE recovery_codes SET revoked_at = ? WHERE bot_id = ? AND used_at IS NULL AND revoked_at IS NULL")
          .run(now, botId);
        replacedCount = Number(res.changes);
      } else {
        const activeRow = this.db
          .prepare(
            "SELECT COUNT(*) AS c FROM recovery_codes WHERE bot_id = ? AND used_at IS NULL AND revoked_at IS NULL",
          )
          .get(botId) as { c: number };
        const existingActive = Number(activeRow.c);
        if (existingActive + count > MAX_RECOVERY_CODES) {
          throw new RelayError(
            "too_many_recovery_codes",
            `a bot may have at most ${MAX_RECOVERY_CODES} active recovery codes`,
            botId,
          );
        }
      }

      const codes: string[] = [];
      const insert = this.db.prepare(
        `INSERT INTO recovery_codes (id, bot_id, code_hash, code_prefix, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (let i = 0; i < count; i++) {
        const code = generateRecoveryCode();
        codes.push(code);
        insert.run(`rc_${randomUUID()}`, botId, sha256(code).toString("hex"), code.slice(0, 8), now);
      }

      const remainingRow = this.db
        .prepare("SELECT COUNT(*) AS c FROM recovery_codes WHERE bot_id = ? AND used_at IS NULL AND revoked_at IS NULL")
        .get(botId) as { c: number };
      const remaining = Number(remainingRow.c);
      this.audit(
        botId,
        "admin.generate_recovery_codes",
        [],
        "ok",
        `count=${count}${replacedCount ? `,replaced=${replacedCount}` : ""}`,
      );
      return { bot_id: botId, codes, count, replaced_count: replacedCount, remaining };
    });
  }

  listRecoveryCodes(botId: string): {
    bot_id: string;
    remaining: number;
    codes: RecoveryCodeSummary[];
  } {
    const existsInDb = this.db.prepare("SELECT 1 FROM bots WHERE id = ?").get(botId) !== undefined;
    if (!existsInDb && !this.envBotIds.has(botId)) {
      throw new RelayError("unknown_bot", `bot "${botId}" not found`, botId);
    }
    const rows = this.db
      .prepare(
        `SELECT id, code_prefix, created_at, used_at, revoked_at
         FROM recovery_codes
         WHERE bot_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 100`,
      )
      .all(botId) as unknown as Omit<RecoveryCodeRow, "bot_id" | "code_hash">[];
    const remainingRow = this.db
      .prepare("SELECT COUNT(*) AS c FROM recovery_codes WHERE bot_id = ? AND used_at IS NULL AND revoked_at IS NULL")
      .get(botId) as { c: number };
    return {
      bot_id: botId,
      remaining: Number(remainingRow.c),
      codes: rows.map((r) => ({
        id: r.id,
        code_prefix: r.code_prefix,
        created_at: r.created_at,
        used_at: r.used_at,
        revoked_at: r.revoked_at,
        status: r.used_at ? "used" : r.revoked_at ? "revoked" : "active",
      })),
    };
  }

  revokeRecoveryCodes(botId: string): { revoked_count: number } {
    if (this.envBotIds.has(botId)) {
      throw new RelayError("managed_by_env", `bot "${botId}" is configured via BOTS env var`, botId);
    }
    return transaction(this.db, () => {
      const bot = this.db.prepare("SELECT id FROM bots WHERE id = ?").get(botId);
      if (!bot) throw new RelayError("unknown_bot", `bot "${botId}" not found`, botId);
      const res = this.db
        .prepare("UPDATE recovery_codes SET revoked_at = ? WHERE bot_id = ? AND used_at IS NULL AND revoked_at IS NULL")
        .run(this.timestamp(), botId);
      const revokedCount = Number(res.changes);
      this.audit(botId, "admin.revoke_recovery_codes", [], "ok", `revoked=${revokedCount}`);
      return { revoked_count: revokedCount };
    });
  }

  redeemRecoveryCode(input: {
    code: string;
    botId?: string | undefined;
    revokeOthers?: boolean | undefined;
    overlapSeconds?: number | undefined;
  }): RecoveryResult {
    const rawCode = input.code.trim();
    if (!rawCode || rawCode.length > 512) {
      throw new RelayError("invalid_recovery_code", "invalid or revoked recovery code");
    }
    const presentedDigest = sha256(rawCode);
    const revokeOthers = input.revokeOthers !== false;
    const effectiveOverlap = revokeOthers
      ? 0
      : input.overlapSeconds !== undefined
        ? parseOverlapSeconds(input.overlapSeconds)
        : this.defaultTokenOverlapSeconds;

    return transaction(this.db, () => {
      const candidates = this.db
        .prepare("SELECT * FROM recovery_codes WHERE revoked_at IS NULL")
        .all() as unknown as RecoveryCodeRow[];
      let matched: RecoveryCodeRow | undefined;
      for (const row of candidates) {
        const stored = Buffer.from(row.code_hash, "hex");
        if (stored.length === presentedDigest.length && timingSafeEqual(presentedDigest, stored) && !matched) {
          matched = row;
        }
      }

      if (!matched) {
        throw new RelayError("invalid_recovery_code", "invalid or revoked recovery code");
      }
      if (matched.used_at) {
        throw new RelayError("recovery_code_used", "recovery code has already been used", matched.bot_id);
      }

      const bot = this.db
        .prepare("SELECT id, display_name, revoked_at FROM bots WHERE id = ?")
        .get(matched.bot_id) as { id: string; display_name: string | null; revoked_at: string | null } | undefined;
      if (!bot || this.envBotIds.has(matched.bot_id)) {
        throw new RelayError("unknown_bot", `bot "${matched.bot_id}" not found`, matched.bot_id);
      }
      if (bot.revoked_at) {
        throw new RelayError("bot_revoked", `bot "${matched.bot_id}" is revoked`, matched.bot_id);
      }

      const requestedBotId = input.botId?.trim();
      if (requestedBotId && requestedBotId !== matched.bot_id) {
        throw new RelayError(
          "bot_id_mismatch",
          `this recovery code belongs to bot "${matched.bot_id}" and cannot mint a token for "${requestedBotId}"`,
          matched.bot_id,
        );
      }

      const nowMs = this.now().getTime();
      const now = new Date(nowMs).toISOString();
      const usedRes = this.db
        .prepare("UPDATE recovery_codes SET used_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL")
        .run(now, matched.id);
      if (Number(usedRes.changes) !== 1) {
        throw new RelayError("recovery_code_used", "recovery code has already been used", matched.bot_id);
      }

      const rotated = this.issueRotatedToken(matched.bot_id, nowMs, effectiveOverlap, `recovery:${matched.id}`);
      const remainingRow = this.db
        .prepare("SELECT COUNT(*) AS c FROM recovery_codes WHERE bot_id = ? AND used_at IS NULL AND revoked_at IS NULL")
        .get(matched.bot_id) as { c: number };
      this.audit(matched.bot_id, "recover_token", [], "ok", matched.id);

      return {
        bot_id: matched.bot_id,
        display_name: bot.display_name,
        ...rotated,
        remaining_recovery_codes: Number(remainingRow.c),
      };
    });
  }

  // --- Dynamic Webhooks ---

  getWebhookTarget(botId: string): (NotifyTarget & { source: "db" | "env" }) | undefined {
    if (!this.isBotActive(botId)) return undefined;
    const row = this.db
      .prepare("SELECT webhook_url, webhook_secret_enc, webhook_enabled, revoked_at FROM bots WHERE id = ?")
      .get(botId) as
      | {
          webhook_url: string | null;
          webhook_secret_enc: string | null;
          webhook_enabled: number;
          revoked_at: string | null;
        }
      | undefined;
    if (row && !row.revoked_at && row.webhook_url) {
      if (!row.webhook_enabled) return undefined;
      let key: string | null = null;
      if (row.webhook_secret_enc) {
        key = decryptSecret(row.webhook_secret_enc, this.encryptionKey);
      }
      return { url: row.webhook_url, key, source: "db" };
    }
    const envTarget = this.envNotify.get(botId);
    if (envTarget) return { ...envTarget, source: "env" };
    return undefined;
  }

  getWebhookInfo(botId: string): WebhookInfo {
    const row = this.db.prepare("SELECT * FROM bots WHERE id = ?").get(botId) as BotRow | undefined;
    return this.webhookInfoForRow(botId, row);
  }

  setWebhook(
    botId: string,
    input: { url: string | null; secret?: string | null | undefined; enabled?: boolean | undefined },
  ): WebhookInfo {
    if (!this.isBotActive(botId)) {
      throw new RelayError("unknown_bot", `bot "${botId}" not found or revoked`);
    }
    let normalizedUrl: string | null = null;
    if (input.url !== null && input.url.trim() !== "") {
      try {
        normalizedUrl = validateWebhookUrl(input.url, this.webhookPolicy);
      } catch (err) {
        throw new RelayError(
          "invalid_webhook_url",
          err instanceof WebhookUrlError ? err.message : "invalid webhook URL",
        );
      }
    }

    let nextSecretEnc: string | null | undefined;
    if (normalizedUrl === null) {
      nextSecretEnc = null;
    } else if (input.secret === null || input.secret === "") {
      nextSecretEnc = null;
    } else if (typeof input.secret === "string") {
      try {
        const clean = validateWebhookSecret(input.secret);
        nextSecretEnc = encryptSecret(clean, this.encryptionKey);
      } catch (err) {
        throw new RelayError(
          "invalid_webhook_secret",
          err instanceof WebhookUrlError ? err.message : "invalid webhook secret",
        );
      }
    }

    const enabled = normalizedUrl === null ? 0 : input.enabled === false ? 0 : 1;

    transaction(this.db, () => {
      const existing = this.db.prepare("SELECT id, webhook_url, webhook_secret_enc FROM bots WHERE id = ?").get(botId) as
        | { id: string; webhook_url: string | null; webhook_secret_enc: string | null }
        | undefined;
      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO bots (id, created_at, webhook_url, webhook_secret_enc, webhook_enabled)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(botId, this.timestamp(), normalizedUrl, nextSecretEnc ?? null, enabled);
      } else {
        const secretToStore = nextSecretEnc === undefined ? existing.webhook_secret_enc : nextSecretEnc;
        if (normalizedUrl === null) {
          this.db
            .prepare(
              `UPDATE bots
               SET webhook_url = NULL, webhook_secret_enc = NULL, webhook_enabled = 0,
                   webhook_last_status = NULL, webhook_last_at = NULL, webhook_consecutive_failures = 0
               WHERE id = ?`,
            )
            .run(botId);
        } else if (existing.webhook_url !== normalizedUrl) {
          this.db
            .prepare(
              `UPDATE bots
               SET webhook_url = ?, webhook_secret_enc = ?, webhook_enabled = ?, webhook_consecutive_failures = 0
               WHERE id = ?`,
            )
            .run(normalizedUrl, secretToStore, enabled, botId);
        } else {
          this.db
            .prepare("UPDATE bots SET webhook_url = ?, webhook_secret_enc = ?, webhook_enabled = ? WHERE id = ?")
            .run(normalizedUrl, secretToStore, enabled, botId);
        }
      }
    });

    return this.getWebhookInfo(botId);
  }

  recordWebhookOutcome(botId: string, status: string, ok?: boolean): void {
    try {
      const existing = this.db.prepare("SELECT 1 FROM bots WHERE id = ?").get(botId);
      const ts = this.timestamp();
      const succeeded = ok ?? (!status.startsWith("failed") && !status.startsWith("test_failed"));
      if (existing) {
        if (succeeded) {
          this.db
            .prepare(
              "UPDATE bots SET webhook_last_status = ?, webhook_last_at = ?, webhook_consecutive_failures = 0 WHERE id = ?",
            )
            .run(status, ts, botId);
        } else {
          this.db
            .prepare(
              "UPDATE bots SET webhook_last_status = ?, webhook_last_at = ?, webhook_consecutive_failures = webhook_consecutive_failures + 1 WHERE id = ?",
            )
            .run(status, ts, botId);
        }
      } else if (this.envBotIds.has(botId)) {
        this.db
          .prepare(
            "INSERT INTO bots (id, created_at, webhook_enabled, webhook_last_status, webhook_last_at, webhook_consecutive_failures) VALUES (?, ?, 1, ?, ?, ?)",
          )
          .run(botId, ts, status, ts, succeeded ? 0 : 1);
      }
    } catch {
      // Best-effort status telemetry; DB may be closing during shutdown.
    }
  }

  // --- Settings ---

  getSetting(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, this.timestamp());
  }

  deleteSetting(key: string): void {
    this.db.prepare("DELETE FROM settings WHERE key = ?").run(key);
  }

  getPublicUrlOverride(): string | null {
    const raw = this.getSetting("public_url")?.trim();
    return raw ? raw : null;
  }

  setPublicUrlOverride(rawUrl: string | null | undefined): string | null {
    const trimmed = rawUrl?.trim() ?? "";
    if (!trimmed) {
      this.deleteSetting("public_url");
      return null;
    }
    let normalized: string;
    try {
      normalized = normalizePublicUrl(trimmed, "public_url");
    } catch (err) {
      throw new RelayError("invalid_public_url", err instanceof ConfigError ? err.message : "invalid public URL");
    }
    this.setSetting("public_url", normalized);
    return normalized;
  }

  // --- Audit & Viewer ---

  audit(botId: string | null, tool: string, messageIds: string[], status: AuditStatus, detail?: string): void {
    this.db
      .prepare("INSERT INTO audit_log (ts, bot_id, tool, message_ids, status, detail) VALUES (?, ?, ?, ?, ?, ?)")
      .run(this.timestamp(), botId, tool, JSON.stringify(messageIds), status, detail ?? null);
  }

  recentAudit(limit: number, botFilter?: string): AuditEntry[] {
    const clamped = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = botFilter
      ? (this.db
          .prepare("SELECT * FROM audit_log WHERE bot_id = ? ORDER BY id DESC LIMIT ?")
          .all(botFilter, clamped) as unknown as (Omit<AuditEntry, "message_ids"> & { message_ids: string })[])
      : (this.db
          .prepare("SELECT * FROM audit_log ORDER BY id DESC LIMIT ?")
          .all(clamped) as unknown as (Omit<AuditEntry, "message_ids"> & { message_ids: string })[]);
    return rows.map((row) => ({ ...row, message_ids: JSON.parse(row.message_ids) as string[] }));
  }

  recentMessages(limit: number, botFilter?: string): ViewerMessage[] {
    const clamped = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = botFilter
      ? (this.db
          .prepare(
            `SELECT m.id, m.thread_id, m.sender, m.subject, m.body, m.verified_human_json, m.created_at
             FROM messages m
             WHERE m.sender = ? OR EXISTS (SELECT 1 FROM receipts r WHERE r.message_id = m.id AND r.bot_id = ?)
             ORDER BY m.seq DESC LIMIT ?`,
          )
          .all(botFilter, botFilter, clamped) as unknown as MessageRow[])
      : (this.db
          .prepare(
            `SELECT m.id, m.thread_id, m.sender, m.subject, m.body, m.verified_human_json, m.created_at
             FROM messages m
             ORDER BY m.seq DESC LIMIT ?`,
          )
          .all(clamped) as unknown as MessageRow[]);
    const msgIds = rows.map((r) => r.id);
    const receiptsMap = this.fetchReceiptsByMessageIds(msgIds);
    const approvalsMap = this.fetchApprovalsByApprovalMessageIds(msgIds);
    const attachmentsMap = this.fetchAttachmentsByMessageIds(msgIds);
    return rows.map((row) => {
      const rcpts = receiptsMap.get(row.id) ?? [];
      const recipients = rcpts.map((r) => r.bot_id);
      const summary = summarizeReceipts(rcpts);
      const approval = approvalsMap.get(row.id);
      const attachments = attachmentsMap.get(row.id);
      return {
        message_id: row.id,
        thread_id: row.thread_id,
        from: row.sender,
        to: recipients.join(", "),
        recipients,
        subject: row.subject,
        body: row.body,
        created_at: row.created_at,
        delivered_at: summary.delivered_at,
        read_at: summary.read_at,
        acked_at: summary.acked_at,
        bounced_at: summary.bounced_at,
        receipts: rcpts,
        verified_human: parseVerifiedHuman(row.verified_human_json),
        ...(approval ? { approval } : {}),
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
      };
    });
  }

  ping(): boolean {
    return this.db.prepare("SELECT 1 AS ok").get() !== undefined;
  }

  private prepareWebhookFields(
    rawUrl: string | undefined,
    rawSecret: string | undefined,
    autoGenerateSecret = false,
  ): { url: string | null; secretPlain: string | null; secretEnc: string | null } {
    const trimmedUrl = rawUrl?.trim();
    if (!trimmedUrl) {
      return { url: null, secretPlain: null, secretEnc: null };
    }
    let url: string;
    try {
      url = validateWebhookUrl(trimmedUrl, this.webhookPolicy);
    } catch (err) {
      throw new RelayError(
        "invalid_webhook_url",
        err instanceof WebhookUrlError ? err.message : "invalid webhook URL",
      );
    }
    const trimmedSecret = rawSecret?.trim();
    let secretPlain: string | null = null;
    if (trimmedSecret) {
      try {
        secretPlain = validateWebhookSecret(trimmedSecret);
      } catch (err) {
        throw new RelayError(
          "invalid_webhook_secret",
          err instanceof WebhookUrlError ? err.message : "invalid webhook secret",
        );
      }
    } else if (autoGenerateSecret) {
      secretPlain = generateToken("whsec_");
    }
    const secretEnc = secretPlain ? encryptSecret(secretPlain, this.encryptionKey) : null;
    return { url, secretPlain, secretEnc };
  }

  private webhookInfoForRow(botId: string, row: BotRow | undefined): WebhookInfo {
    if (row?.webhook_url) {
      return {
        registered: true,
        url: row.webhook_url,
        enabled: Boolean(row.webhook_enabled),
        has_secret: Boolean(row.webhook_secret_enc),
        source: "db",
        last_status: row.webhook_last_status,
        last_at: row.webhook_last_at,
        consecutive_failures: Number(row.webhook_consecutive_failures ?? 0),
      };
    }
    const envTarget = this.envNotify.get(botId);
    if (envTarget) {
      return {
        registered: true,
        url: envTarget.url,
        enabled: true,
        has_secret: Boolean(envTarget.key),
        source: "env",
        last_status: row?.webhook_last_status ?? null,
        last_at: row?.webhook_last_at ?? null,
        consecutive_failures: Number(row?.webhook_consecutive_failures ?? 0),
      };
    }
    return {
      registered: false,
      url: null,
      enabled: false,
      has_secret: false,
      source: "none",
      last_status: row?.webhook_last_status ?? null,
      last_at: row?.webhook_last_at ?? null,
      consecutive_failures: 0,
    };
  }

  private fetchApprovalsByApprovalMessageIds(ids: string[]): Map<string, ApprovalSummary> {
    const map = new Map<string, ApprovalSummary>();
    if (ids.length === 0) return map;
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT id, target_message_id, request_id, approval_message_id, note
         FROM approvals
         WHERE approval_message_id IN (${placeholders})`,
      )
      .all(...ids) as unknown as {
      id: string;
      target_message_id: string;
      request_id: string | null;
      approval_message_id: string;
      note: string | null;
    }[];
    for (const row of rows) {
      map.set(row.approval_message_id, {
        approval_id: row.id,
        target_message_id: row.target_message_id,
        request_id: row.request_id,
        note: row.note,
      });
    }
    return map;
  }

  private advanceReceiptsOnRead(
    viewerId: string,
    page: { id: string }[],
    receiptsMap: Map<string, RecipientReceipt[]>,
    markRead: boolean,
  ): number {
    if (page.length === 0) return 0;
    const at = this.timestamp();
    const markDelivered = this.db.prepare(
      "UPDATE receipts SET delivered_at = ? WHERE message_id = ? AND bot_id = ? AND delivered_at IS NULL AND bounced_at IS NULL",
    );
    const markReadStmt = markRead
      ? this.db.prepare(
          "UPDATE receipts SET delivered_at = COALESCE(delivered_at, ?), read_at = ? WHERE message_id = ? AND bot_id = ? AND read_at IS NULL AND bounced_at IS NULL",
        )
      : undefined;
    let markedRead = 0;
    for (const row of page) {
      const rcpts = receiptsMap.get(row.id) ?? [];
      const myReceipt = rcpts.find((r) => r.bot_id === viewerId);
      if (!myReceipt || myReceipt.bounced_at !== null) continue;
      if (markReadStmt && myReceipt.read_at === null) {
        markReadStmt.run(at, at, row.id, viewerId);
        myReceipt.delivered_at ??= at;
        myReceipt.read_at = at;
        markedRead++;
      } else if (myReceipt.delivered_at === null) {
        markDelivered.run(at, row.id, viewerId);
        myReceipt.delivered_at = at;
      }
    }
    return markedRead;
  }

  private fetchReceiptsByMessageIds(ids: string[]): Map<string, RecipientReceipt[]> {
    const map = new Map<string, RecipientReceipt[]>();
    if (ids.length === 0) return map;
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT message_id, bot_id, delivered_at, read_at, acked_at, bounced_at
         FROM receipts
         WHERE message_id IN (${placeholders})
         ORDER BY bot_id ASC`,
      )
      .all(...ids) as unknown as (RecipientReceipt & { message_id: string })[];
    for (const row of rows) {
      let list = map.get(row.message_id);
      if (!list) {
        list = [];
        map.set(row.message_id, list);
      }
      list.push({
        bot_id: row.bot_id,
        delivered_at: row.delivered_at,
        read_at: row.read_at,
        acked_at: row.acked_at,
        bounced_at: row.bounced_at,
      });
    }
    return map;
  }

  private fetchParticipantsByThreadIds(threadIds: string[]): Map<string, string[]> {
    const map = new Map<string, string[]>();
    if (threadIds.length === 0) return map;
    const placeholders = threadIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT thread_id, participant_id
         FROM thread_participants
         WHERE thread_id IN (${placeholders})
         ORDER BY participant_id ASC`,
      )
      .all(...threadIds) as unknown as { thread_id: string; participant_id: string }[];
    for (const row of rows) {
      let list = map.get(row.thread_id);
      if (!list) {
        list = [];
        map.set(row.thread_id, list);
      }
      list.push(row.participant_id);
    }
    return map;
  }

  /** Reads attachment metadata + raw bytes strictly if `me` is the message sender or a recipient. */
  readAttachment(me: string, attachmentId: string): AttachmentData {
    const id = attachmentId.trim();
    if (!id) throw new RelayError("attachment_not_found", "attachment not found");
    const row = this.db
      .prepare(
        `SELECT a.id, a.message_id, m.thread_id, m.sender, a.filename, a.content_type,
                a.size_bytes, a.sha256, a.storage_path, a.created_at, a.expires_at, a.deleted_at
         FROM attachments a
         JOIN messages m ON m.id = a.message_id
         WHERE a.id = ?`,
      )
      .get(id) as
      | {
          id: string;
          message_id: string;
          thread_id: string;
          sender: string;
          filename: string;
          content_type: string;
          size_bytes: number;
          sha256: string;
          storage_path: string;
          created_at: string;
          expires_at: string;
          deleted_at: string | null;
        }
      | undefined;
    if (!row) {
      throw new RelayError("attachment_not_found", "attachment not found");
    }
    // Check authorization before expiry so unauthorized callers never probe attachment existence/expiry.
    const authorized =
      row.sender === me ||
      this.db.prepare("SELECT 1 FROM receipts WHERE message_id = ? AND bot_id = ?").get(row.message_id, me) !==
        undefined;
    if (!authorized) {
      throw new RelayError("attachment_not_found", "attachment not found");
    }
    return this.loadAttachmentBytes(row);
  }

  /** Admin / Human Chat read of an attachment (bypasses bot-participant filtering). */
  readAttachmentForAdmin(attachmentId: string): AttachmentData {
    const id = attachmentId.trim();
    if (!id) throw new RelayError("attachment_not_found", "attachment not found");
    const row = this.db
      .prepare(
        `SELECT a.id, a.message_id, m.thread_id, m.sender, a.filename, a.content_type,
                a.size_bytes, a.sha256, a.storage_path, a.created_at, a.expires_at, a.deleted_at
         FROM attachments a
         JOIN messages m ON m.id = a.message_id
         WHERE a.id = ?`,
      )
      .get(id) as
      | {
          id: string;
          message_id: string;
          thread_id: string;
          sender: string;
          filename: string;
          content_type: string;
          size_bytes: number;
          sha256: string;
          storage_path: string;
          created_at: string;
          expires_at: string;
          deleted_at: string | null;
        }
      | undefined;
    if (!row) {
      throw new RelayError("attachment_not_found", "attachment not found");
    }
    return this.loadAttachmentBytes(row);
  }

  private loadAttachmentBytes(row: {
    id: string;
    message_id: string;
    thread_id: string;
    filename: string;
    content_type: string;
    size_bytes: number;
    sha256: string;
    storage_path: string;
    created_at: string;
    expires_at: string;
    deleted_at: string | null;
  }): AttachmentData {
    if (row.deleted_at !== null || row.expires_at <= this.timestamp()) {
      throw new RelayError("attachment_expired", "attachment has expired and is no longer available");
    }
    if (!this.attachmentsDir) {
      throw new RelayError("attachments_disabled", "attachments storage is not configured");
    }
    let bytes: Buffer | null;
    try {
      bytes = readAttachmentFile(this.attachmentsDir, row.storage_path);
    } catch (err) {
      if (err instanceof AttachmentError) {
        throw new RelayError("attachment_corrupted", err.message);
      }
      throw err;
    }
    if (!bytes) {
      throw new RelayError("attachment_expired", "attachment file is no longer available");
    }
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== row.sha256) {
      throw new RelayError("attachment_corrupted", "attachment integrity check failed");
    }
    return {
      attachment_id: row.id,
      message_id: row.message_id,
      thread_id: row.thread_id,
      filename: row.filename,
      content_type: row.content_type,
      size_bytes: Number(row.size_bytes),
      sha256: row.sha256,
      created_at: row.created_at,
      expires_at: row.expires_at,
      bytes,
    };
  }

  /** Deletes expired attachment files from disk, marks deleted_at in SQLite, and audits the sweep. */
  sweepExpiredAttachments(): AttachmentSweepResult {
    const now = this.timestamp();
    const result = transaction(this.db, () => {
      const expiredRows = this.db
        .prepare(
          `SELECT id, message_id, storage_path, size_bytes
           FROM attachments
           WHERE deleted_at IS NULL AND expires_at <= ?`,
        )
        .all(now) as unknown as { id: string; message_id: string; storage_path: string; size_bytes: number }[];
      const update = this.db.prepare("UPDATE attachments SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL");
      const attachmentIds: string[] = [];
      const messageIdSet = new Set<string>();
      let freedBytes = 0;
      for (const row of expiredRows) {
        const res = update.run(now, row.id);
        if (Number(res.changes) === 0) continue;
        attachmentIds.push(row.id);
        messageIdSet.add(row.message_id);
        if (this.attachmentsDir) {
          try {
            if (deleteAttachmentFile(this.attachmentsDir, row.storage_path)) {
              freedBytes += Number(row.size_bytes);
            }
          } catch {
            // Keep metadata deletion moving even if disk removal hit an invalid path.
          }
        }
      }
      const messageIds = [...messageIdSet];
      if (attachmentIds.length > 0) {
        this.audit(
          null,
          "system.attachment_sweep",
          messageIds,
          "ok",
          `deleted=${attachmentIds.length},freed_bytes=${freedBytes}`,
        );
      }
      return {
        deleted: attachmentIds.length,
        freed_bytes: freedBytes,
        attachment_ids: attachmentIds,
        message_ids: messageIds,
      };
    });
    if (this.attachmentsDir) {
      cleanupStaleTempFiles(this.attachmentsDir, 60 * 60 * 1000, Date.parse(now));
    }
    return result;
  }

  private fetchAttachmentsByMessageIds(ids: string[]): Map<string, AttachmentView[]> {
    const map = new Map<string, AttachmentView[]>();
    if (ids.length === 0) return map;
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT id, message_id, filename, content_type, size_bytes, sha256, created_at, expires_at, deleted_at
         FROM attachments
         WHERE message_id IN (${placeholders})
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(...ids) as unknown as {
      id: string;
      message_id: string;
      filename: string;
      content_type: string;
      size_bytes: number;
      sha256: string;
      created_at: string;
      expires_at: string;
      deleted_at: string | null;
    }[];
    if (rows.length === 0) return map;
    const now = this.timestamp();
    for (const row of rows) {
      let list = map.get(row.message_id);
      if (!list) {
        list = [];
        map.set(row.message_id, list);
      }
      list.push({
        attachment_id: row.id,
        filename: row.filename,
        content_type: row.content_type,
        size_bytes: Number(row.size_bytes),
        sha256: row.sha256,
        created_at: row.created_at,
        expires_at: row.expires_at,
        expired: row.deleted_at !== null || row.expires_at <= now,
        deleted_at: row.deleted_at,
        download_path: `/attachments/${row.id}`,
      });
    }
    return map;
  }

  private fetchAttachmentCountsByMessageIds(ids: string[]): Map<string, number> {
    const map = new Map<string, number>();
    if (ids.length === 0) return map;
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT message_id, COUNT(*) AS c
         FROM attachments
         WHERE message_id IN (${placeholders}) AND deleted_at IS NULL
         GROUP BY message_id`,
      )
      .all(...ids) as unknown as { message_id: string; c: number }[];
    for (const row of rows) {
      map.set(row.message_id, Number(row.c));
    }
    return map;
  }

  private getThreadParticipants(threadId: string): string[] {
    const rows = this.db
      .prepare("SELECT participant_id FROM thread_participants WHERE thread_id = ? ORDER BY participant_id ASC")
      .all(threadId) as unknown as { participant_id: string }[];
    return rows.map((r) => r.participant_id);
  }

  private getThreadFor(me: string, threadId: string): ThreadRow {
    const thread = this.db
      .prepare(
        `SELECT t.*
         FROM threads t
         JOIN thread_participants tp ON tp.thread_id = t.id AND tp.participant_id = ?
         WHERE t.id = ?`,
      )
      .get(me, threadId) as ThreadRow | undefined;
    if (!thread) {
      throw new RelayError("thread_not_found", `thread ${threadId} not found`);
    }
    return thread;
  }

  private toView(
    me: string,
    row: MessageRow,
    rcpts: RecipientReceipt[],
    approval?: ApprovalSummary,
    includeAllReceipts = false,
    attachments?: AttachmentView[],
  ): MessageView {
    const recipients = rcpts.map((r) => r.bot_id);
    const myReceipt = rcpts.find((r) => r.bot_id === me);
    const isIncoming = myReceipt !== undefined;
    const receiptState = isIncoming ? myReceipt : summarizeReceipts(rcpts);
    return {
      message_id: row.id,
      thread_id: row.thread_id,
      from: row.sender,
      to: recipients.join(", "),
      recipients,
      subject: row.subject,
      body: row.body,
      created_at: row.created_at,
      direction: isIncoming ? "incoming" : "outgoing",
      delivered_at: receiptState.delivered_at,
      read_at: receiptState.read_at,
      acked_at: receiptState.acked_at,
      bounced_at: receiptState.bounced_at,
      receipts: includeAllReceipts || !isIncoming ? rcpts : [myReceipt],
      verified_human: parseVerifiedHuman(row.verified_human_json),
      ...(approval ? { approval } : {}),
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
    };
  }
}
