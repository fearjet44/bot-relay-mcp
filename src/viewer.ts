import type { AuditEntry, ViewerMessage } from "./store.ts";

const BODY_PREVIEW_CHARS = 2000;

export function escapeHtml(value: string | null | undefined): string {
  return (value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function preview(body: string): string {
  return body.length > BODY_PREVIEW_CHARS ? `${body.slice(0, BODY_PREVIEW_CHARS)}… [truncated]` : body;
}

const SHARED_STYLES = `
body { font: 14px/1.5 system-ui, sans-serif; margin: 1.5rem; color: #222; max-width: 1100px; }
nav { display: flex; gap: 1rem; align-items: baseline; margin-bottom: 1.25rem; padding-bottom: 0.75rem; border-bottom: 1px solid #ddd; }
nav a { color: #0b57d0; text-decoration: none; font-weight: 500; }
nav a:hover { text-decoration: underline; }
nav .brand { font-weight: 700; color: #111; margin-right: 0.5rem; }
nav .ver { color: #666; font-size: 12px; margin-left: auto; }
table { border-collapse: collapse; width: 100%; margin-bottom: 2rem; }
th, td { border: 1px solid #ddd; padding: 6px 8px; vertical-align: top; text-align: left; }
th { background: #f4f4f4; }
pre { white-space: pre-wrap; word-break: break-word; margin: 0; font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; }
.msg-body { font: inherit; }
code { font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: #f4f4f4; padding: 1px 4px; border-radius: 3px; }
.card { border: 1px solid #ddd; border-radius: 6px; padding: 1rem; margin-bottom: 1rem; background: #fafafa; }
.card h3 { margin: 0 0 0.5rem 0; }
.muted { color: #555; }
.ok { color: #176f2c; } .bad { color: #a11; }
`;

export function renderLogPage(opts: {
  hostname: string | undefined;
  messages: ViewerMessage[];
  audit: AuditEntry[];
  generatedAt: string;
  showNav?: boolean;
  version?: string;
}): string {
  const messageRows = opts.messages
    .map(
      (m) => `<tr>
  <td><code>${escapeHtml(m.created_at)}</code></td>
  <td>${escapeHtml(m.from)} → ${escapeHtml(m.to)}</td>
  <td><code>${escapeHtml(m.thread_id)}</code><br><code>${escapeHtml(m.message_id)}</code></td>
  <td>${m.subject ? `<strong>${escapeHtml(m.subject)}</strong><br>` : ""}<pre class="msg-body">${escapeHtml(preview(m.body))}</pre></td>
  <td>${m.acked_at ? "acked" : m.read_at ? "read" : "unread"}</td>
</tr>`,
    )
    .join("\n");
  const auditRows = opts.audit
    .map(
      (a) => `<tr>
  <td>${a.id}</td>
  <td><code>${escapeHtml(a.ts)}</code></td>
  <td>${escapeHtml(a.bot_id ?? "—")}</td>
  <td>${escapeHtml(a.tool)}</td>
  <td class="${a.status === "ok" || a.status === "delivered" ? "ok" : "bad"}">${escapeHtml(a.status)}${a.detail ? ` (${escapeHtml(a.detail)})` : ""}</td>
  <td><code>${escapeHtml(a.message_ids.join(", "))}</code></td>
</tr>`,
    )
    .join("\n");

  const nav = opts.showNav
    ? `<nav>
  <span class="brand">bot-relay</span>
  <a href="/">Setup</a>
  <a href="/log">Log</a>
  ${opts.version ? `<span class="ver">v${escapeHtml(opts.version)}</span>` : ""}
</nav>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="robots" content="noindex">
<title>bot-relay log${opts.hostname ? ` — ${escapeHtml(opts.hostname)}` : ""}</title>
<style>${SHARED_STYLES}</style>
</head>
<body>
${nav}
<h1>bot-relay log</h1>
<p>Read-only view. Generated <code>${escapeHtml(opts.generatedAt)}</code>.</p>
<h2>Recent messages (${opts.messages.length})</h2>
<table>
<thead><tr><th>Created</th><th>From → To</th><th>Thread / Message</th><th>Content</th><th>State</th></tr></thead>
<tbody>
${messageRows || '<tr><td colspan="5">No messages.</td></tr>'}
</tbody>
</table>
<h2>Audit log (${opts.audit.length} most recent)</h2>
<table>
<thead><tr><th>#</th><th>Time</th><th>Bot</th><th>Tool</th><th>Status</th><th>Message ids</th></tr></thead>
<tbody>
${auditRows || '<tr><td colspan="6">No entries.</td></tr>'}
</tbody>
</table>
</body>
</html>
`;
}

export interface SetupBotInfo {
  id: string;
  derivedToken?: string;
}

export function renderSetupPage(opts: {
  version: string;
  mcpPort: number;
  requestHost: string | undefined;
  bots: SetupBotInfo[];
  usingDerivedTokens: boolean;
}): string {
  const hostHint =
    opts.requestHost && !/^(127\.0\.0\.1|localhost|\[::1\])$/i.test(opts.requestHost)
      ? opts.requestHost
      : "<tailscale-ip>";
  const exampleUrl = `http://${hostHint}:${opts.mcpPort}/mcp`;

  const botCards = opts.bots
    .map((bot) => {
      if (bot.derivedToken) {
        const snippet = JSON.stringify(
          {
            url: exampleUrl,
            headers: {
              Authorization: `Bearer ${bot.derivedToken}`,
            },
          },
          null,
          2,
        );
        return `<div class="card">
  <h3><code>${escapeHtml(bot.id)}</code></h3>
  <p>Bearer token: <code>${escapeHtml(bot.derivedToken)}</code></p>
  <pre>${escapeHtml(snippet)}</pre>
</div>`;
      }
      return `<div class="card">
  <h3><code>${escapeHtml(bot.id)}</code></h3>
  <p class="muted">Token managed via <code>BOTS</code> SHA-256 hash in <code>.env</code> (plaintext token is not stored on the server).</p>
</div>`;
    })
    .join("\n");

  const tokenNote = opts.usingDerivedTokens
    ? `<p class="muted">Tokens below are derived deterministically from <code>APP_SEED_32</code> because <code>BOTS</code> is unset. They remain stable across restarts. To use custom bot IDs or your own hashed tokens, set <code>BOTS</code> in <code>.env</code> and restart the app.</p>`
    : `<p class="muted">Explicit <code>BOTS</code> hashes are configured in <code>.env</code>. Derived tokens are disabled.</p>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="robots" content="noindex">
<title>bot-relay setup</title>
<style>${SHARED_STYLES}</style>
</head>
<body>
<nav>
  <span class="brand">bot-relay</span>
  <a href="/">Setup</a>
  <a href="/log">Log</a>
  <span class="ver">v${escapeHtml(opts.version)}</span>
</nav>
<h1>bot-relay setup</h1>
<p>Private MCP message relay for agents on your tailnet. Each bot authenticates with its own bearer token; the server derives the sender identity from the token.</p>

<h2>MCP endpoint</h2>
<div class="card">
  <p><strong>URL:</strong> <code>${escapeHtml(exampleUrl)}</code></p>
  <p class="muted">Transport: Streamable HTTP (<code>POST /mcp</code>). On a Tailscale tailnet, use your server's Tailscale IP (<code>http://&lt;tailscale-ip&gt;:${opts.mcpPort}/mcp</code>) with <code>Authorization: Bearer &lt;token&gt;</code>.</p>
</div>

<h2>Configured bots (${opts.bots.length})</h2>
${tokenNote}
${botCards}

<h2>Tools</h2>
<p>Connected bots receive five tools: <code>list_peers</code>, <code>post_message</code>, <code>read_messages</code>, <code>list_threads</code>, and <code>ack</code>. Inspect message history and audit entries on the <a href="/log">Log</a> page.</p>
</body>
</html>
`;
}
