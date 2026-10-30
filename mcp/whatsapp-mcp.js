#!/usr/bin/env node
// MCP server (stdio) for whatsapp-bridge — exposes the bridge's HTTP API as
// native tools for Claude Code / Claude Desktop. Like wa.mjs it's a thin
// client: reads ~/.whatsapp-bridge/config.json (or WA_BRIDGE_URL /
// WA_BRIDGE_TOKEN), adds auth, resolves names → JIDs, and returns compact,
// model-friendly text. The service (`npm start`) must be running.
//
// Register in Claude Code:
//   claude mcp add --scope user whatsapp -- node <repo>/mcp/whatsapp-mcp.js
//
// stdout is the MCP transport — never console.log here; use console.error.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

// ── Config ────────────────────────────────────────────────────────────────
// Read lazily per call so the MCP server can start before the bridge has ever
// run (config.json is created on the first `npm start`).
function loadConfig() {
  let baseUrl = process.env.WA_BRIDGE_URL;
  let token = process.env.WA_BRIDGE_TOKEN;
  if (!baseUrl || !token) {
    const file = path.join(os.homedir(), '.whatsapp-bridge', 'config.json');
    let c;
    try { c = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {
      throw new Error(`Could not read ${file}. Run "npm start" in the whatsapp-bridge repo once to create it.`);
    }
    baseUrl = baseUrl || c.baseUrl;
    token = token || c.apiToken;
  }
  if (!baseUrl || !token) throw new Error('Missing baseUrl/apiToken in config.');
  return { baseUrl: baseUrl.replace(/\/+$/, ''), token };
}

async function request(p, { method = 'GET', body, raw = false } = {}) {
  const cfg = loadConfig();
  let res;
  try {
    res = await fetch(cfg.baseUrl + p, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.token },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new Error(`Cannot reach the whatsapp-bridge service at ${cfg.baseUrl} (${e.cause?.code || e.message}). Is "npm start" running?`);
  }
  if (raw) return res;
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

const api = (p, opts) => request(p, opts);
const qs = (o) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== false) s.set(k, String(v));
  const str = s.toString();
  return str ? '?' + str : '';
};

// ── Formatting (mirrors wa.mjs) ─────────────────────────────────────────────
const pad = (n) => String(n).padStart(2, '0');
function fmtTime(ms) {
  const d = new Date(Number(ms));
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
const jidTail = (jid) => String(jid || '').split('@')[0];
const label = (name, jid) => name || jidTail(jid);
const isGroupJid = (jid) => String(jid).endsWith('@g.us');

const MEDIA_ICON = { audio: '🎙️', image: '🖼️', video: '🎬', document: '📎', sticker: '🩷' };
const PLACEHOLDER = /^\[(audio|image|video|document|sticker)\]$/i;
const EXT_BY_MIME = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'video/mp4': '.mp4', 'video/quicktime': '.mov', 'audio/ogg': '.ogg', 'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'application/pdf': '.pdf', 'application/zip': '.zip' };

function speaker(m, target, isGroup) {
  if (m.fromMe) return 'eu';
  if (m.senderName) return m.senderName;
  if (!isGroup && target?.name) return target.name;
  return jidTail(m.sender);
}

// Includes the message id: the model needs it for replyTo / download_media.
function fmtMessage(m, target, isGroup) {
  let body = m.body ?? '';
  const icon = MEDIA_ICON[m.type];
  if (icon) {
    body = PLACEHOLDER.test(body.trim()) ? icon : `${icon} ${body}`;
    if (m.mediaStatus === 'pending') body += ' (processando…)';
    else if (m.mediaStatus === 'error') body += ' (falha ao processar)';
  }
  if (m.deletedAt) body = `[apagada] ${body}`.trim();
  let line = `${fmtTime(m.timestamp)}  ${speaker(m, target, isGroup)}: ${body}`;
  if (m.editedAt) line += `  (editada; original: ${JSON.stringify(m.originalBody ?? '')})`;
  return `${line}  ‹${m.id}›`;
}

function fmtCandidates(query, candidates) {
  const lines = [`"${query}" is ambiguous — ${candidates.length} matches. Call again with the exact JID:`];
  for (const c of candidates) lines.push(`  • ${label(c.name, c.jid)}  (${c.jid})${c.isGroup ? ' [group]' : ''}`);
  return lines.join('\n');
}

function buildExportMarkdown(data, t, isGroup) {
  const msgs = data.messages || [];
  const first = msgs.length ? fmtTime(msgs[0].timestamp) : '—';
  const last = msgs.length ? fmtTime(msgs[msgs.length - 1].timestamp) : '—';
  const out = [
    `# Conversa: ${label(t.name, t.jid)}`, '',
    `- **JID:** ${t.jid}`,
    `- **Tipo:** ${isGroup ? 'Grupo' : 'Conversa individual'}`,
    `- **Mensagens:** ${msgs.length}`,
    `- **Período:** ${first} – ${last}`,
    `- **Exportado em:** ${fmtTime(Date.now())}`,
    '', '---', '',
  ];
  for (const m of msgs) {
    let body = m.body ?? '';
    const icon = MEDIA_ICON[m.type];
    if (icon) body = PLACEHOLDER.test(body.trim()) ? icon : `${icon} ${body}`;
    if (m.deletedAt) body = `[apagada] ${body}`.trim();
    const who = m.fromMe ? 'eu' : (m.senderName || (!isGroup && t.name) || jidTail(m.sender));
    out.push(`**[${fmtTime(m.timestamp)}] ${who}:** ${body}${m.editedAt ? ' _(editada)_' : ''}`, '');
  }
  return out.join('\n');
}

function fmtMemory(m) {
  const startDay = new Date(m.periodStart).toISOString().slice(0, 10);
  const range = m.period === 'weekly' ? `${startDay} – ${new Date(m.periodEnd - 1).toISOString().slice(0, 10)}` : startDay;
  const who = m.chatName ? `${m.chatName}${m.isGroup ? ' [grupo]' : ''} — ` : '';
  return `── ${who}${m.period === 'weekly' ? 'Semana' : 'Dia'} ${range}  (${m.messageCount} msgs, ${m.model || '?'}) ──`;
}

// ── Helpers ─────────────────────────────────────────────────────────────────
class ToolError extends Error {}
const text = (t) => ({ content: [{ type: 'text', text: t }] });

// Name/JID → target. Throws a ToolError with the candidate list when ambiguous.
async function resolveChat(chat) {
  const { data } = await api('/conversation' + qs({ limit: 1, name: chat }));
  if (data.found) return data.target;
  if (data.ambiguous) throw new ToolError(fmtCandidates(chat, data.candidates));
  throw new ToolError(`No chat/contact matched "${chat}". Try whatsapp_list_chats or whatsapp_search to find it.`);
}

const toMs = (v) => {
  if (v == null || v === '') return undefined;
  const ms = /^\d+$/.test(String(v)) ? Number(v) : Date.parse(String(v));
  if (Number.isNaN(ms)) throw new ToolError(`Invalid date "${v}" — use ISO (YYYY-MM-DD) or epoch ms.`);
  return ms;
};

const server = new McpServer({ name: 'whatsapp', version: '0.1.0' });

// Wrap every handler so service/tool errors come back as isError text instead
// of crashing the transport.
function tool(name, config, handler) {
  server.registerTool(name, config, async (args) => {
    try {
      return await handler(args ?? {});
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: e.message || String(e) }] };
    }
  });
}

const chatArg = z.string().describe('Contact/group name, alias, phone number, or exact JID (e.g. 5511999999999@s.whatsapp.net, 123@lid, 120363…@g.us).');
const readOnly = { readOnlyHint: true, openWorldHint: false };

// ── Status ──────────────────────────────────────────────────────────────────
tool('whatsapp_status', {
  title: 'Bridge status',
  description: 'Health of the whatsapp-bridge: whether the WhatsApp Web tab is connected, sending on/off, agent tag, media/summary providers, message/chat counts, pending updates.',
  annotations: readOnly,
}, async () => {
  const { data: d } = await api('/health');
  const lines = [
    `mode: ${d.mode} | ${d.connected ? 'connected' : 'DISCONNECTED'}${d.extension ? ` (tab: ${d.extension.state})` : ''} | sending: ${d.sendEnabled ? 'ON' : 'off'}${d.send?.agentPrefix ? ` | agent tag: ${JSON.stringify(d.send.agentPrefix)}` : ''}`,
  ];
  if (d.media) lines.push(`media: transcribe=${d.media.transcribe} | ocr=${d.media.ocr} | store=${d.media.store}`);
  if (d.summary) lines.push(`summary provider: ${d.summary.provider} | memory: ${d.memory?.enabled ? 'on' : 'off'}`);
  if (d.watchlist) lines.push(`watchlist: ${d.watchlist.keywords} keyword(s) | channels: ${d.watchlist.channels.join(', ') || 'none'}`);
  if (d.update?.available) lines.push(`update: ${d.update.commitsBehind} new commit(s) on ${d.update.upstreamRef} — run "wa update" in a terminal`);
  lines.push(`messages: ${d.messages} | chats: ${d.chats} | contacts: ${d.contacts}`);
  if (!d.connected && d.mode === 'extension') lines.push('Note: the WhatsApp Web tab is not connected — sends will queue and backfill/media fetch will fail until it is open.');
  return text(lines.join('\n'));
});

// ── Reading ─────────────────────────────────────────────────────────────────
tool('whatsapp_list_chats', {
  title: 'List chats',
  description: 'Most recent WhatsApp chats (DMs and groups), newest first, with unread counts and JIDs.',
  inputSchema: {
    unreadOnly: z.boolean().optional().describe('Only chats with unread messages.'),
    limit: z.number().int().min(1).max(200).optional().describe('Default 20.'),
  },
  annotations: readOnly,
}, async ({ unreadOnly, limit }) => {
  const { data } = await api('/chats' + qs({ unread: unreadOnly ? 'true' : undefined, limit }));
  if (!data.length) return text('No chats.');
  return text(data.map((c) => {
    const when = c.lastMessageAt ? fmtTime(c.lastMessageAt) : '—';
    return `${when}  ${label(c.name, c.id)}${c.isGroup ? ' [group]' : ''}${c.unread ? ` (${c.unread} unread)` : ''}  ${c.id}`;
  }).join('\n'));
});

tool('whatsapp_find_chat', {
  title: 'Resolve a name to a chat',
  description: 'Resolve a contact/group name, alias or number to its JID (lists candidates when ambiguous). Read/send tools already resolve names themselves; use this only to check who a name points to.',
  inputSchema: { chat: chatArg },
  annotations: readOnly,
}, async ({ chat }) => {
  const t = await resolveChat(chat);
  return text(`${label(t.name, t.jid)}  (${t.jid})${isGroupJid(t.jid) ? ' [group]' : ''}  [matched via ${t.matchedVia}]`);
});

tool('whatsapp_read_conversation', {
  title: 'Read a conversation',
  description: 'Read messages from a chat (oldest → newest). Each line ends with ‹messageId› for replies/media. Use backfill=true to pull older history from WhatsApp Web first (needs the tab open).',
  inputSchema: {
    chat: chatArg,
    limit: z.number().int().min(1).max(500).optional().describe('Max messages (default 100, newest kept).'),
    days: z.number().positive().optional().describe('Only the last N days.'),
    since: z.string().optional().describe('Only messages after this date (ISO YYYY-MM-DD[THH:mm] or epoch ms). Overrides days.'),
    backfill: z.boolean().optional().describe('Re-fetch history from WhatsApp Web before reading (fills gaps from downtime).'),
  },
  annotations: { ...readOnly, openWorldHint: true },
}, async ({ chat, limit, days, since, backfill }) => {
  const { data: d } = await api('/conversation' + qs({ name: chat, limit, days: since ? undefined : days, since: toMs(since), backfill: backfill ? 'true' : undefined }));
  if (!d.found) {
    if (d.ambiguous) throw new ToolError(fmtCandidates(chat, d.candidates));
    throw new ToolError(`No chat/contact matched "${chat}".`);
  }
  const t = d.target;
  const isGroup = isGroupJid(t.jid);
  const head = [`${label(t.name, t.jid)}  (${t.jid})${isGroup ? ' [group]' : ''}`];
  if (d.backfilled != null) head.push(`(backfilled ${d.backfilled} message(s))`);
  head.push(`── ${d.count} message(s) ──`);
  return text([...head, ...d.messages.map((m) => fmtMessage(m, t, isGroup))].join('\n'));
});

tool('whatsapp_search', {
  title: 'Search messages',
  description: 'Full-text search across all stored WhatsApp messages (includes audio transcripts / image OCR when enabled). Supports SQLite FTS5 syntax ("exact phrase", OR, prefix*).',
  inputSchema: {
    query: z.string().min(1),
    limit: z.number().int().min(1).max(200).optional().describe('Default 20.'),
  },
  annotations: readOnly,
}, async ({ query, limit }) => {
  const { status, data } = await api('/search' + qs({ q: query, limit }));
  if (status >= 400) throw new ToolError(data.error || `search failed (${status})`);
  if (!data.length) return text(`No matches for "${query}".`);
  return text(data.map((m) => {
    const who = m.fromMe ? 'eu' : (m.senderName || jidTail(m.sender));
    const body = (m.body || '').replace(/\s+/g, ' ').slice(0, 300);
    return `${fmtTime(m.timestamp)}  [${label(m.chatName, m.chatId)}] ${who}: ${body}  ‹${m.id}›  (${m.chatId})`;
  }).join('\n'));
});

tool('whatsapp_unread_digest', {
  title: 'Unread digest',
  description: 'Unread chats grouped with their recent messages, for you to summarize. summarize=true asks the bridge\'s own SUMMARY_PROVIDER for prose instead.',
  inputSchema: {
    limit: z.number().int().min(1).max(100).optional().describe('Max chats (default 30).'),
    summarize: z.boolean().optional(),
  },
  annotations: readOnly,
}, async ({ limit, summarize }) => {
  const { data } = await api('/digest' + qs({ limit, summarize: summarize ? 'true' : undefined }));
  const out = [];
  if (data.summaryError) out.push(`(server-side summary unavailable: ${data.summaryError})`);
  if (data.summary) return text([...out, data.summary].join('\n\n'));
  if (!data.chats.length) return text('No unread chats.');
  for (const c of data.chats) {
    out.push(`\n## ${label(c.name, c.jid)}${c.isGroup ? ' [group]' : ''}  (${c.unread} unread)  ${c.jid}`);
    for (const m of c.messages) out.push(fmtMessage(m, { name: c.name }, isGroupJid(c.jid)));
  }
  return text(out.join('\n'));
});

tool('whatsapp_pending_replies', {
  title: 'Chats waiting for my reply',
  description: 'Chats whose newest message is from the other side and has been unanswered for more than N hours (oldest waiting first).',
  inputSchema: {
    hours: z.number().positive().optional().describe('Default 3.'),
    dmOnly: z.boolean().optional().describe('Exclude groups.'),
    limit: z.number().int().min(1).max(200).optional(),
  },
  annotations: readOnly,
}, async ({ hours, dmOnly, limit }) => {
  const { data } = await api('/pending' + qs({ hours, limit, groups: dmOnly ? 'false' : undefined }));
  if (!data.pending.length) return text(`Nobody waiting for a reply for more than ${data.hours}h.`);
  return text([`Waiting > ${data.hours}h (${data.pending.length}):`, ...data.pending.map((p) => {
    const waited = ((Date.now() - p.lastAt) / 3600000).toFixed(1);
    const snippet = (p.lastBody || '').replace(/\s+/g, ' ').slice(0, 120);
    return `  • ${p.name || p.senderName || jidTail(p.jid)}${p.isGroup ? ' [group]' : ''} — ${waited}h — "${snippet}"  (${p.jid})`;
  })].join('\n'));
});

tool('whatsapp_mentions', {
  title: 'Where I was @-mentioned',
  description: 'Messages (mostly in groups) that @-mentioned the account owner.',
  inputSchema: {
    days: z.number().positive().optional(),
    limit: z.number().int().min(1).max(200).optional().describe('Default 30.'),
  },
  annotations: readOnly,
}, async ({ days, limit }) => {
  const { data } = await api('/mentions' + qs({ days, limit }));
  if (!data.mentions.length) return text('No mentions recorded.');
  return text(data.mentions.map((m) => {
    const snippet = (m.body || '').replace(/\s+/g, ' ').slice(0, 160);
    return `${fmtTime(m.timestamp)}  ${label(m.chatName, m.chatId)} — ${m.senderName || jidTail(m.sender)}: ${snippet}  ‹${m.id}›`;
  }).join('\n'));
});

tool('whatsapp_alerts', {
  title: 'Keyword alerts',
  description: 'Recent hits of the keyword watchlist (watchlist.txt) plus the configured keywords and alert channels.',
  inputSchema: { limit: z.number().int().min(1).max(200).optional() },
  annotations: readOnly,
}, async ({ limit }) => {
  const { data } = await api('/alerts' + qs({ limit }));
  const out = [
    `watchlist: ${data.keywords.length ? data.keywords.join(', ') : '(empty — create watchlist.txt in the repo)'}`,
    `channels: ${data.channels.length ? data.channels.join(', ') : '(none configured)'}`,
  ];
  if (!data.alerts.length) out.push('No alerts recorded.');
  for (const a of data.alerts) {
    out.push(`${fmtTime(a.matchedAt)}  [${a.keyword}] ${label(a.chatName, a.chatId)}: ${(a.body || '').replace(/\s+/g, ' ').slice(0, 120)}`);
  }
  return text(out.join('\n'));
});

tool('whatsapp_export_conversation', {
  title: 'Export conversation as Markdown',
  description: 'Clean Markdown transcript of a chat (header + one line per message). Returns it, or writes it to outPath when given.',
  inputSchema: {
    chat: chatArg,
    days: z.number().positive().optional(),
    limit: z.number().int().min(1).max(500).optional().describe('Default 500.'),
    outPath: z.string().optional().describe('Absolute path of a .md file to write instead of returning the text.'),
  },
}, async ({ chat, days, limit, outPath }) => {
  const { data } = await api('/conversation' + qs({ name: chat, days, limit: limit ?? 500 }));
  if (!data.found) {
    if (data.ambiguous) throw new ToolError(fmtCandidates(chat, data.candidates));
    throw new ToolError(`No chat/contact matched "${chat}".`);
  }
  const md = buildExportMarkdown(data, data.target, isGroupJid(data.target.jid));
  if (!outPath) return text(md);
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(path.resolve(outPath), md);
  return text(`Exported ${data.count} message(s) from "${label(data.target.name, data.target.jid)}" to ${path.resolve(outPath)}`);
});

// ── Sending / actions ───────────────────────────────────────────────────────
tool('whatsapp_send_message', {
  title: 'Send a WhatsApp message',
  description: 'Send a text, a file (image/video/audio/PDF/any document, from a local path or URL) with optional caption, and/or a quoted reply, to any chat. Name resolution fails (without sending) when the name is ambiguous. SEND_AGENT_PREFIX is applied unless agentPrefix overrides it.',
  inputSchema: {
    chat: chatArg,
    text: z.string().optional().describe('Message text. With a file it is used as the caption unless caption is given.'),
    file: z.string().optional().describe('Absolute local path or http(s) URL of a file to send.'),
    caption: z.string().optional().describe('Caption for the file.'),
    replyTo: z.string().optional().describe('Message id (the ‹id› shown by read/search tools) to quote-reply to.'),
    agentPrefix: z.union([z.string(), z.literal(false)]).optional().describe('Override the configured agent tag for this send: a string to use instead, or false for no tag.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
}, async ({ chat, text: msg, file, caption, replyTo, agentPrefix }) => {
  if (!msg && !file) throw new ToolError('Provide text and/or file.');
  const t = await resolveChat(chat);
  const body = {};
  if (file) {
    body.media = /^https?:\/\//i.test(file) ? { url: file } : { path: path.resolve(file) };
    const cap = caption ?? msg;
    if (cap) body.caption = cap;
  } else {
    body.text = msg;
  }
  if (replyTo) body.quotedMsgId = replyTo;
  if (agentPrefix !== undefined) body.agentPrefix = agentPrefix;
  const { status, data } = await api('/chats/' + encodeURIComponent(t.jid) + '/messages', { method: 'POST', body });
  const who = `${label(t.name, t.jid)} (${t.jid})`;
  if (status === 200) return text(`Sent ${file ? 'file' : 'message'} to ${who}.`);
  if (status === 202) return text(`Queued for ${who}, but the WhatsApp Web tab hasn't confirmed yet — it will go out when the tab is open/connected.`);
  throw new ToolError(`Not sent (${status}): ${data.error || 'unknown error'}`);
});

tool('whatsapp_mark_read', {
  title: 'Mark chat as read',
  description: 'Reset the bridge\'s unread counter for a chat (local only — does not send read receipts on WhatsApp).',
  inputSchema: { chat: chatArg },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}, async ({ chat }) => {
  const t = await resolveChat(chat);
  await api('/chats/' + encodeURIComponent(t.jid) + '/read', { method: 'POST' });
  return text(`Marked ${label(t.name, t.jid)} as read.`);
});

tool('whatsapp_backfill', {
  title: 'Backfill chat history',
  description: 'Pull older history of a chat from WhatsApp Web into the local database (fills gaps from when the tab/service were down). Needs the tab open.',
  inputSchema: {
    chat: chatArg,
    since: z.string().optional().describe('Go back to this date (ISO or epoch ms). Omit = as far back as possible.'),
    max: z.number().int().min(1).max(10000).optional().describe('Max messages to fetch.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
}, async ({ chat, since, max }) => {
  const t = await resolveChat(chat);
  const { status, data } = await api('/chats/' + encodeURIComponent(t.jid) + '/backfill', { method: 'POST', body: { since: toMs(since) ?? 0, max } });
  if (status >= 400) throw new ToolError(data.error || `backfill failed (${status})`);
  if (data.pending) return text(`Backfill of ${label(t.name, t.jid)} still running — read the conversation again shortly.`);
  return text(`Backfilled ${data.ingested} message(s) for ${label(t.name, t.jid)}.`);
});

tool('whatsapp_download_media', {
  title: 'Download message media',
  description: 'Fetch the image/audio/video/document attached to a message (re-downloading it from WhatsApp if needed) and save it locally. Images are also returned inline so you can see them.',
  inputSchema: {
    messageId: z.string().describe('The ‹id› of the message (from read/search tools).'),
    outPath: z.string().optional().describe('Where to save (absolute path). Default: a temp folder.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
}, async ({ messageId, outPath }) => {
  const enc = encodeURIComponent(messageId);
  const { status, data } = await api(`/messages/${enc}/fetch-media`, { method: 'POST' });
  if (status === 202) throw new ToolError(`Media not available yet: ${data.note || 'retry shortly'}`);
  if (!data.ok) throw new ToolError(`Failed (${status}): ${data.error || 'unknown error'}`);
  const res = await request(`/messages/${enc}/media`, { raw: true });
  if (!res.ok) throw new ToolError(`Media registered but download failed (${res.status}).`);
  const buf = Buffer.from(await res.arrayBuffer());
  const mime = data.mime || res.headers.get('content-type') || 'application/octet-stream';
  const file = outPath
    ? path.resolve(outPath)
    : path.join(os.tmpdir(), 'whatsapp-bridge-media', `${messageId.replace(/[^A-Za-z0-9]/g, '_').slice(0, 60)}${EXT_BY_MIME[mime] || ''}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  const content = [{ type: 'text', text: `Saved to ${file}  (${mime}, ${buf.length} bytes)` }];
  // Inline small images so the model can look at them without another step.
  if (/^image\/(jpeg|png|webp|gif)$/.test(mime) && buf.length <= 4 * 1024 * 1024) {
    content.push({ type: 'image', data: buf.toString('base64'), mimeType: mime });
  }
  return { content };
});

// ── Per-chat memory ─────────────────────────────────────────────────────────
const periodArg = z.enum(['daily', 'weekly']).optional();

tool('whatsapp_memory_show', {
  title: 'Show chat memory',
  description: 'Stored LLM-written memory notes (decisions, pending items, facts, tone) for a chat, per day or week.',
  inputSchema: { chat: chatArg, period: periodArg, limit: z.number().int().min(1).max(100).optional() },
  annotations: readOnly,
}, async ({ chat, period, limit }) => {
  const t = await resolveChat(chat);
  const { data } = await api(`/chats/${encodeURIComponent(t.jid)}/memory` + qs({ period, limit }));
  const ms = data.memories || [];
  if (!ms.length) return text(`No memories for ${label(t.name, t.jid)}. Use whatsapp_memory_build to create one.`);
  return text(ms.map((m) => `${fmtMemory(m)}\n${m.summary}`).join('\n\n'));
});

tool('whatsapp_memory_build', {
  title: 'Build chat memory',
  description: 'Create/refresh the daily or weekly memory note for one chat, or for every active chat (all=true). Uses the bridge\'s SUMMARY_PROVIDER (fails if it is off).',
  inputSchema: {
    chat: chatArg.optional().describe('Chat to build for. Omit when all=true.'),
    all: z.boolean().optional().describe('Build for every chat with enough activity in the window.'),
    period: periodArg,
    when: z.string().optional().describe('A date inside the target day/week (ISO). Default: today/this week.'),
    force: z.boolean().optional().describe('Rebuild even if nothing changed.'),
    minMessages: z.number().int().min(1).optional().describe('With all=true: minimum messages for a chat to qualify.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
}, async ({ chat, all, period, when, force, minMessages }) => {
  const body = { period: period ?? 'daily', when: toMs(when), force: force || undefined, minMessages };
  if (all) {
    const { status, data } = await api('/memory/build', { method: 'POST', body: { ...body, all: true } });
    if (status >= 400) throw new ToolError(data.error || `failed (${status})`);
    const out = [`${data.period} ${new Date(data.periodStart).toISOString().slice(0, 10)} — ${data.eligible} eligible, ${data.built} built, ${data.skipped} skipped, ${data.failed} failed.`];
    for (const r of data.results || []) {
      const note = r.error ? `failed: ${r.error}` : r.skipped ? (r.reason || 'skipped') : `${r.memory?.messageCount ?? r.messageCount} msgs`;
      out.push(`  ${r.ok && !r.skipped ? '✓' : r.skipped ? '·' : '✗'} ${label(r.name, r.chatId)} — ${note}`);
    }
    return text(out.join('\n'));
  }
  if (!chat) throw new ToolError('Provide chat, or all=true.');
  const t = await resolveChat(chat);
  const { status, data } = await api('/memory/build', { method: 'POST', body: { ...body, chatId: t.jid } });
  if (status >= 400) throw new ToolError(data.error || `failed (${status})`);
  if (data.skipped) return text(`Skipped: ${data.reason}`);
  return text(`${fmtMemory({ ...data.memory, chatName: t.name })}\n${data.memory.summary}`);
});

tool('whatsapp_memory_list', {
  title: 'List recent memories',
  description: 'Recent memory notes across all chats (headers only).',
  inputSchema: { period: periodArg, limit: z.number().int().min(1).max(200).optional() },
  annotations: readOnly,
}, async ({ period, limit }) => {
  const { data } = await api('/memory' + qs({ period, limit }));
  const ms = data.memories || [];
  return text(ms.length ? ms.map(fmtMemory).join('\n') : 'No memories recorded.');
});

// ── Aliases ─────────────────────────────────────────────────────────────────
tool('whatsapp_aliases_list', {
  title: 'List contact aliases',
  description: 'Nicknames mapped to JIDs (contacts_aliases.txt); they take priority in name resolution.',
  annotations: readOnly,
}, async () => {
  const { data } = await api('/contacts/aliases');
  return text(data.aliases?.length ? data.aliases.map((a) => `${a.alias} → ${a.jid}`).join('\n') : 'No aliases.');
});

tool('whatsapp_alias_add', {
  title: 'Add contact alias',
  description: 'Map a nickname to a JID so it resolves unambiguously in every tool (e.g. "mãe" → 5511…@s.whatsapp.net).',
  inputSchema: { alias: z.string().min(1), jid: z.string().min(1).describe('Exact JID or phone number.') },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}, async ({ alias, jid }) => {
  const { ok, data } = await api('/contacts/aliases', { method: 'POST', body: { alias, jid } });
  if (!ok) throw new ToolError(data.error || 'failed');
  return text(`Added: ${data.alias} → ${data.jid}`);
});

tool('whatsapp_alias_remove', {
  title: 'Remove contact alias',
  inputSchema: { alias: z.string().min(1) },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
}, async ({ alias }) => {
  const { data } = await api('/contacts/aliases/' + encodeURIComponent(alias), { method: 'DELETE' });
  return text(data.removed ? `Removed ${alias}.` : `No alias named ${alias}.`);
});

await server.connect(new StdioServerTransport());
console.error('whatsapp MCP server ready (stdio)');
