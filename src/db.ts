import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_VERSION = 8;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS threads (
  id              TEXT PRIMARY KEY,
  subject         TEXT,
  created_by      TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  last_message_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS thread_participants (
  thread_id      TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  participant_id TEXT NOT NULL,
  joined_at      TEXT NOT NULL,
  PRIMARY KEY (thread_id, participant_id)
);
CREATE INDEX IF NOT EXISTS thread_participants_participant ON thread_participants(participant_id, thread_id);

CREATE TABLE IF NOT EXISTS messages (
  seq                INTEGER PRIMARY KEY AUTOINCREMENT,
  id                 TEXT NOT NULL UNIQUE,
  thread_id          TEXT NOT NULL REFERENCES threads(id),
  sender             TEXT NOT NULL,
  subject            TEXT,
  body               TEXT NOT NULL,
  verified_human_json TEXT,
  created_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_sender ON messages(sender, seq);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id, seq);

CREATE TABLE IF NOT EXISTS approvals (
  id                  TEXT PRIMARY KEY,
  target_message_id   TEXT NOT NULL REFERENCES messages(id),
  thread_id           TEXT NOT NULL REFERENCES threads(id),
  request_id          TEXT,
  approval_message_id TEXT NOT NULL UNIQUE REFERENCES messages(id),
  approver_seat_id    TEXT NOT NULL,
  note                TEXT,
  verified_human_json TEXT NOT NULL,
  created_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS approvals_target_msg ON approvals(target_message_id, created_at);
CREATE INDEX IF NOT EXISTS approvals_thread ON approvals(thread_id, created_at);
CREATE INDEX IF NOT EXISTS approvals_request ON approvals(request_id) WHERE request_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS receipts (
  message_id   TEXT NOT NULL REFERENCES messages(id),
  bot_id       TEXT NOT NULL,
  delivered_at TEXT,
  read_at      TEXT,
  acked_at     TEXT,
  bounced_at   TEXT,
  PRIMARY KEY (message_id, bot_id)
);

CREATE TABLE IF NOT EXISTS attachments (
  id           TEXT PRIMARY KEY,
  message_id   TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  filename     TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes   INTEGER NOT NULL,
  sha256       TEXT NOT NULL,
  storage_path TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  deleted_at   TEXT
);
CREATE INDEX IF NOT EXISTS attachments_message ON attachments(message_id);
CREATE INDEX IF NOT EXISTS attachments_expires ON attachments(expires_at, deleted_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          TEXT NOT NULL,
  bot_id      TEXT,
  tool        TEXT NOT NULL,
  message_ids TEXT NOT NULL DEFAULT '[]',
  status      TEXT NOT NULL,
  detail      TEXT
);

CREATE TRIGGER IF NOT EXISTS audit_log_no_update
BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

CREATE TRIGGER IF NOT EXISTS audit_log_no_delete
BEFORE DELETE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

CREATE TABLE IF NOT EXISTS bots (
  id                           TEXT PRIMARY KEY,
  display_name                 TEXT,
  created_at                   TEXT NOT NULL,
  last_seen_at                 TEXT,
  revoked_at                   TEXT,
  webhook_url                  TEXT,
  webhook_secret_enc           TEXT,
  webhook_enabled              INTEGER NOT NULL DEFAULT 1,
  webhook_last_status          TEXT,
  webhook_last_at              TEXT,
  webhook_consecutive_failures INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS bot_tokens (
  id           TEXT PRIMARY KEY,
  bot_id       TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  token_hash   TEXT NOT NULL UNIQUE,
  label        TEXT,
  created_at   TEXT NOT NULL,
  expires_at   TEXT,
  revoked_at   TEXT,
  last_used_at TEXT
);
CREATE INDEX IF NOT EXISTS bot_tokens_bot ON bot_tokens(bot_id, revoked_at);

CREATE TABLE IF NOT EXISTS recovery_codes (
  id          TEXT PRIMARY KEY,
  bot_id      TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  code_hash   TEXT NOT NULL UNIQUE,
  code_prefix TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  used_at     TEXT,
  revoked_at  TEXT
);
CREATE INDEX IF NOT EXISTS recovery_codes_bot ON recovery_codes(bot_id, used_at, revoked_at);

CREATE TABLE IF NOT EXISTS invite_codes (
  id           TEXT PRIMARY KEY,
  code_hash    TEXT NOT NULL UNIQUE,
  code_prefix  TEXT NOT NULL,
  bot_id       TEXT,
  label        TEXT,
  max_uses     INTEGER NOT NULL DEFAULT 1,
  uses         INTEGER NOT NULL DEFAULT 0,
  expires_at   TEXT,
  created_at   TEXT NOT NULL,
  revoked_at   TEXT,
  last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export function openDatabase(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("BEGIN;");
  try {
    db.exec(SCHEMA);
    const tokenCols = db.prepare("PRAGMA table_info(bot_tokens)").all() as { name: string }[];
    if (!tokenCols.some((c) => c.name === "expires_at")) {
      db.exec("ALTER TABLE bot_tokens ADD COLUMN expires_at TEXT;");
    }
    const botCols = db.prepare("PRAGMA table_info(bots)").all() as { name: string }[];
    if (!botCols.some((c) => c.name === "webhook_consecutive_failures")) {
      db.exec("ALTER TABLE bots ADD COLUMN webhook_consecutive_failures INTEGER NOT NULL DEFAULT 0;");
    }

    const threadCols = db.prepare("PRAGMA table_info(threads)").all() as { name: string }[];
    const hasParticipantA = threadCols.some((c) => c.name === "participant_a");
    const hasParticipantB = threadCols.some((c) => c.name === "participant_b");
    if (hasParticipantA || hasParticipantB) {
      if (hasParticipantA) {
        db.exec(
          `INSERT OR IGNORE INTO thread_participants (thread_id, participant_id, joined_at)
           SELECT id, participant_a, created_at FROM threads WHERE participant_a IS NOT NULL;`,
        );
      }
      if (hasParticipantB) {
        db.exec(
          `INSERT OR IGNORE INTO thread_participants (thread_id, participant_id, joined_at)
           SELECT id, participant_b, created_at FROM threads WHERE participant_b IS NOT NULL;`,
        );
      }
      db.exec("DROP INDEX IF EXISTS threads_a; DROP INDEX IF EXISTS threads_b;");
      if (hasParticipantA) db.exec("ALTER TABLE threads DROP COLUMN participant_a;");
      if (hasParticipantB) db.exec("ALTER TABLE threads DROP COLUMN participant_b;");
    }

    const receiptCols = db.prepare("PRAGMA table_info(receipts)").all() as { name: string; pk: number }[];
    const msgCols = db.prepare("PRAGMA table_info(messages)").all() as { name: string }[];
    const hasCompositePk = receiptCols.some((c) => c.name === "bot_id" && Number(c.pk) > 0);
    const hasBouncedAt = receiptCols.some((c) => c.name === "bounced_at");
    const hasDeliveredAt = receiptCols.some((c) => c.name === "delivered_at");
    const msgHasRecipient = msgCols.some((c) => c.name === "recipient");

    if (!hasCompositePk) {
      db.exec(`
        CREATE TABLE receipts_v5 (
          message_id   TEXT NOT NULL REFERENCES messages(id),
          bot_id       TEXT NOT NULL,
          delivered_at TEXT,
          read_at      TEXT,
          acked_at     TEXT,
          bounced_at   TEXT,
          PRIMARY KEY (message_id, bot_id)
        );
        INSERT INTO receipts_v5 (message_id, bot_id, delivered_at, read_at, acked_at, bounced_at)
        SELECT message_id, bot_id, COALESCE(read_at, acked_at), read_at, acked_at, ${hasBouncedAt ? "bounced_at" : "NULL"} FROM receipts;
      `);
      if (msgHasRecipient) {
        db.exec(`
          INSERT OR IGNORE INTO receipts_v5 (message_id, bot_id)
          SELECT id, recipient FROM messages WHERE recipient IS NOT NULL;
        `);
      }
      db.exec("DROP TABLE receipts; ALTER TABLE receipts_v5 RENAME TO receipts;");
    } else {
      if (!hasBouncedAt) {
        db.exec("ALTER TABLE receipts ADD COLUMN bounced_at TEXT;");
      }
      if (!hasDeliveredAt) {
        db.exec(`
          ALTER TABLE receipts ADD COLUMN delivered_at TEXT;
          UPDATE receipts
          SET delivered_at = COALESCE(read_at, acked_at)
          WHERE delivered_at IS NULL AND (read_at IS NOT NULL OR acked_at IS NOT NULL);
        `);
      }
    }

    if (msgHasRecipient) {
      db.exec("DROP INDEX IF EXISTS messages_recipient;");
      db.exec("ALTER TABLE messages DROP COLUMN recipient;");
    }
    if (!msgCols.some((c) => c.name === "verified_human_json")) {
      db.exec("ALTER TABLE messages ADD COLUMN verified_human_json TEXT;");
    }

    db.exec(`
      CREATE INDEX IF NOT EXISTS receipts_bot_msg ON receipts(bot_id, message_id);
      CREATE INDEX IF NOT EXISTS receipts_bot_unread ON receipts(bot_id, read_at, bounced_at);
    `);

    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }
  return db;
}

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const result = fn();
    db.exec("COMMIT;");
    return result;
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }
}
