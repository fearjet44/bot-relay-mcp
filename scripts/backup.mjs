#!/usr/bin/env node
// Writes a consistent, compacted copy of the live database (safe while the
// relay is running in WAL mode) to /data/backups/relay-<timestamp>.db, or to
// the path given as the first argument, and snapshots active attachment files
// alongside it at `<backup>.db.attachments/`.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SAFE_STORAGE_PATH_RE = /^att_[0-9a-f-]{36}$/;

const source = process.env.DB_PATH || "/data/relay.db";
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const target = process.argv[2] || join(dirname(source), "backups", `relay-${stamp}.db`);
const sourceAttDir = process.env.ATTACHMENTS_DIR?.trim() || join(dirname(source), "attachments");

mkdirSync(dirname(target), { recursive: true });
const db = new DatabaseSync(source, { readOnly: true });
try {
  db.prepare("VACUUM INTO ?").run(target);
} finally {
  db.close();
}

const snapDb = new DatabaseSync(target, { readOnly: true });
try {
  const hasAttachments = snapDb
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'attachments'")
    .get();
  if (hasAttachments) {
    const activeRows = snapDb
      .prepare("SELECT id, storage_path FROM attachments WHERE deleted_at IS NULL")
      .all();
    const targetAttDir = `${target}.attachments`;
    for (const row of activeRows) {
      const storagePath = String(row.storage_path);
      if (!SAFE_STORAGE_PATH_RE.test(storagePath)) continue;
      const srcFile = join(sourceAttDir, storagePath);
      if (existsSync(srcFile)) {
        mkdirSync(targetAttDir, { recursive: true });
        copyFileSync(srcFile, join(targetAttDir, storagePath));
      }
    }
  }
} finally {
  snapDb.close();
}

console.log(target);
