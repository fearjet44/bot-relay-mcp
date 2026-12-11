import { SERVER_VERSION } from "../mcp.ts";
import { escapeHtml } from "../viewer.ts";

export const ADMIN_CSS = `:root {
  --bg: #f6f7f9;
  --card: #ffffff;
  --text: #16181d;
  --muted: #5d6472;
  --border: #dfe3ea;
  --accent: #2563eb;
  --accent-hover: #1d4ed8;
  --ok-bg: #e7f6ec;
  --ok-fg: #146c2e;
  --bad-bg: #fdecec;
  --bad-fg: #b42318;
  --warn-bg: #fef4e6;
  --warn-fg: #9a5504;
  --code-bg: #f0f2f6;
  --shadow: 0 1px 2px rgba(0, 0, 0, 0.05);
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0f1115;
    --card: #171a21;
    --text: #eceef2;
    --muted: #9aa3b2;
    --border: #2a303c;
    --accent: #3b82f6;
    --accent-hover: #60a5fa;
    --ok-bg: #102b19;
    --ok-fg: #4ade80;
    --bad-bg: #321315;
    --bad-fg: #f87171;
    --warn-bg: #31230c;
    --warn-fg: #fbbf24;
    --code-bg: #1f2430;
    --shadow: 0 1px 3px rgba(0, 0, 0, 0.4);
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font: 14px/1.45 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  background: var(--bg);
  color: var(--text);
}
.container { max-width: 1120px; margin: 0 auto; padding: 1.25rem; }
header.topbar {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: 0.75rem; margin-bottom: 1.25rem;
}
.brand { display: flex; align-items: center; gap: 0.65rem; }
.brand h1 { margin: 0; font-size: 1.35rem; letter-spacing: -0.02em; }
.version { font-size: 12px; color: var(--muted); background: var(--code-bg); padding: 2px 7px; border-radius: 999px; }
.actions { display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap; }
.card {
  background: var(--card); border: 1px solid var(--border); border-radius: 10px;
  padding: 1rem 1.15rem; margin-bottom: 1rem; box-shadow: var(--shadow);
}
.endpoints {
  display: flex; flex-direction: column; gap: 0.65rem;
}
.endpoint-item { display: flex; flex-direction: column; gap: 0.25rem; }
.endpoint-label { font-size: 12px; color: var(--muted); font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; }
.endpoint-row { display: flex; gap: 0.45rem; align-items: center; }
.endpoint-row code {
  flex: 1; min-width: 0; overflow-wrap: anywhere; word-break: break-all;
  background: var(--code-bg); padding: 6px 9px; border-radius: 6px; font-size: 12.5px;
}
.baseurl-editor {
  display: none; margin-bottom: 0.85rem; padding: 0.75rem; border-radius: 8px;
  border: 1px solid var(--border); background: var(--bg);
}
.baseurl-editor.open { display: block; }
.baseurl-row { display: flex; gap: 0.5rem; flex-wrap: wrap; align-items: center; margin-top: 0.35rem; }
.baseurl-row input { flex: 1 1 260px; min-width: 0; background: var(--card); }
nav.tabs {
  display: flex; gap: 0.35rem; border-bottom: 1px solid var(--border); margin-bottom: 1rem; overflow-x: auto;
}
nav.tabs button {
  background: transparent; border: none; border-bottom: 2px solid transparent; color: var(--muted);
  padding: 0.6rem 0.9rem; font-weight: 600; cursor: pointer; white-space: nowrap; border-radius: 0;
}
nav.tabs button.active { color: var(--accent); border-bottom-color: var(--accent); }
.panel { display: none; }
.panel.active { display: block; }
button, .btn {
  font: inherit; font-weight: 500; padding: 0.42rem 0.75rem; border-radius: 7px;
  border: 1px solid var(--border); background: var(--card); color: var(--text); cursor: pointer;
}
button:hover { border-color: var(--accent); }
button.primary { background: var(--accent); color: #fff; border-color: var(--accent); }
button.primary:hover { background: var(--accent-hover); }
button.danger { color: var(--bad-fg); border-color: var(--border); }
button.danger:hover { border-color: var(--bad-fg); background: var(--bad-bg); }
button.small { padding: 0.25rem 0.55rem; font-size: 12.5px; }
input, select {
  font: inherit; padding: 0.45rem 0.65rem; border-radius: 7px;
  border: 1px solid var(--border); background: var(--bg); color: var(--text);
}
.form-grid {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 0.65rem; align-items: end;
}
.field { display: flex; flex-direction: column; gap: 0.25rem; }
.field label { font-size: 12px; color: var(--muted); font-weight: 600; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
th, td { text-align: left; padding: 0.55rem 0.6rem; border-bottom: 1px solid var(--border); vertical-align: top; }
th { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.03em; }
.pill {
  display: inline-block; font-size: 11.5px; font-weight: 600; padding: 2px 8px;
  border-radius: 999px; background: var(--code-bg); color: var(--muted);
}
.pill.ok { background: var(--ok-bg); color: var(--ok-fg); }
.pill.bad { background: var(--bad-bg); color: var(--bad-fg); }
.pill.warn { background: var(--warn-bg); color: var(--warn-fg); }
.muted { color: var(--muted); font-size: 12.5px; }
pre.codebox {
  background: var(--code-bg); padding: 0.75rem; border-radius: 8px;
  overflow-x: auto; white-space: pre-wrap; word-break: break-all; font-size: 12.5px; margin: 0.4rem 0 0.75rem;
}
.msg-body { white-space: pre-wrap; word-break: break-word; margin: 0; font-family: inherit; max-width: 520px; }
.row-actions { display: flex; gap: 0.35rem; flex-wrap: wrap; }
.section-head { display: flex; justify-content: space-between; align-items: center; gap: 0.75rem; margin-bottom: 0.75rem; flex-wrap: wrap; }
.section-head h2 { margin: 0; font-size: 1.05rem; }
.modal-backdrop {
  position: fixed; inset: 0; background: rgba(0, 0, 0, 0.55); display: none;
  align-items: center; justify-content: center; padding: 1rem; z-index: 50;
}
.modal-backdrop.open { display: flex; }
.modal {
  background: var(--card); border: 1px solid var(--border); border-radius: 12px;
  max-width: 640px; width: 100%; max-height: 90vh; overflow-y: auto; padding: 1.25rem;
}
.modal h3 { margin: 0 0 0.5rem; }
.toast {
  position: fixed; bottom: 1rem; right: 1rem; background: var(--text); color: var(--bg);
  padding: 0.6rem 0.9rem; border-radius: 8px; font-size: 13px; display: none; z-index: 100;
}
.toast.show { display: block; }
.login-box { max-width: 380px; margin: 12vh auto; }
.err { color: var(--bad-fg); font-size: 13px; margin: 0.5rem 0; }
.warn-box {
  background: var(--warn-bg); color: var(--warn-fg); border: 1px solid var(--border);
  border-radius: 8px; padding: 0.65rem 0.8rem; font-size: 13px; margin: 0.5rem 0 0.75rem;
}
.chat-layout {
  display: grid; grid-template-columns: 300px 1fr; gap: 1rem; min-height: 520px; align-items: stretch;
}
.chat-sidebar {
  display: flex; flex-direction: column; border: 1px solid var(--border); border-radius: 8px;
  background: var(--bg); overflow: hidden;
}
.chat-scope {
  display: flex; gap: 0.35rem; padding: 0.5rem; border-bottom: 1px solid var(--border); background: var(--card);
}
.chat-scope button { flex: 1; font-size: 12.5px; padding: 0.32rem 0.5rem; }
.chat-scope button.active { background: var(--accent); color: #fff; border-color: var(--accent); }
.chat-threads { flex: 1; overflow-y: auto; max-height: 460px; }
.chat-thread-item {
  display: block; width: 100%; text-align: left; border: none; border-bottom: 1px solid var(--border);
  border-radius: 0; background: transparent; padding: 0.65rem 0.75rem; cursor: pointer;
}
.chat-thread-item:hover { background: var(--code-bg); border-color: var(--border); }
.chat-thread-item.active { background: var(--card); box-shadow: inset 3px 0 0 var(--accent); }
.chat-thread-title { font-weight: 600; font-size: 13.5px; display: flex; justify-content: space-between; gap: 0.4rem; align-items: center; }
.chat-thread-meta { font-size: 12px; color: var(--muted); margin-top: 0.2rem; display: flex; justify-content: space-between; gap: 0.4rem; }
.chat-main {
  display: flex; flex-direction: column; border: 1px solid var(--border); border-radius: 8px;
  background: var(--bg); min-height: 520px; overflow: hidden;
}
.chat-conv-head {
  padding: 0.75rem 0.9rem; border-bottom: 1px solid var(--border); background: var(--card);
  display: flex; justify-content: space-between; align-items: flex-start; gap: 0.5rem; flex-wrap: wrap;
}
.chat-messages {
  flex: 1; overflow-y: auto; padding: 0.85rem; display: flex; flex-direction: column; gap: 0.65rem; max-height: 380px;
}
.chat-bubble {
  max-width: 82%; border: 1px solid var(--border); border-radius: 10px; padding: 0.6rem 0.75rem;
  background: var(--card); align-self: flex-start;
}
.chat-bubble.out {
  align-self: flex-end; border-color: var(--accent);
}
.chat-bubble.sys {
  align-self: center; max-width: 92%; background: var(--warn-bg); color: var(--warn-fg);
}
.chat-bubble-head {
  display: flex; gap: 0.5rem; justify-content: space-between; align-items: center; font-size: 12px;
  color: var(--muted); margin-bottom: 0.3rem; flex-wrap: wrap;
}
.chat-bubble-receipts {
  display: flex; gap: 0.25rem; flex-wrap: wrap; margin-top: 0.4rem;
}
.chat-composer {
  display: flex; gap: 0.5rem; padding: 0.65rem; border-top: 1px solid var(--border); background: var(--card); align-items: flex-end;
}
.chat-composer textarea {
  flex: 1; font: inherit; padding: 0.45rem 0.65rem; border-radius: 7px; border: 1px solid var(--border);
  background: var(--bg); color: var(--text); min-height: 54px; max-height: 160px; resize: vertical;
}
.chat-check-list {
  display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 0.4rem;
  max-height: 180px; overflow-y: auto; padding: 0.5rem; border: 1px solid var(--border); border-radius: 7px; background: var(--bg);
}
@media (max-width: 760px) {
  .chat-layout { grid-template-columns: 1fr; }
  .chat-threads { max-height: 220px; }
}
`;

export const ADMIN_JS = `(() => {
  const $ = (id) => document.getElementById(id);
  let state = null;
  let activeTab = "bots";
  let chatState = {
    me: null,
    scope: "mine",
    threads: [],
    activeThreadId: null,
    activeThread: null,
    messages: [],
    approvals: [],
    authError: null,
    sending: false,
  };
  let chatEventSource = null;
  let chatStreamSeatId = null;

  function toast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove("show"), 2600);
  }

  async function copyText(text, label) {
    try {
      await navigator.clipboard.writeText(text);
      toast((label || "Copied") + " copied");
    } catch {
      toast("Copy failed — select and copy manually");
    }
  }

  async function api(path, opts = {}) {
    const headers = Object.assign({ "X-Requested-With": "botcomms-ui" }, opts.headers || {});
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(path, Object.assign({}, opts, { headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined }));
    if (res.status === 401) {
      window.location.href = "/login";
      throw new Error("Unauthorized");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || "Request failed (" + res.status + ")");
    return data;
  }

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (k === "class") node.className = v;
        else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
        else if (v !== null && v !== undefined) node.setAttribute(k, String(v));
      }
    }
    for (const c of children) {
      if (c === null || c === undefined) continue;
      node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    }
    return node;
  }

  function fmtTime(iso) {
    if (!iso) return "—";
    try {
      return new Date(iso).toLocaleString();
    } catch {
      return iso;
    }
  }

  function openModal(title, contentNodes) {
    $("modal-title").textContent = title;
    const body = $("modal-body");
    body.replaceChildren(...contentNodes);
    $("modal-backdrop").classList.add("open");
  }

  function closeModal() {
    $("modal-backdrop").classList.remove("open");
  }

  $("modal-close").addEventListener("click", closeModal);
  $("modal-backdrop").addEventListener("click", (e) => {
    if (e.target === $("modal-backdrop")) closeModal();
  });

  function showSecretModal(title, intro, blocks, warning) {
    const nodes = [el("p", { class: "muted" }, intro)];
    if (warning) {
      nodes.push(el("div", { class: "warn-box" }, warning));
    }
    for (const b of blocks) {
      nodes.push(
        el(
          "div",
          { class: "section-head" },
          el("strong", null, b.label),
          el("button", { class: "small", type: "button", onclick: () => copyText(b.value, b.label) }, "Copy"),
        ),
        el("pre", { class: "codebox" }, b.value),
      );
    }
    openModal(title, nodes);
  }

  function openWebhookModal(bot) {
    const urlInput = el("input", { type: "url", placeholder: "http://my-bot.tailnet.ts.net:9090/hook", value: bot.webhook.url || "", style: "width:100%" });
    const secretInput = el("input", { type: "text", placeholder: bot.webhook.has_secret ? "Leave blank to keep existing secret" : "Optional shared secret", style: "width:100%" });
    const enabledCheck = el("input", { type: "checkbox" });
    enabledCheck.checked = bot.webhook.url ? bot.webhook.enabled : true;
    const clearSecretCheck = el("input", { type: "checkbox" });
    const errEl = el("div", { class: "err" });

    const form = el(
      "form",
      {
        onsubmit: async (e) => {
          e.preventDefault();
          errEl.textContent = "";
          const rawUrl = urlInput.value.trim();
          const body = { url: rawUrl || null, enabled: enabledCheck.checked };
          if (clearSecretCheck.checked) body.secret = null;
          else if (secretInput.value.trim()) body.secret = secretInput.value.trim();
          try {
            await api("/api/admin/bots/" + encodeURIComponent(bot.id) + "/webhook", { method: "PUT", body });
            closeModal();
            toast("Webhook updated for " + bot.id);
            await refresh();
          } catch (err) {
            errEl.textContent = err.message;
          }
        },
      },
      el("div", { class: "field", style: "margin-bottom:0.75rem" }, el("label", null, "Webhook URL (leave empty to remove)"), urlInput),
      el("div", { class: "field", style: "margin-bottom:0.75rem" }, el("label", null, "Webhook Secret (HMAC-SHA256 + Bearer)"), secretInput),
      el("label", { style: "display:flex;gap:0.4rem;align-items:center;margin-bottom:0.5rem" }, enabledCheck, "Enabled"),
      bot.webhook.has_secret
        ? el("label", { style: "display:flex;gap:0.4rem;align-items:center;margin-bottom:0.75rem" }, clearSecretCheck, "Clear existing secret")
        : null,
      errEl,
      el("div", { class: "row-actions" }, el("button", { class: "primary", type: "submit" }, "Save Webhook")),
    );
    openModal("Webhook for " + bot.id, [form]);
  }

  function openAddBotModal() {
    const idInput = el("input", { type: "text", required: "true", placeholder: "e.g. mac-mini-bot", pattern: "[a-z0-9][a-z0-9-]{0,62}", style: "width:100%" });
    const nameInput = el("input", { type: "text", placeholder: "Optional friendly name", style: "width:100%" });
    const urlInput = el("input", { type: "url", placeholder: "Optional webhook URL (http:// LAN/Tailnet or https://)", style: "width:100%" });
    const errEl = el("div", { class: "err" });
    const form = el(
      "form",
      {
        onsubmit: async (e) => {
          e.preventDefault();
          errEl.textContent = "";
          try {
            const res = await api("/api/admin/bots", {
              method: "POST",
              body: {
                id: idInput.value.trim(),
                display_name: nameInput.value.trim() || undefined,
                webhook_url: urlInput.value.trim() || undefined,
              },
            });
            const blocks = [
              { label: "Bearer Token (shown once)", value: res.token },
              {
                label: "MCP Connector JSON",
                value: JSON.stringify({ url: state.server.mcp_url, headers: { Authorization: "Bearer " + res.token } }, null, 2),
              },
            ];
            if (res.webhook && res.webhook.secret) {
              blocks.push({ label: "Webhook Secret", value: res.webhook.secret });
            }
            showSecretModal(
              "Bot created: " + res.bot_id,
              "Copy this bearer token now. It is stored only as a SHA-256 hash and cannot be shown again.",
              blocks,
              res.inherited_history ? res.history_warning : undefined,
            );
            await refresh();
          } catch (err) {
            errEl.textContent = err.message;
          }
        },
      },
      el("div", { class: "field", style: "margin-bottom:0.75rem" }, el("label", null, "Bot ID (lowercase, digits, dashes)"), idInput),
      el("div", { class: "field", style: "margin-bottom:0.75rem" }, el("label", null, "Display Name (optional)"), nameInput),
      el("div", { class: "field", style: "margin-bottom:0.75rem" }, el("label", null, "Webhook URL (optional)"), urlInput),
      errEl,
      el("div", { class: "row-actions" }, el("button", { class: "primary", type: "submit" }, "Create Bot")),
    );
    openModal("Add Bot Manually", [form]);
  }

  function openRecoveryCodesModal(bot) {
    const countInput = el("input", { type: "number", min: "1", max: "20", value: "5", style: "width:100%" });
    const replaceCheck = el("input", { type: "checkbox" });
    replaceCheck.checked = true;
    const errEl = el("div", { class: "err" });
    const buttons = [el("button", { class: "primary", type: "submit" }, "Generate Codes")];
    if (bot.recovery_codes_remaining > 0) {
      buttons.push(
        el("button", {
          class: "danger",
          type: "button",
          onclick: async () => {
            if (!confirm("Revoke all unused recovery codes for " + bot.id + "?")) return;
            errEl.textContent = "";
            try {
              const res = await api("/api/admin/bots/" + encodeURIComponent(bot.id) + "/recovery-codes", { method: "DELETE" });
              closeModal();
              toast("Revoked " + res.revoked_count + " unused recovery code(s)");
              await refresh();
            } catch (err) {
              errEl.textContent = err.message;
            }
          },
        }, "Revoke All Unused"),
      );
    }

    const form = el(
      "form",
      {
        onsubmit: async (e) => {
          e.preventDefault();
          errEl.textContent = "";
          try {
            const res = await api("/api/admin/bots/" + encodeURIComponent(bot.id) + "/recovery-codes", {
              method: "POST",
              body: {
                count: Number(countInput.value) || 5,
                replace_existing: replaceCheck.checked,
              },
            });
            showSecretModal(
              "Recovery Codes: " + bot.id,
              "Save these single-use recovery codes in your password manager (e.g. Bitwarden) now. They are shown only once and stored only as SHA-256 hashes. Each code mints a new token for " + bot.id + " only.",
              [
                { label: "Recovery Codes (shown once)", value: res.codes.join("\\n") },
                { label: "Recovery curl Example", value: res.curl_example },
              ],
            );
            await refresh();
          } catch (err) {
            errEl.textContent = err.message;
          }
        },
      },
      el("p", { class: "muted" }, "Unused recovery codes remaining for " + bot.id + ": " + bot.recovery_codes_remaining),
      el("div", { class: "field", style: "margin-bottom:0.75rem" }, el("label", null, "Number of codes (1–20)"), countInput),
      el("label", { style: "display:flex;gap:0.4rem;align-items:center;margin-bottom:0.75rem" }, replaceCheck, "Replace existing unused codes"),
      errEl,
      el("div", { class: "row-actions" }, ...buttons),
    );
    openModal("Recovery Codes for " + bot.id, [form]);
  }

  function openDeleteBotModal(bot) {
    const errEl = el("div", { class: "err" });
    const unreadText = bot.unread_count > 0
      ? bot.unread_count + " unread message(s) will be bounced back to their senders."
      : "No unread messages are pending for this bot.";
    const form = el(
      "form",
      {
        onsubmit: async (e) => {
          e.preventDefault();
          errEl.textContent = "";
          try {
            const res = await api("/api/admin/bots/" + encodeURIComponent(bot.id), { method: "DELETE" });
            closeModal();
            toast("Deleted " + bot.id + (res.unread_bounced ? " (bounced " + res.unread_bounced + " unread)" : ""));
            await refresh();
          } catch (err) {
            errEl.textContent = err.message;
          }
        },
      },
      el(
        "p",
        null,
        "Deleting ",
        el("strong", null, bot.id),
        " removes it from the bot directory, revokes all bearer tokens and recovery codes, drops its webhook settings, disconnects active SSE streams, and stops future deliveries. " + unreadText,
      ),
      el(
        "div",
        { class: "warn-box" },
        'Historical threads, messages, and append-only audit entries are preserved. If you re-register "' +
          bot.id +
          '" later, the new bot will inherit visibility into that old history.',
      ),
      errEl,
      el(
        "div",
        { class: "row-actions" },
        el("button", { class: "danger", type: "submit" }, "Delete Bot"),
        el("button", { type: "button", onclick: closeModal }, "Cancel"),
      ),
    );
    openModal("Delete Bot: " + bot.id, [form]);
  }

  function renderEndpoints(srv) {
    $("version-badge").textContent = "v" + srv.version;
    $("logout-btn").style.display = (srv.auth_method === "gateway" || srv.auth_method === "cf-access") ? "none" : "";
    const badge = $("baseurl-badge");
    if (srv.public_url_source === "db") {
      badge.className = "pill ok";
      badge.textContent = "Custom URL";
    } else if (srv.public_url_source === "env") {
      badge.className = "pill";
      badge.textContent = "From env";
    } else {
      badge.className = "pill";
      badge.textContent = "Auto-detected";
    }
    $("edit-baseurl-btn").textContent = srv.public_url_override ? "Edit Base URL" : "Set Base URL";
    $("reset-baseurl-btn").style.display = srv.public_url_override ? "" : "none";
    const defaultHint = srv.default_public_url ? " Default when cleared: " + srv.default_public_url + "." : "";
    $("baseurl-hint").textContent =
      "Saved in SQLite so it survives restarts and MODC updates. Used in snippets below and returned by POST /register and GET /me." +
      defaultHint;
    if (!$("baseurl-form").classList.contains("open")) {
      $("baseurl-input").value = srv.public_url_override || srv.public_url || "";
    }
    const wrap = $("endpoints");
    const items = [
      ["MCP Endpoint", srv.mcp_url],
      ["SSE Push Stream", srv.events_url],
      ["Self-Register Endpoint", srv.register_url],
      ["Recovery Endpoint", srv.recover_url],
    ];
    wrap.replaceChildren(
      ...items.map(([label, url]) =>
        el(
          "div",
          { class: "endpoint-item" },
          el("span", { class: "endpoint-label" }, label),
          el(
            "div",
            { class: "endpoint-row" },
            el("code", { title: url }, url),
            el("button", { class: "small", type: "button", onclick: () => copyText(url, label) }, "Copy"),
          ),
        ),
      ),
    );
  }

  function renderBots() {
    const tbody = $("bots-body");
    if (!state.bots.length) {
      tbody.replaceChildren(el("tr", null, el("td", { colspan: "6", class: "muted" }, "No bots registered yet. Create an invite code or add a bot manually.")));
      return;
    }
    tbody.replaceChildren(
      ...state.bots.map((b) => {
        const sseCount = state.sse_connections[b.id] || 0;
        const statusPill = el("span", { class: "pill " + (b.status === "active" ? "ok" : "bad") }, b.status);
        const ssePill = sseCount > 0 ? el("span", { class: "pill ok" }, "SSE live (" + sseCount + ")") : el("span", { class: "muted" }, "—");
        const whParts = [];
        if (!b.webhook.registered) {
          whParts.push(
            el("div", null, el("span", { class: "pill warn" }, "No webhook")),
            el("div", { class: "muted" }, "Not registered · no push wake-up"),
          );
        } else {
          let whBadge;
          if (!b.webhook.enabled) whBadge = el("span", { class: "pill warn" }, "Paused");
          else if (b.webhook.consecutive_failures > 0) whBadge = el("span", { class: "pill bad" }, "Failing (" + b.webhook.consecutive_failures + ")");
          else if (b.webhook.last_status) whBadge = el("span", { class: "pill ok" }, "Healthy");
          else whBadge = el("span", { class: "pill" }, "Registered");
          whParts.push(
            el("div", { style: "display:flex;gap:0.4rem;align-items:center;flex-wrap:wrap" }, whBadge, el("span", { class: "muted" }, b.webhook.source)),
            el("div", null, el("code", null, b.webhook.url)),
            el("div", { class: "muted" }, "Last: " + (b.webhook.last_status || "none") + " · At: " + fmtTime(b.webhook.last_at)),
            el("div", { class: "muted" }, "Consecutive failures: " + b.webhook.consecutive_failures),
          );
        }

        const actions = [];
        if (b.status === "active") {
          actions.push(el("button", { class: "small", type: "button", onclick: () => openWebhookModal(b) }, "Webhook"));
          if (b.webhook.url && b.webhook.enabled) {
            actions.push(
              el("button", {
                class: "small",
                type: "button",
                onclick: async () => {
                  try {
                    const res = await api("/api/admin/bots/" + encodeURIComponent(b.id) + "/webhook/test", { method: "POST" });
                    toast((res.ok ? "Test OK: " : "Test failed: ") + res.detail + " (" + res.durationMs + "ms)");
                    await refresh();
                  } catch (err) {
                    toast(err.message);
                  }
                },
              }, "Test"),
            );
          }
        }
        if (b.source === "db") {
          if (b.status === "active") {
            actions.push(
              el("button", {
                class: "small",
                type: "button",
                onclick: async () => {
                  if (!confirm("Generate a new bearer token for " + b.id + " and revoke previous tokens?")) return;
                  try {
                    const res = await api("/api/admin/bots/" + encodeURIComponent(b.id) + "/rotate-token", { method: "POST", body: { revoke_others: true } });
                    showSecretModal("Rotated token: " + b.id, "Previous tokens were revoked. Update the bot with this new token:", [{ label: "New Bearer Token", value: res.token }]);
                    await refresh();
                  } catch (err) {
                    toast(err.message);
                  }
                },
              }, "Rotate"),
            );
            actions.push(
              el("button", {
                class: "small",
                type: "button",
                onclick: () => openRecoveryCodesModal(b),
              }, "Recovery Codes"),
            );
            actions.push(
              el("button", {
                class: "small danger",
                type: "button",
                onclick: async () => {
                  if (!confirm("Revoke " + b.id + "? All its tokens and SSE streams will be terminated.")) return;
                  try {
                    await api("/api/admin/bots/" + encodeURIComponent(b.id) + "/revoke", { method: "POST" });
                    toast("Revoked " + b.id);
                    await refresh();
                  } catch (err) {
                    toast(err.message);
                  }
                },
              }, "Revoke"),
            );
          } else {
            actions.push(
              el("button", {
                class: "small primary",
                type: "button",
                onclick: async () => {
                  try {
                    const res = await api("/api/admin/bots/" + encodeURIComponent(b.id) + "/restore", { method: "POST" });
                    showSecretModal("Restored bot: " + b.id, "Bot is active again with a fresh bearer token:", [{ label: "New Bearer Token", value: res.token }]);
                    await refresh();
                  } catch (err) {
                    toast(err.message);
                  }
                },
              }, "Restore"),
            );
          }
          actions.push(
            el("button", {
              class: "small danger",
              type: "button",
              onclick: () => openDeleteBotModal(b),
            }, "Delete"),
          );
        }

        return el(
          "tr",
          null,
          el(
            "td",
            null,
            el("strong", null, b.id),
            b.display_name ? el("div", { class: "muted" }, b.display_name) : null,
            el(
              "div",
              { class: "muted" },
              b.source + " · " + b.active_tokens + " token(s)" + (b.source === "db" ? " · " + b.recovery_codes_remaining + " recovery code(s)" : ""),
            ),
          ),
          el("td", null, statusPill, el("div", { class: "muted" }, "Seen: " + fmtTime(b.last_seen_at))),
          el("td", null, ssePill),
          el("td", null, ...whParts),
          el("td", null, String(b.unread_count)),
          el("td", null, el("div", { class: "row-actions" }, ...actions)),
        );
      }),
    );
  }

  function renderInvites() {
    const tbody = $("invites-body");
    if (!state.invites.length) {
      tbody.replaceChildren(el("tr", null, el("td", { colspan: "6", class: "muted" }, "No invite codes created yet.")));
      return;
    }
    tbody.replaceChildren(
      ...state.invites.map((inv) => {
        const cls = inv.status === "active" ? "ok" : inv.status === "exhausted" ? "warn" : "bad";
        return el(
          "tr",
          null,
          el("td", null, el("code", null, inv.code_prefix + "…"), inv.label ? el("div", { class: "muted" }, inv.label) : null),
          el("td", null, inv.bot_id ? el("code", null, inv.bot_id) : el("span", { class: "muted" }, "Any bot ID")),
          el("td", null, inv.uses + " / " + inv.max_uses),
          el("td", null, inv.expires_at ? fmtTime(inv.expires_at) : "Never"),
          el("td", null, el("span", { class: "pill " + cls }, inv.status)),
          el(
            "td",
            null,
            inv.status === "active"
              ? el("button", {
                  class: "small danger",
                  type: "button",
                  onclick: async () => {
                    try {
                      await api("/api/admin/invites/" + encodeURIComponent(inv.id), { method: "DELETE" });
                      toast("Invite revoked");
                      await refresh();
                    } catch (err) {
                      toast(err.message);
                    }
                  },
                }, "Revoke")
              : el("span", { class: "muted" }, "—"),
          ),
        );
      }),
    );
  }

  function receiptStatus(r) {
    return r.bounced_at ? "bounced" : r.acked_at ? "acked" : r.read_at ? "read" : r.delivered_at ? "delivered" : "unread";
  }

  function receiptClass(r) {
    return r.bounced_at ? "bad" : r.acked_at ? "ok" : r.read_at ? "warn" : "";
  }

  function fmtReceiptTip(r) {
    const parts = [];
    if (r.delivered_at) parts.push("Delivered: " + fmtTime(r.delivered_at));
    if (r.read_at) parts.push("Read: " + fmtTime(r.read_at));
    if (r.acked_at) parts.push("Acked: " + fmtTime(r.acked_at));
    if (r.bounced_at) parts.push("Bounced: " + fmtTime(r.bounced_at));
    return parts.join(" · ") || "Not delivered yet";
  }

  function renderReceiptPill(r, labelPrefix) {
    const st = receiptStatus(r);
    return el("span", { class: "pill " + receiptClass(r), title: fmtReceiptTip(r) }, (labelPrefix ? labelPrefix + ": " : "") + st);
  }

  function renderAttachmentRow(attachments, basePath) {
    if (!attachments || !attachments.length) return null;
    return el(
      "div",
      { style: "display:flex;gap:0.3rem;flex-wrap:wrap;margin-top:0.35rem" },
      ...attachments.map((a) =>
        a.expired
          ? el("span", { class: "pill muted", title: "Expired " + fmtTime(a.expires_at) }, "📎 " + a.filename + " (" + a.size_bytes + " B · expired)")
          : el(
              "a",
              {
                class: "pill",
                href: basePath + encodeURIComponent(a.attachment_id),
                target: "_blank",
                rel: "noopener",
                title: a.content_type + " · sha256:" + a.sha256.slice(0, 12) + " · expires " + fmtTime(a.expires_at),
              },
              "📎 " + a.filename + " (" + a.size_bytes + " B)",
            ),
      ),
    );
  }

  function renderMessages() {
    const tbody = $("messages-body");
    if (!state.messages.length) {
      tbody.replaceChildren(el("tr", null, el("td", { colspan: "5", class: "muted" }, "No messages yet.")));
      return;
    }
    tbody.replaceChildren(
      ...state.messages.map((m) =>
        el(
          "tr",
          null,
          el("td", null, el("code", null, fmtTime(m.created_at))),
          el("td", null, m.from + " → " + m.to),
          el("td", null, el("code", null, m.thread_id), el("div", { class: "muted" }, m.message_id)),
          el(
            "td",
            null,
            m.verified_human
              ? el("div", { style: "margin-bottom:0.25rem" }, el("span", { class: "pill ok", title: m.verified_human.via + ": " + m.verified_human.identity + " at " + m.verified_human.at }, "✓ verified human (" + m.verified_human.identity + ")"))
              : null,
            m.approval
              ? el("div", { style: "margin-bottom:0.25rem" }, el("span", { class: "pill ok" }, "approved " + m.approval.target_message_id + (m.approval.request_id ? " · " + m.approval.request_id : "")))
              : null,
            m.subject ? el("div", null, el("strong", null, m.subject)) : null,
            el("pre", { class: "msg-body" }, m.body.length > 1000 ? m.body.slice(0, 1000) + "… [truncated]" : m.body),
            renderAttachmentRow(m.attachments, "/api/admin/attachments/"),
          ),
          el(
            "td",
            null,
            m.receipts && m.receipts.length > 1
              ? el(
                  "div",
                  { style: "display:flex;gap:0.3rem;flex-wrap:wrap" },
                  ...m.receipts.map((r) => renderReceiptPill(r, r.bot_id)),
                )
              : renderReceiptPill(m, ""),
          ),
        ),
      ),
    );
  }

  function renderAudit() {
    const tbody = $("audit-body");
    if (!state.audit.length) {
      tbody.replaceChildren(el("tr", null, el("td", { colspan: "6", class: "muted" }, "No audit entries yet.")));
      return;
    }
    tbody.replaceChildren(
      ...state.audit.map((a) => {
        const good = a.status === "ok" || a.status === "delivered";
        return el(
          "tr",
          null,
          el("td", null, String(a.id)),
          el("td", null, el("code", null, fmtTime(a.ts))),
          el("td", null, a.bot_id || "—"),
          el("td", null, a.tool),
          el("td", null, el("span", { class: "pill " + (good ? "ok" : "bad") }, a.status + (a.detail ? " (" + a.detail + ")" : ""))),
          el("td", null, el("code", null, a.message_ids.join(", "))),
        );
      }),
    );
  }

  async function chatApi(path, opts = {}) {
    const headers = Object.assign({ "X-Requested-With": "botcomms-ui" }, opts.headers || {});
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(path, Object.assign({}, opts, { headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined }));
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 || res.status === 403) {
      const err = new Error(data.message || data.error || "Chat authentication required (" + res.status + ")");
      err.authStatus = res.status;
      err.code = data.error;
      throw err;
    }
    if (!res.ok) throw new Error(data.message || data.error || "Request failed (" + res.status + ")");
    return data;
  }

  function updateChatUnreadBadge(count) {
    const badge = $("chat-unread-badge");
    if (!badge) return;
    if (count > 0) {
      badge.textContent = String(count);
      badge.style.display = "";
    } else {
      badge.textContent = "";
      badge.style.display = "none";
    }
  }

  function disconnectChatEvents() {
    if (chatEventSource) {
      chatEventSource.close();
      chatEventSource = null;
      chatStreamSeatId = null;
    }
  }

  function connectChatEvents(seatId) {
    if (!seatId || chatState.authError) {
      disconnectChatEvents();
      return;
    }
    if (chatEventSource && chatStreamSeatId === seatId) return;
    disconnectChatEvents();
    chatStreamSeatId = seatId;
    const es = new EventSource("/api/chat/events");
    chatEventSource = es;
    es.addEventListener("ready", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        updateChatUnreadBadge(d.unread_count || 0);
      } catch {
        // Ignore parse error.
      }
    });
    es.addEventListener("message", async () => {
      try {
        await refreshChatThreads();
        if (chatState.activeThreadId) {
          await openChatThread(chatState.activeThreadId, false);
        }
      } catch {
        // Ignore transient refresh failure; user can hit Refresh.
      }
    });
  }

  function openHumanSeatModal() {
    const current = (state && state.human_seat) || (chatState.me && chatState.me.seat);
    const idInput = el("input", {
      type: "text",
      placeholder: "e.g. justin (leave blank to disable)",
      pattern: "[a-z0-9][a-z0-9-]{0,62}",
      value: current ? current.id : "",
      style: "width:100%",
    });
    const nameInput = el("input", {
      type: "text",
      placeholder: "Optional display name (e.g. Justin)",
      value: current && current.display_name ? current.display_name : "",
      style: "width:100%",
    });
    const errEl = el("div", { class: "err" });
    const form = el(
      "form",
      {
        onsubmit: async (e) => {
          e.preventDefault();
          errEl.textContent = "";
          try {
            const rawId = idInput.value.trim();
            await api("/api/admin/settings/human-seat", {
              method: "PUT",
              body: {
                id: rawId || null,
                display_name: nameInput.value.trim() || null,
              },
            });
            closeModal();
            toast(rawId ? "Human seat set to " + rawId : "Human seat disabled");
            await refresh();
          } catch (err) {
            errEl.textContent = err.message;
          }
        },
      },
      el("p", { class: "muted" }, "Reserve a participant ID for the human web chat on the Admin port. Bots cannot register or authenticate with this ID."),
      el("div", { class: "field", style: "margin-bottom:0.75rem" }, el("label", null, "Human Seat ID (lowercase, digits, dashes)"), idInput),
      el("div", { class: "field", style: "margin-bottom:0.75rem" }, el("label", null, "Display Name (optional)"), nameInput),
      errEl,
      el("div", { class: "row-actions" }, el("button", { class: "primary", type: "submit" }, "Save Human Seat")),
    );
    openModal("Human Seat Configuration", [form]);
  }

  function openNewChatModal() {
    const me = chatState.me;
    if (!me || !me.enabled) return;
    const peers = me.peers || [];
    const checkboxes = peers.map((p) => {
      const cb = el("input", { type: "checkbox", value: p });
      return { id: p, cb, label: el("label", { style: "display:flex;gap:0.4rem;align-items:center;font-size:13px" }, cb, el("code", null, p)) };
    });
    const subjectInput = el("input", { type: "text", placeholder: "Optional subject (e.g. Daily sync)", style: "width:100%" });
    const bodyInput = el("textarea", {
      required: "true",
      placeholder: "Write your message to the selected bot(s)…",
      style: "width:100%;min-height:90px;font:inherit;padding:0.45rem 0.65rem;border-radius:7px;border:1px solid var(--border);background:var(--bg);color:var(--text)",
    });
    const errEl = el("div", { class: "err" });
    const form = el(
      "form",
      {
        onsubmit: async (e) => {
          e.preventDefault();
          errEl.textContent = "";
          const selected = checkboxes.filter((item) => item.cb.checked).map((item) => item.id);
          if (!selected.length) {
            errEl.textContent = "Select at least one bot recipient.";
            return;
          }
          const body = bodyInput.value;
          if (!body.length) {
            errEl.textContent = "Message body cannot be empty.";
            return;
          }
          try {
            const res = await chatApi("/api/chat/messages", {
              method: "POST",
              body: {
                to: selected.length === 1 ? selected[0] : selected,
                subject: subjectInput.value.trim() || undefined,
                body,
              },
            });
            closeModal();
            toast("Started chat with " + res.recipients.join(", "));
            chatState.scope = "mine";
            await refreshChatThreads();
            await openChatThread(res.thread_id, true);
          } catch (err) {
            errEl.textContent = err.message;
          }
        },
      },
      el(
        "div",
        { class: "field", style: "margin-bottom:0.75rem" },
        el("label", null, "Recipients (select 1 for 1:1 or 2+ for a group thread)"),
        checkboxes.length
          ? el("div", { class: "chat-check-list" }, ...checkboxes.map((c) => c.label))
          : el("div", { class: "muted" }, "No active bots available yet."),
      ),
      el("div", { class: "field", style: "margin-bottom:0.75rem" }, el("label", null, "Subject (optional)"), subjectInput),
      el("div", { class: "field", style: "margin-bottom:0.75rem" }, el("label", null, "Message"), bodyInput),
      errEl,
      el("div", { class: "row-actions" }, el("button", { class: "primary", type: "submit", disabled: peers.length ? null : "true" }, "Send Message")),
    );
    openModal("New Chat (" + me.seat.id + ")", [form]);
  }

  async function refreshChatThreads() {
    const data = await chatApi("/api/chat/threads?scope=" + encodeURIComponent(chatState.scope));
    chatState.threads = data.threads || [];
    if (chatState.scope === "mine") {
      const totalUnread = chatState.threads.reduce((sum, t) => sum + (t.unread_count || 0), 0);
      updateChatUnreadBadge(totalUnread);
    }
    renderChatThreads();
  }

  async function openChatThread(threadId, markRead = true) {
    if (!threadId) return;
    chatState.activeThreadId = threadId;
    renderChatThreads();
    const data = await chatApi(
      "/api/chat/threads/" + encodeURIComponent(threadId) + "/messages?limit=100&mark_read=" + (markRead ? "true" : "false"),
    );
    chatState.activeThread = data.thread;
    chatState.messages = data.messages || [];
    chatState.approvals = data.approvals || [];
    if (data.marked_read > 0) {
      await refreshChatThreads();
    }
    renderChatConversation();
  }

  function openApproveModal(msg) {
    const reqInput = el("input", { type: "text", placeholder: "Optional request ID (e.g. deploy-42)", maxlength: "128", style: "width:100%" });
    const noteInput = el("input", { type: "text", placeholder: "Optional approval note (e.g. Go ahead)", style: "width:100%" });
    const errEl = el("div", { class: "err" });
    const form = el(
      "form",
      {
        onsubmit: async (e) => {
          e.preventDefault();
          errEl.textContent = "";
          try {
            const res = await chatApi("/api/chat/approve", {
              method: "POST",
              body: {
                message_id: msg.message_id,
                request_id: reqInput.value.trim() || undefined,
                note: noteInput.value.trim() || undefined,
              },
            });
            closeModal();
            toast("Approved " + msg.message_id);
            await refreshChatThreads();
            await openChatThread(res.thread_id, true);
          } catch (err) {
            errEl.textContent = err.message;
          }
        },
      },
      el("p", { class: "muted" }, "Send a server-stamped verified human approval linked to message " + msg.message_id + " from " + msg.from + "."),
      el("div", { class: "warn-box" }, "BotComms approvals are intended for normal requests only. Big asks (money, sending as you, deletes) should still be confirmed in the bot's own chat."),
      el("div", { class: "field", style: "margin-bottom:0.75rem" }, el("label", null, "Request ID (optional)"), reqInput),
      el("div", { class: "field", style: "margin-bottom:0.75rem" }, el("label", null, "Approval Note (optional)"), noteInput),
      errEl,
      el(
        "div",
        { class: "row-actions" },
        el("button", { class: "primary", type: "submit" }, "Send Verified Approval"),
        el("button", { type: "button", onclick: closeModal }, "Cancel"),
      ),
    );
    openModal("Approve Request", [form]);
  }

  function renderChatThreads() {
    const listEl = $("chat-thread-list");
    if (!listEl) return;
    if (!chatState.threads.length) {
      listEl.replaceChildren(
        el("div", { class: "muted", style: "padding:0.85rem" }, chatState.scope === "mine" ? "No threads yet. Click + New Chat to start one." : "No threads in relay yet."),
      );
      return;
    }
    const seatId = chatState.me && chatState.me.seat ? chatState.me.seat.id : "";
    listEl.replaceChildren(
      ...chatState.threads.map((t) => {
        const others = (t.participants || []).filter((p) => p !== seatId);
        const label = t.subject || (others.length ? others.join(", ") : t.participants.join(", "));
        const badges = [];
        if (t.unread_count > 0) badges.push(el("span", { class: "pill warn" }, String(t.unread_count)));
        if (!t.is_participant) badges.push(el("span", { class: "pill" }, "bot thread"));
        return el(
          "button",
          {
            type: "button",
            class: "chat-thread-item" + (t.thread_id === chatState.activeThreadId ? " active" : ""),
            onclick: () => openChatThread(t.thread_id, true).catch((err) => toast(err.message)),
          },
          el("div", { class: "chat-thread-title" }, el("span", null, label), el("span", { style: "display:flex;gap:0.25rem" }, ...badges)),
          el(
            "div",
            { class: "chat-thread-meta" },
            el("span", null, (t.participants || []).join(", ")),
            el("span", null, String(t.message_count) + " msg"),
          ),
        );
      }),
    );
  }

  function renderChatConversation() {
    const mainEl = $("chat-main");
    if (!mainEl) return;
    const t = chatState.activeThread;
    if (!t) {
      mainEl.replaceChildren(el("div", { class: "muted", style: "padding:1.25rem" }, "Select a thread on the left or start a new chat."));
      return;
    }
    const seatId = chatState.me && chatState.me.seat ? chatState.me.seat.id : "";
    const isCfVerified = Boolean(chatState.me && chatState.me.auth && chatState.me.auth.via === "cloudflare-access");
    const approvalsByTarget = new Map();
    for (const a of chatState.approvals || []) {
      const list = approvalsByTarget.get(a.target_message_id) || [];
      list.push(a);
      approvalsByTarget.set(a.target_message_id, list);
    }
    const msgContainer = el("div", { class: "chat-messages" });
    if (!chatState.messages.length) {
      msgContainer.appendChild(el("div", { class: "muted" }, "No messages in this thread yet."));
    } else {
      for (const m of chatState.messages) {
        const isOut = m.from === seatId;
        const isSys = m.from === "relay";
        const targetApprovals = approvalsByTarget.get(m.message_id) || [];
        const headBadges = [];
        if (m.verified_human) {
          headBadges.push(
            el(
              "span",
              {
                class: "pill ok",
                title: "Verified via " + m.verified_human.via + ": " + m.verified_human.identity + " at " + m.verified_human.at,
              },
              "✓ Verified Human",
            ),
          );
        }
        if (m.approval) {
          headBadges.push(
            el(
              "span",
              { class: "pill ok" },
              "Approved " + m.approval.target_message_id + (m.approval.request_id ? " · " + m.approval.request_id : ""),
            ),
          );
        }
        const rcpts = (m.receipts || []).map((r) => renderReceiptPill(r, r.bot_id));
        const actionRow = [];
        if (!isOut && !isSys) {
          if (targetApprovals.length > 0) {
            actionRow.push(el("span", { class: "pill ok" }, "✓ Approved (" + targetApprovals.length + ")"));
          }
          if (isCfVerified) {
            actionRow.push(
              el("button", { class: "small", type: "button", onclick: () => openApproveModal(m) }, "Approve"),
            );
          }
        }
        const bubble = el(
          "div",
          { class: "chat-bubble" + (isOut ? " out" : "") + (isSys ? " sys" : "") },
          el(
            "div",
            { class: "chat-bubble-head" },
            el("span", { style: "display:flex;gap:0.35rem;align-items:center;flex-wrap:wrap" }, el("strong", null, m.from + " → " + m.to), ...headBadges),
            el("span", null, fmtTime(m.created_at)),
          ),
          m.subject ? el("div", { style: "font-weight:600;margin-bottom:0.25rem" }, m.subject) : null,
          el("pre", { class: "msg-body" }, m.body),
          renderAttachmentRow(m.attachments, "/api/chat/attachments/"),
          rcpts.length || actionRow.length
            ? el("div", { class: "chat-bubble-receipts", style: "align-items:center" }, ...rcpts, ...actionRow)
            : null,
        );
        msgContainer.appendChild(bubble);
      }
    }

    const replyInput = el("textarea", {
      placeholder: t.is_participant ? "Reply to " + t.participants.filter((p) => p !== seatId).join(", ") + "… (Ctrl/Cmd+Enter to send)" : "Reply to join this bot thread… (Ctrl/Cmd+Enter to send)",
    });
    const sendBtn = el("button", { class: "primary", type: "submit" }, t.is_participant ? "Send" : "Join & Send");
    const sendReply = async () => {
      if (chatState.sending) return;
      const body = replyInput.value;
      if (!body.trim()) return;
      chatState.sending = true;
      sendBtn.disabled = true;
      try {
        const res = await chatApi("/api/chat/messages", {
          method: "POST",
          body: { thread_id: t.thread_id, body },
        });
        replyInput.value = "";
        if (res.joined_thread) toast("Joined thread and sent message");
        await refreshChatThreads();
        await openChatThread(t.thread_id, true);
      } catch (err) {
        toast(err.message);
      } finally {
        chatState.sending = false;
        sendBtn.disabled = false;
      }
    };
    replyInput.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        void sendReply();
      }
    });

    const composer = el(
      "form",
      {
        class: "chat-composer",
        onsubmit: (e) => {
          e.preventDefault();
          void sendReply();
        },
      },
      replyInput,
      sendBtn,
    );

    const head = el(
      "div",
      { class: "chat-conv-head" },
      el(
        "div",
        null,
        el("strong", null, t.subject || "Conversation"),
        el("div", { class: "muted" }, "Participants: " + t.participants.join(", ") + " · ID: " + t.thread_id),
      ),
      !t.is_participant ? el("span", { class: "pill warn" }, "Bot thread (replying joins you)") : null,
    );

    mainEl.replaceChildren(head, msgContainer, composer);
    msgContainer.scrollTop = msgContainer.scrollHeight;
  }

  function renderChatPanel() {
    const headerMeta = $("chat-seat-meta");
    const banner = $("chat-banner");
    const shell = $("chat-shell");
    const newBtn = $("chat-new-btn");
    const cfgBtn = $("chat-seat-config-btn");

    if (chatState.authError) {
      headerMeta.textContent = "Authentication required";
      banner.className = "warn-box";
      banner.style.display = "";
      banner.textContent = chatState.authError;
      shell.style.display = "none";
      newBtn.style.display = "none";
      cfgBtn.style.display = state && state.human_seat && state.human_seat.source === "env" ? "none" : "";
      updateChatUnreadBadge(state ? state.human_unread_count || 0 : 0);
      return;
    }

    const me = chatState.me;
    if (!me || !me.enabled || !me.seat) {
      headerMeta.textContent = "Human seat not configured";
      banner.className = "warn-box";
      banner.style.display = "";
      banner.textContent = "Configure a human seat ID (e.g. justin) via HUMAN_SEAT_ID or the button above to enable web chat.";
      shell.style.display = "none";
      newBtn.style.display = "none";
      cfgBtn.style.display = "";
      updateChatUnreadBadge(0);
      disconnectChatEvents();
      return;
    }

    banner.style.display = "none";
    shell.style.display = "";
    newBtn.style.display = "";
    cfgBtn.style.display = me.seat.source === "env" ? "none" : "";
    const label = me.seat.display_name ? me.seat.display_name + " (" + me.seat.id + ")" : me.seat.id;
    const viaText = me.auth.via === "cloudflare-access"
      ? "Cloudflare Access verified: " + me.auth.identity + " (messages carry verified_human stamp)"
      : "Auth: " + me.auth.via + " (unverified — enable Cloudflare Access for verified_human stamps)";
    headerMeta.textContent = label + " · " + viaText + " · " + me.peers.length + " peer(s)";
    $("chat-scope-mine").classList.toggle("active", chatState.scope === "mine");
    $("chat-scope-all").classList.toggle("active", chatState.scope === "all");
    renderChatThreads();
    renderChatConversation();
  }

  async function loadChatState() {
    chatState.authError = null;
    try {
      const me = await chatApi("/api/chat/me");
      chatState.me = me;
      updateChatUnreadBadge(me.unread_count || 0);
      if (me.enabled && me.seat) {
        await refreshChatThreads();
        if (chatState.activeThreadId) {
          await openChatThread(chatState.activeThreadId, activeTab === "chat");
        }
        connectChatEvents(me.seat.id);
      } else {
        chatState.threads = [];
        chatState.activeThread = null;
        chatState.activeThreadId = null;
        chatState.messages = [];
        chatState.approvals = [];
      }
    } catch (err) {
      if (err && err.authStatus) {
        chatState.authError = err.message;
        chatState.me = null;
        disconnectChatEvents();
      } else {
        toast(err.message);
      }
    }
    renderChatPanel();
  }

  async function refresh() {
    state = await api("/api/admin/overview");
    renderEndpoints(state.server);
    renderBots();
    renderInvites();
    renderMessages();
    renderAudit();
    await loadChatState();
  }

  $("invite-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const botId = $("inv-bot").value.trim() || undefined;
    const label = $("inv-label").value.trim() || undefined;
    const maxUses = Number($("inv-uses").value) || 1;
    const ttlRaw = $("inv-ttl").value;
    const expiresInSeconds = ttlRaw === "never" ? null : Number(ttlRaw);
    try {
      const res = await api("/api/admin/invites", {
        method: "POST",
        body: { bot_id: botId, label, max_uses: maxUses, expires_in_seconds: expiresInSeconds },
      });
      $("invite-form").reset();
      showSecretModal(
        "Approval Code Created",
        "Give this code to the bot to self-register. Shown once (stored only as a SHA-256 hash).",
        [
          { label: "Approval Code", value: res.code },
          { label: "curl Command", value: res.curl_example },
          { label: "Bot Setup Prompt", value: res.bot_prompt },
        ],
      );
      await refresh();
    } catch (err) {
      toast(err.message);
    }
  });

  $("edit-baseurl-btn").addEventListener("click", () => {
    const form = $("baseurl-form");
    const opening = !form.classList.contains("open");
    $("baseurl-err").textContent = "";
    if (opening && state && state.server) {
      $("baseurl-input").value = state.server.public_url_override || state.server.public_url || "";
    }
    form.classList.toggle("open", opening);
    if (opening) $("baseurl-input").focus();
  });

  $("cancel-baseurl-btn").addEventListener("click", () => {
    $("baseurl-err").textContent = "";
    $("baseurl-form").classList.remove("open");
  });

  $("baseurl-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("baseurl-err").textContent = "";
    const raw = $("baseurl-input").value.trim();
    try {
      await api("/api/admin/settings/public-url", {
        method: "PUT",
        body: { public_url: raw || null },
      });
      $("baseurl-form").classList.remove("open");
      await refresh();
      toast(raw ? "Base URL updated" : "Base URL reset to default");
    } catch (err) {
      $("baseurl-err").textContent = err.message;
    }
  });

  $("reset-baseurl-btn").addEventListener("click", async () => {
    $("baseurl-err").textContent = "";
    try {
      await api("/api/admin/settings/public-url", {
        method: "PUT",
        body: { public_url: null },
      });
      $("baseurl-form").classList.remove("open");
      await refresh();
      toast("Base URL reset to default");
    } catch (err) {
      $("baseurl-err").textContent = err.message;
    }
  });

  $("add-bot-btn").addEventListener("click", openAddBotModal);
  $("chat-new-btn").addEventListener("click", openNewChatModal);
  $("chat-seat-config-btn").addEventListener("click", openHumanSeatModal);
  $("chat-scope-mine").addEventListener("click", () => {
    chatState.scope = "mine";
    renderChatPanel();
    refreshChatThreads().catch((e) => toast(e.message));
  });
  $("chat-scope-all").addEventListener("click", () => {
    chatState.scope = "all";
    renderChatPanel();
    refreshChatThreads().catch((e) => toast(e.message));
  });
  $("refresh-btn").addEventListener("click", () => refresh().then(() => toast("Refreshed")).catch((e) => toast(e.message)));
  $("logout-btn").addEventListener("click", async () => {
    await fetch("/logout", { method: "POST", headers: { "X-Requested-With": "botcomms-ui" } });
    window.location.href = "/login";
  });

  document.querySelectorAll("nav.tabs button").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeTab = btn.dataset.tab;
      document.querySelectorAll("nav.tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === activeTab));
      document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.id === "panel-" + activeTab));
      if (activeTab === "chat" && chatState.activeThreadId) {
        openChatThread(chatState.activeThreadId, true).catch((e) => toast(e.message));
      }
    });
  });

  refresh().catch((err) => toast(err.message));
})();
`;

const FAVICON_DATA_URI =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#16276e"/><rect x="19" y="10" width="20" height="14" rx="6" fill="#4ade9f"/><rect x="27" y="15" width="20" height="14" rx="6" fill="#ffd9cc"/><rect x="7" y="32" width="23" height="20" rx="9" fill="#38d9f5"/><rect x="10" y="36" width="17" height="12" rx="5" fill="#0b1126"/><rect x="34" y="32" width="23" height="20" rx="9" fill="#ff7f50"/><rect x="37" y="36" width="17" height="12" rx="5" fill="#0b1126"/></svg>',
  );

export function renderAdminPage(titleSuffix?: string): string {
  const title = titleSuffix ? `BotComms — ${escapeHtml(titleSuffix)}` : "BotComms";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title}</title>
<link rel="icon" type="image/svg+xml" href="${FAVICON_DATA_URI}">
<link rel="stylesheet" href="/assets/admin.css">
</head>
<body>
<div class="container">
  <header class="topbar">
    <div class="brand">
      <h1>BotComms</h1>
      <span id="version-badge" class="version">v${escapeHtml(SERVER_VERSION)}</span>
    </div>
    <div class="actions">
      <button id="add-bot-btn" class="primary" type="button">+ Add Bot</button>
      <button id="refresh-btn" type="button">Refresh</button>
      <button id="logout-btn" type="button">Sign Out</button>
    </div>
  </header>

  <section class="card">
    <div class="section-head" style="margin-bottom:0.65rem">
      <div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap">
        <h2>Bot API Endpoints</h2>
        <span id="baseurl-badge" class="pill">Auto-detected</span>
      </div>
      <button id="edit-baseurl-btn" class="small" type="button">Set Base URL</button>
    </div>
    <form id="baseurl-form" class="baseurl-editor">
      <div class="field">
        <label for="baseurl-input">Public / Tailnet Base URL (include Bot API port, e.g. :8780)</label>
        <div class="baseurl-row">
          <input id="baseurl-input" type="url" placeholder="http://my-server.tail1234.ts.net:8780">
          <button type="submit" class="primary small">Save</button>
          <button id="reset-baseurl-btn" type="button" class="small" style="display:none">Reset to Default</button>
          <button id="cancel-baseurl-btn" type="button" class="small">Cancel</button>
        </div>
      </div>
      <div id="baseurl-hint" class="muted" style="margin-top:0.4rem"></div>
      <div id="baseurl-err" class="err"></div>
    </form>
    <div id="endpoints" class="endpoints"></div>
  </section>

  <nav class="tabs" role="tablist">
    <button type="button" class="active" data-tab="bots">Bots</button>
    <button type="button" data-tab="chat">Chat <span id="chat-unread-badge" class="pill warn" style="display:none"></span></button>
    <button type="button" data-tab="invites">Invite Codes</button>
    <button type="button" data-tab="messages">Messages</button>
    <button type="button" data-tab="audit">Audit Log</button>
  </nav>

  <section id="panel-bots" class="panel active card">
    <div class="section-head">
      <h2>Registered Bots</h2>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>Bot</th><th>Status</th><th>SSE Push</th><th>Webhook Health</th><th>Unread</th><th>Actions</th></tr>
        </thead>
        <tbody id="bots-body"><tr><td colspan="6" class="muted">Loading…</td></tr></tbody>
      </table>
    </div>
  </section>

  <section id="panel-chat" class="panel card">
    <div class="section-head">
      <div>
        <h2>Web Chat</h2>
        <div id="chat-seat-meta" class="muted">Loading…</div>
      </div>
      <div class="row-actions">
        <button id="chat-new-btn" class="primary small" type="button" style="display:none">+ New Chat</button>
        <button id="chat-seat-config-btn" class="small" type="button">Human Seat Settings</button>
      </div>
    </div>
    <div id="chat-banner" class="warn-box" style="display:none"></div>
    <div id="chat-shell" class="chat-layout" style="display:none">
      <div class="chat-sidebar">
        <div class="chat-scope">
          <button id="chat-scope-mine" type="button" class="active">My Threads</button>
          <button id="chat-scope-all" type="button">All Relay Threads</button>
        </div>
        <div id="chat-thread-list" class="chat-threads"></div>
      </div>
      <div id="chat-main" class="chat-main"></div>
    </div>
  </section>

  <section id="panel-invites" class="panel">
    <div class="card">
      <div class="section-head"><h2>Generate Approval Code</h2></div>
      <form id="invite-form" class="form-grid">
        <div class="field">
          <label for="inv-bot">Lock to Bot ID (optional)</label>
          <input id="inv-bot" type="text" placeholder="any bot id" pattern="[a-z0-9][a-z0-9-]{0,62}">
        </div>
        <div class="field">
          <label for="inv-label">Label (optional)</label>
          <input id="inv-label" type="text" placeholder="e.g. Home Mac Mini">
        </div>
        <div class="field">
          <label for="inv-uses">Max Uses</label>
          <input id="inv-uses" type="number" min="1" max="100" value="1">
        </div>
        <div class="field">
          <label for="inv-ttl">Expires In</label>
          <select id="inv-ttl">
            <option value="900">15 minutes</option>
            <option value="3600" selected>1 hour</option>
            <option value="86400">24 hours</option>
            <option value="604800">7 days</option>
            <option value="never">Never</option>
          </select>
        </div>
        <div class="field">
          <button type="submit" class="primary">Create Code</button>
        </div>
      </form>
    </div>
    <div class="card">
      <div class="section-head"><h2>Invite Codes</h2></div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>Code Prefix</th><th>Locked Bot</th><th>Uses</th><th>Expires</th><th>Status</th><th>Actions</th></tr>
          </thead>
          <tbody id="invites-body"><tr><td colspan="6" class="muted">Loading…</td></tr></tbody>
        </table>
      </div>
    </div>
  </section>

  <section id="panel-messages" class="panel card">
    <div class="section-head"><h2>Recent Messages</h2></div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>Created</th><th>From → To</th><th>Thread / ID</th><th>Content</th><th>State</th></tr>
        </thead>
        <tbody id="messages-body"><tr><td colspan="5" class="muted">Loading…</td></tr></tbody>
      </table>
    </div>
  </section>

  <section id="panel-audit" class="panel card">
    <div class="section-head"><h2>Audit Log (Append-Only)</h2></div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>#</th><th>Time</th><th>Bot</th><th>Tool / Event</th><th>Status</th><th>Message IDs</th></tr>
        </thead>
        <tbody id="audit-body"><tr><td colspan="6" class="muted">Loading…</td></tr></tbody>
      </table>
    </div>
  </section>
</div>

<div id="modal-backdrop" class="modal-backdrop" role="dialog" aria-modal="true">
  <div class="modal">
    <div class="section-head">
      <h3 id="modal-title"></h3>
      <button id="modal-close" class="small" type="button">Close</button>
    </div>
    <div id="modal-body"></div>
  </div>
</div>
<div id="toast" class="toast" role="status"></div>
<script src="/assets/admin.js"></script>
</body>
</html>`;
}

export function renderLoginPage(error?: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Sign in — BotComms</title>
<link rel="icon" type="image/svg+xml" href="${FAVICON_DATA_URI}">
<link rel="stylesheet" href="/assets/admin.css">
</head>
<body>
<div class="container">
  <div class="card login-box">
    <h1 style="margin-top:0;font-size:1.3rem">BotComms Admin</h1>
    <p class="muted">Enter your admin password or token to manage bots, invite codes, and webhooks.</p>
    ${error ? `<div class="err">${escapeHtml(error)}</div>` : ""}
    <form method="POST" action="/login">
      <div class="field" style="margin-bottom:0.85rem">
        <label for="password">Admin Password / Token</label>
        <input id="password" name="password" type="password" required autofocus autocomplete="current-password" style="width:100%">
      </div>
      <button type="submit" class="primary" style="width:100%">Sign In</button>
    </form>
  </div>
</div>
</body>
</html>`;
}
