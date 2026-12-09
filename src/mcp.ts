import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { EventHub } from "./events.ts";
import type { Notifier } from "./notify.ts";
import type { RateLimiter } from "./ratelimit.ts";
import {
  MAX_ACK_IDS,
  MAX_READ_LIMIT,
  MAX_STATUS_IDS,
  MAX_TOKEN_OVERLAP_SECONDS,
  RelayError,
  type AttachmentView,
  type RelayStore,
} from "./store.ts";

export const SERVER_NAME = "bot-relay";
export const SERVER_VERSION = "0.2.1";

interface ToolContext {
  botId: string;
  store: RelayStore;
  limiter: RateLimiter;
  notifier?: Notifier | undefined;
  events?: EventHub | undefined;
  publicBaseUrl?: string | undefined;
}

function enrichAttachments(
  attachments: AttachmentView[] | undefined,
  baseUrl: string | undefined,
): AttachmentView[] | undefined {
  if (!attachments || attachments.length === 0) return undefined;
  if (!baseUrl) return attachments;
  return attachments.map((a) => ({ ...a, download_url: `${baseUrl}${a.download_path}` }));
}

type Outcome = { result: Record<string, unknown>; messageIds: string[]; detail?: string | undefined };

function invoke(ctx: ToolContext, tool: string, fn: () => Outcome): CallToolResult {
  if (!ctx.limiter.tryConsume(ctx.botId)) {
    ctx.store.audit(ctx.botId, tool, [], "rate_limited");
    return errorResult("rate_limited", "rate limit exceeded; retry in a few seconds");
  }
  try {
    const { result, messageIds, detail } = fn();
    ctx.store.audit(ctx.botId, tool, messageIds, "ok", detail);
    return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
  } catch (err) {
    if (err instanceof RelayError) {
      ctx.store.audit(ctx.botId, tool, [], "error", err.code);
      return errorResult(err.code, err.message);
    }
    ctx.store.audit(ctx.botId, tool, [], "error", "internal_error");
    console.error(`tool ${tool} failed for ${ctx.botId}:`, err instanceof Error ? err.message : err);
    return errorResult("internal_error", "internal error");
  }
}

function errorResult(code: string, message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: code, message }) }] };
}

/**
 * Builds a per-request MCP server bound to one authenticated bot. There is no
 * `from` argument anywhere: the sender/reader is always `botId`, which comes
 * from the bearer token.
 */
export function buildMcpServer(ctx: ToolContext): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        `You are connected to a private message relay as "${ctx.botId}". ` +
        "Use list_peers to see who you can message, post_message to send (optionally with small file attachments), " +
        "read_messages to fetch your inbox (unread by default), get_attachment to download file attachments, " +
        "ack to confirm you have handled messages, message_status to check delivered/read/ack " +
        "confirmation on messages you sent, set_webhook/get_webhook to manage " +
        "push notifications (or subscribe to GET /events for real-time SSE pings), and rotate_token to swap " +
        "your bearer token with a zero-downtime overlap window.",
    },
  );

  server.registerTool(
    "list_peers",
    {
      title: "List peers",
      description: "Returns your own bot id and the ids of the other bots you can message.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => invoke(ctx, "list_peers", () => ({ result: ctx.store.listPeers(ctx.botId), messageIds: [] })),
  );

  server.registerTool(
    "post_message",
    {
      title: "Post message",
      description:
        "Sends a message to one bot or a list of bots (group thread), optionally with small file attachments. " +
        "The sender is always you (derived from your credentials). " +
        "Omit thread_id to start a new thread; pass thread_id from an earlier message to reply in it (omit `to` to reply to all other active thread participants).",
      inputSchema: {
        to: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .describe(
            "Recipient bot id (1:1) or array of recipient bot ids (group thread). Optional when replying to an existing thread_id (defaults to all other active participants).",
          ),
        body: z.string().describe("Message text (UTF-8, size-capped)"),
        subject: z.string().optional().describe("Optional short subject"),
        thread_id: z.string().optional().describe("Existing thread to reply in"),
        attachments: z
          .array(
            z.object({
              filename: z.string().describe("Attachment filename"),
              content_base64: z.string().describe("Base64-encoded file bytes (subject to per-file size cap)"),
              content_type: z.string().optional().describe("Optional MIME media type (default application/octet-stream)"),
            }),
          )
          .optional()
          .describe("Optional small file attachments"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (args) =>
      invoke(ctx, "post_message", () => {
        const posted = ctx.store.postMessage(ctx.botId, args);
        const subject = args.subject?.trim() || null;
        const attachmentCount = posted.attachments.length;
        for (const recipient of posted.recipients) {
          const eventMeta = {
            seq: posted.seq,
            message_id: posted.message_id,
            thread_id: posted.thread_id,
            from: ctx.botId,
            to: recipient,
            recipients: posted.recipients,
            subject,
            created_at: posted.created_at,
            ...(attachmentCount > 0 ? { attachment_count: attachmentCount } : {}),
          };
          ctx.events?.publish(eventMeta);
          ctx.notifier?.messagePosted(eventMeta);
        }
        const attachments = enrichAttachments(posted.attachments, ctx.publicBaseUrl);
        return {
          result: {
            message_id: posted.message_id,
            thread_id: posted.thread_id,
            recipients: posted.recipients,
            created_at: posted.created_at,
            ...(attachments ? { attachments } : {}),
          },
          messageIds: [posted.message_id],
        };
      }),
  );

  server.registerTool(
    "read_messages",
    {
      title: "Read messages",
      description:
        "Reads messages you received or sent. By default returns only unread messages addressed to you, oldest first. " +
        "With unread_only=false it includes your sent messages too (most recent `limit`, or everything after `since`, " +
        "oldest first). Pass replies_only=true to return only messages from other participants in threads you started " +
        "(excluding threads started by others and your own outgoing messages). Reading does not change state unless mark_read=true. " +
        "Returns `recipients`, `delivered_at`/`read_at`/`acked_at`, " +
        "per-recipient `receipts` (all recipients on outgoing messages you sent; your own receipt on incoming messages), " +
        "`attachments` metadata + `download_url` when attached (use `get_attachment` or `GET /attachments/:id` to read bytes), " +
        "and server-set `verified_human` (and `approval` when linked to an explicit approval) for Cloudflare Access-verified human messages.",
      inputSchema: {
        unread_only: z.boolean().optional().describe("Only unread messages addressed to you (default true)"),
        replies_only: z
          .boolean()
          .optional()
          .describe("Only replies from other participants in threads you started (default false)"),
        since: z.string().optional().describe("ISO-8601 timestamp; only messages created after it"),
        thread_id: z.string().optional().describe("Restrict to one thread"),
        limit: z.number().int().optional().describe(`Max messages to return (default 50, max ${MAX_READ_LIMIT})`),
        mark_read: z.boolean().optional().describe("Mark returned incoming messages as read (default false)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (args) =>
      invoke(ctx, "read_messages", () => {
        const read = ctx.store.readMessages(ctx.botId, args);
        const messages = read.messages.map((m) => {
          const attachments = enrichAttachments(m.attachments, ctx.publicBaseUrl);
          return attachments ? { ...m, attachments } : m;
        });
        return {
          result: { messages, has_more: read.has_more, marked_read: read.marked_read },
          messageIds: messages.map((m) => m.message_id),
        };
      }),
  );

  server.registerTool(
    "get_attachment",
    {
      title: "Get attachment",
      description:
        "Downloads a file attachment by id (returned in read_messages or post_message). " +
        "Only the sender and recipients of the parent message can read its attachments.",
      inputSchema: {
        attachment_id: z.string().describe("Attachment id (att_...) from read_messages or post_message"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      invoke(ctx, "get_attachment", () => {
        const att = ctx.store.readAttachment(ctx.botId, args.attachment_id);
        return {
          result: {
            attachment_id: att.attachment_id,
            message_id: att.message_id,
            thread_id: att.thread_id,
            filename: att.filename,
            content_type: att.content_type,
            size_bytes: att.size_bytes,
            sha256: att.sha256,
            created_at: att.created_at,
            expires_at: att.expires_at,
            content_base64: att.bytes.toString("base64"),
          },
          messageIds: [att.message_id],
        };
      }),
  );

  server.registerTool(
    "list_threads",
    {
      title: "List threads",
      description:
        "Lists 1:1 and group threads you participate in, most recently active first, with participants (and peer for 1:1), message counts, and unread counts.",
      inputSchema: {
        limit: z.number().int().optional().describe(`Max threads (default 20, max ${MAX_READ_LIMIT})`),
        since: z.string().optional().describe("ISO-8601 timestamp; only threads active after it"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => invoke(ctx, "list_threads", () => ({ result: ctx.store.listThreads(ctx.botId, args), messageIds: [] })),
  );

  server.registerTool(
    "ack",
    {
      title: "Acknowledge messages",
      description:
        "Acknowledges messages addressed to you (also marks them read). Idempotent. " +
        "Ids that are not addressed to you are reported in not_found.",
      inputSchema: {
        message_ids: z.array(z.string()).describe(`Message ids to acknowledge (max ${MAX_ACK_IDS})`),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (args) =>
      invoke(ctx, "ack", () => {
        const acked = ctx.store.ack(ctx.botId, args.message_ids);
        return { result: acked, messageIds: acked.acked };
      }),
  );

  server.registerTool(
    "message_status",
    {
      title: "Message delivery status",
      description:
        "Returns delivery confirmation (delivered_at, read_at, acked_at, bounced_at, and per-recipient receipts) for messages you sent. " +
        "Only messages sent by you are returned; unknown ids and messages sent by other bots (including messages addressed to you) are reported in not_found.",
      inputSchema: {
        message_ids: z.array(z.string()).describe(`Outgoing message ids to inspect (max ${MAX_STATUS_IDS})`),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      invoke(ctx, "message_status", () => {
        const status = ctx.store.getMessageStatus(ctx.botId, args.message_ids);
        return { result: { ...status }, messageIds: status.messages.map((m) => m.message_id) };
      }),
  );

  server.registerTool(
    "get_webhook",
    {
      title: "Get webhook configuration",
      description:
        "Returns your own push notification webhook configuration (URL, enabled state, last delivery status). Never returns the secret.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () =>
      invoke(ctx, "get_webhook", () => ({
        result: { ...ctx.store.getWebhookInfo(ctx.botId) },
        messageIds: [],
      })),
  );

  server.registerTool(
    "set_webhook",
    {
      title: "Set webhook configuration",
      description:
        "Registers, updates, or clears your own push notification webhook URL. Supports https:// URLs and private LAN/Tailnet http:// URLs. Pass url: null to remove.",
      inputSchema: {
        url: z.string().nullable().describe("Webhook URL to receive metadata-only pings, or null to clear"),
        secret: z
          .string()
          .nullable()
          .optional()
          .describe("Optional shared secret used for Bearer/X-Automation-Key and HMAC-SHA256 signing; omit to keep existing, null to clear"),
        enabled: z.boolean().optional().describe("Enable or pause webhook deliveries (default true when url is set)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (args) =>
      invoke(ctx, "set_webhook", () => ({
        result: { ...ctx.store.setWebhook(ctx.botId, args) },
        messageIds: [],
      })),
  );

  server.registerTool(
    "rotate_token",
    {
      title: "Rotate bearer token",
      description:
        "Rotates your own bearer token and returns a new relay_ token (shown once). " +
        "Your previous token stays valid for the overlap window so you can update your client without downtime; " +
        "pass overlap_seconds: 0 to revoke previous tokens immediately.",
      inputSchema: {
        overlap_seconds: z
          .number()
          .int()
          .min(0)
          .max(MAX_TOKEN_OVERLAP_SECONDS)
          .optional()
          .describe(
            `Seconds before previous token(s) expire (0-${MAX_TOKEN_OVERLAP_SECONDS}). Omit for server default; pass 0 to revoke immediately.`,
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (args) =>
      invoke(ctx, "rotate_token", () => {
        const rotated = ctx.store.rotateBotToken(ctx.botId, {
          overlapSeconds: args.overlap_seconds,
          label: "mcp-rotated",
          auditTool: null,
        });
        return {
          result: { ...rotated },
          messageIds: [],
          detail: rotated.overlap_seconds === 0 ? "revoke_others" : `overlap=${rotated.overlap_seconds}s`,
        };
      }),
  );

  return server;
}
