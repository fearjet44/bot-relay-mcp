import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";

export const DEFAULT_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_CONFIGURABLE_ATTACHMENT_BYTES = 50 * 1024 * 1024; // 50 MiB
export const DEFAULT_MAX_ATTACHMENTS_PER_MESSAGE = 5;
export const MAX_CONFIGURABLE_ATTACHMENTS_PER_MESSAGE = 20;
export const DEFAULT_ATTACHMENT_RETENTION_DAYS = 7;
export const MAX_ATTACHMENT_RETENTION_DAYS = 365;
export const DEFAULT_ATTACHMENT_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export const SAFE_STORAGE_PATH_RE = /^att_[0-9a-f-]{36}$/;

const MIME_TYPE_RE = /^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+(\s*;[\x20-\x7e]*)?$/;

export class AttachmentError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Extracts a safe basename, stripping ASCII control characters and rejecting traversal or empty names. */
export function sanitizeFilename(raw: string): string {
  const normalized = raw.trim().replaceAll("\\", "/");
  const lastSlash = normalized.lastIndexOf("/");
  const base = (lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized).replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!base || base === "." || base === "..") {
    throw new AttachmentError("invalid_attachment", "attachment filename must be a valid non-empty filename");
  }
  if (base.length > 255) {
    throw new AttachmentError("invalid_attachment", "attachment filename must be at most 255 characters");
  }
  return base;
}

/** Validates an optional MIME type header value, defaulting to application/octet-stream. */
export function sanitizeContentType(raw: string | undefined): string {
  if (raw === undefined) return "application/octet-stream";
  const trimmed = raw.trim();
  if (!trimmed) return "application/octet-stream";
  if (trimmed.length > 255 || !MIME_TYPE_RE.test(trimmed)) {
    throw new AttachmentError("invalid_attachment", "attachment content_type must be a valid MIME media type");
  }
  return trimmed;
}

/** Strictly decodes a base64 payload while enforcing `maxBytes` before and after decoding. */
export function decodeBase64Strict(raw: string, maxBytes: number): Buffer {
  const cleaned = raw.replace(/\s+/g, "");
  const maxEncodedLen = Math.ceil(maxBytes / 3) * 4 + 4;
  if (cleaned.length > maxEncodedLen) {
    throw new AttachmentError(
      "attachment_too_large",
      `attachment exceeds the ${maxBytes}-byte size limit`,
    );
  }
  if (cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    throw new AttachmentError("invalid_attachment", "attachment content_base64 must be valid base64");
  }
  const buf = Buffer.from(cleaned, "base64");
  if (buf.length > maxBytes) {
    throw new AttachmentError(
      "attachment_too_large",
      `attachment is ${buf.length} bytes; the limit is ${maxBytes} bytes`,
    );
  }
  return buf;
}

/** Builds a safe Content-Disposition header value with ASCII fallback and RFC 5987 UTF-8 filename*. */
export function buildContentDisposition(filename: string): string {
  const asciiFallback = filename.replace(/[^\x20-\x7e]|["\\]/g, "_") || "attachment";
  const encoded = encodeURIComponent(filename).replace(
    /['()*!]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

/** Resolves an attachment path on disk and rejects any unexpected storage_path or directory escape. */
export function resolveSafeAttachmentPath(attachmentsDir: string, storagePath: string): string {
  if (!SAFE_STORAGE_PATH_RE.test(storagePath)) {
    throw new AttachmentError("invalid_attachment", "invalid attachment storage path");
  }
  const resolvedDir = resolve(attachmentsDir);
  const resolvedFile = resolve(resolvedDir, storagePath);
  if (!resolvedFile.startsWith(resolvedDir + sep)) {
    throw new AttachmentError("invalid_attachment", "invalid attachment storage path");
  }
  return resolvedFile;
}

/** Atomically writes attachment bytes to disk inside `attachmentsDir` with mode 0600. */
export function writeAttachmentFile(attachmentsDir: string, storagePath: string, bytes: Buffer): string {
  mkdirSync(attachmentsDir, { recursive: true });
  const finalPath = resolveSafeAttachmentPath(attachmentsDir, storagePath);
  const tmpPath = `${finalPath}.tmp.${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tmpPath, bytes, { mode: 0o600 });
    renameSync(tmpPath, finalPath);
    return finalPath;
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error.
    }
    throw err;
  }
}

/** Reads an attachment file from disk, returning null if ENOENT. */
export function readAttachmentFile(attachmentsDir: string, storagePath: string): Buffer | null {
  const finalPath = resolveSafeAttachmentPath(attachmentsDir, storagePath);
  try {
    return readFileSync(finalPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Removes an attachment file from disk, returning false if already missing. */
export function deleteAttachmentFile(attachmentsDir: string, storagePath: string): boolean {
  const finalPath = resolveSafeAttachmentPath(attachmentsDir, storagePath);
  try {
    unlinkSync(finalPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

/** Best-effort removal of abandoned temp files left behind by interrupted writes. */
export function cleanupStaleTempFiles(attachmentsDir: string, maxAgeMs: number, nowMs: number): number {
  let removed = 0;
  try {
    const entries = readdirSync(attachmentsDir);
    for (const name of entries) {
      if (!name.includes(".tmp.")) continue;
      const fullPath = join(resolve(attachmentsDir), name);
      try {
        const st = statSync(fullPath);
        if (st.isFile() && nowMs - st.mtimeMs >= maxAgeMs) {
          unlinkSync(fullPath);
          removed++;
        }
      } catch {
        // Best-effort cleanup.
      }
    }
  } catch {
    // Directory may not exist yet.
  }
  return removed;
}

/** Runs an initial retention sweep immediately and schedules periodic unref'd background sweeps. */
export function startAttachmentSweep(
  store: { sweepExpiredAttachments(): { deleted: number; freed_bytes: number } },
  opts: { intervalMs?: number | undefined; log?: boolean | undefined } = {},
): { stop(): void } {
  const intervalMs = opts.intervalMs ?? DEFAULT_ATTACHMENT_SWEEP_INTERVAL_MS;
  const runSweep = () => {
    try {
      const res = store.sweepExpiredAttachments();
      if (opts.log && res.deleted > 0) {
        console.log(`attachment sweep: deleted=${res.deleted} freed_bytes=${res.freed_bytes}`);
      }
    } catch (err) {
      console.error("attachment sweep failed:", err instanceof Error ? err.message : err);
    }
  };
  runSweep();
  const timer = setInterval(runSweep, intervalMs).unref();
  return {
    stop() {
      clearInterval(timer);
    },
  };
}
