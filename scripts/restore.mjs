#!/usr/bin/env node
// Restores a backup created by scripts/backup.mjs (`relay-<ts>.db` and optional
// sibling `relay-<ts>.db.attachments/` directory) into DB_PATH (or argv[3]),
// cleaning stale WAL/SHM sidecars and verifying restored attachment SHA-256 digests.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SAFE_STORAGE_PATH_RE = /^att_[0-9a-f-]{36}$/;

const backupPath = process.argv[2];
const destDb = process.argv[3] || process.env.DB_PATH || "/data/relay.db";
const destAttDir = process.env.ATTACHMENTS_DIR?.trim() || join(dirname(destDb), "attachments");

if (!backupPath) {
  console.error("Usage: node scripts/restore.mjs <backup-db-path> [target-db-path]");
  process.exit(1);
}
if (!existsSync(backupPath)) {
  console.error(`Backup database not found: ${backupPath}`);
  process.exit(1);
}

let activeAttachments = [];
const checkDb = new DatabaseSync(backupPath, { readOnly: true });
try {
  const hasAttachments = checkDb
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'attachments'")
    .get();
  if (hasAttachments) {
    activeAttachments = checkDb
      .prepare("SELECT id, storage_path, sha256 FROM attachments WHERE deleted_at IS NULL")
      .all();
  }
} finally {
  checkDb.close();
}

mkdirSync(dirname(destDb), { recursive: true });
for (const sidecar of [`${destDb}-wal`, `${destDb}-shm`]) {
  if (existsSync(sidecar)) rmSync(sidecar, { force: true });
}
copyFileSync(backupPath, destDb);

let restoredFiles = 0;
const backupAttDir = `${backupPath}.attachments`;
if (activeAttachments.length > 0 && existsSync(backupAttDir)) {
  mkdirSync(destAttDir, { recursive: true });
  for (const row of activeAttachments) {
    const storagePath = String(row.storage_path);
    if (!SAFE_STORAGE_PATH_RE.test(storagePath)) {
      console.error(`Invalid attachment storage path in backup DB: ${storagePath}`);
      process.exit(1);
    }
    const srcFile = join(backupAttDir, storagePath);
    if (!existsSync(srcFile)) {
      console.error(`Missing active attachment file in backup: ${srcFile}`);
      process.exit(1);
    }
    const bytes = readFileSync(srcFile);
    const actualSha = createHash("sha256").update(bytes).digest("hex");
    if (actualSha !== row.sha256) {
      console.error(`SHA-256 mismatch restoring ${row.id}: expected ${row.sha256}, got ${actualSha}`);
      process.exit(1);
    }
    copyFileSync(srcFile, join(destAttDir, storagePath));
    restoredFiles++;
  }
}

console.log(`Restored ${destDb} (${restoredFiles} attachment(s) restored)`);
