// Service worker: keeps the toolbar icon honest about whether the bridge is
// actually usable, so you find out *before* trying to read/send instead of
// after. It combines three signals into one state:
//
//   1. Is the local service up?            GET /health (no auth)
//   2. Is the saved token accepted?         GET /contacts/aliases (auth, cheap)
//   3. Is a WhatsApp Web tab live & logged in?
//      - a web.whatsapp.com tab exists        (chrome.tabs.query)
//      - its SSE stream is attached + state   (/health → extension.tabAttached/state)
//
// The result goes to the badge (text + color), chrome.storage.session (read by
// the popup), and — when it degrades and stays degraded — a desktop
// notification. Checks run on a 30s alarm plus immediately whenever bridge.js
// pokes us (tab status change, SSE open/error) or a WhatsApp tab opens/closes.
'use strict';

const ALARM = 'wab-health';
const WA_URL = 'https://web.whatsapp.com/*';
const FETCH_TIMEOUT_MS = 4000;

// level: ok | warn | error | idle   → badge color
const STATES = {
  connected:    { level: 'ok',    badge: 'ON',  label: 'Conectado',                     hint: 'Servidor e WhatsApp Web online.' },
  connecting:   { level: 'warn',  badge: '…',   label: 'Conectando…',                   hint: 'Aba do WhatsApp aberta, aguardando ela se ligar ao servidor.' },
  wa_loading:   { level: 'warn',  badge: '…',   label: 'WhatsApp Web carregando',       hint: 'A aba ainda não terminou de carregar o WhatsApp.' },
  stalled:      { level: 'error', badge: 'ERR', label: 'Aba não captura mensagens',     hint: 'O WhatsApp abriu mas o wa-js travou antes de ficar pronto: envios podem sair, mas nada é lido. Recarregue a aba; se persistir, atualize o wa-js (npm update @wppconnect/wa-js && npm run build-extension).' },
  needs_auth:   { level: 'warn',  badge: 'QR',  label: 'WhatsApp desconectado',         hint: 'A aba está pedindo login (QR code). Escaneie com o celular.' },
  logged_out:   { level: 'warn',  badge: 'QR',  label: 'WhatsApp deslogado',            hint: 'A sessão foi encerrada. Faça login de novo na aba.' },
  no_tab:       { level: 'warn',  badge: 'TAB', label: 'Nenhuma aba do WhatsApp',       hint: 'Abra web.whatsapp.com e deixe a aba aberta.' },
  server_down:  { level: 'error', badge: 'OFF', label: 'Servidor offline',              hint: 'O whatsapp-bridge não responde. Rode `npm start` (ou verifique o autostart).' },
  bad_token:    { level: 'error', badge: 'KEY', label: 'Token inválido',                hint: 'O servidor recusou o token. Cole o apiToken de ~/.whatsapp-bridge/config.json nas opções.' },
  unconfigured: { level: 'idle',  badge: '?',   label: 'Não configurado',               hint: 'Abra as opções da extensão e cole o token da API.' },
};
const COLORS = { ok: '#1e8e3e', warn: '#e37400', error: '#d93025', idle: '#80868b' };

async function getConfig() {
  const v = await chrome.storage.local.get(['baseUrl', 'token', 'notify']);
  return {
    baseUrl: String(v.baseUrl || 'http://127.0.0.1:4477').replace(/\/+$/, ''),
    token: v.token || '',
    notify: v.notify !== false, // on by default
  };
}

async function fetchJson(url, headers) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal, cache: 'no-store' });
    return { status: res.status, body: await res.json().catch(() => null) };
  } finally {
    clearTimeout(t);
  }
}

async function compute() {
  const cfg = await getConfig();
  const tabs = await chrome.tabs.query({ url: WA_URL }).catch(() => []);
  const detail = { baseUrl: cfg.baseUrl, waTabs: tabs.length, mode: null, tabAttached: null, waState: null };
  if (!cfg.token) return { key: 'unconfigured', detail };

  let health;
  try {
    health = await fetchJson(cfg.baseUrl + '/health');
  } catch (e) {
    return { key: 'server_down', detail: { ...detail, error: e.name === 'AbortError' ? 'timeout' : e.message } };
  }
  if (health.status !== 200 || !health.body?.ok) {
    return { key: 'server_down', detail: { ...detail, error: `HTTP ${health.status}` } };
  }
  const h = health.body;
  detail.mode = h.mode;
  detail.messages = h.messages ?? null;

  try {
    const auth = await fetchJson(cfg.baseUrl + '/contacts/aliases', { Authorization: 'Bearer ' + cfg.token });
    if (auth.status === 401) return { key: 'bad_token', detail };
  } catch (_) { /* health just answered; treat a blip here as non-fatal */ }

  // baileys mode: the service owns the socket, the tab is irrelevant.
  if (h.mode !== 'extension') return { key: h.connected ? 'connected' : 'needs_auth', detail };

  const ext = h.extension || {};
  detail.tabAttached = ext.tabAttached ?? null;
  detail.waState = ext.state ?? null;
  detail.stateAt = ext.at ?? null;

  if (!tabs.length) return { key: 'no_tab', detail };
  // Older servers don't send tabAttached; fall back to the reported state.
  if (ext.tabAttached === false) return { key: 'connecting', detail };
  if (h.connected) return { key: 'connected', detail };
  if (ext.state === 'stalled') return { key: 'stalled', detail };
  if (ext.state === 'logged_out') return { key: 'logged_out', detail };
  if (ext.state === 'needs_auth') return { key: 'needs_auth', detail };
  return { key: 'wa_loading', detail };
}

let running = null;
function refresh(reason) {
  // Coalesce bursts (tab events + pokes often arrive together).
  if (!running) running = doRefresh(reason).finally(() => { running = null; });
  return running;
}

async function doRefresh(reason) {
  let result;
  try { result = await compute(); }
  catch (e) { result = { key: 'server_down', detail: { error: String(e?.message || e) } }; }

  const st = STATES[result.key];
  await chrome.action.setBadgeText({ text: st.badge });
  await chrome.action.setBadgeBackgroundColor({ color: COLORS[st.level] });
  chrome.action.setBadgeTextColor?.({ color: '#ffffff' });
  await chrome.action.setTitle({ title: `WhatsApp Bridge — ${st.label}\n${st.hint}` });

  const prev = (await chrome.storage.session.get('status')).status;
  const now = Date.now();
  const status = {
    key: result.key, ...st, detail: result.detail, checkedAt: now, reason,
    // when the current state began (kept across checks while it's unchanged)
    since: prev?.key === result.key ? prev.since : now,
    notifiedKey: prev?.notifiedKey ?? null,
    lastOkAt: result.key === 'connected' ? now : prev?.lastOkAt ?? null,
  };
  status.notifiedKey = await maybeNotify(status);
  await chrome.storage.session.set({ status });
  return status;
}

// Notify once per degradation, only after it has lasted ≥ 45s (so a WhatsApp
// reconnect blip or a quick server restart doesn't pop anything), and only if
// we had been connected before (no nagging while you're still setting up).
const NOTIFY_AFTER_MS = 45000;
async function maybeNotify(status) {
  const cfg = await getConfig();
  if (status.key === 'connected') {
    if (status.notifiedKey && cfg.notify) {
      chrome.notifications.create('wab-status', {
        type: 'basic', iconUrl: 'icons/icon128.png', priority: 0,
        title: 'WhatsApp Bridge reconectado', message: 'Servidor e WhatsApp Web online de novo.',
      });
    }
    return null;
  }
  if (status.level === 'idle' || !status.lastOkAt) return status.notifiedKey;
  if (status.notifiedKey === status.key) return status.notifiedKey;
  if (Date.now() - status.since < NOTIFY_AFTER_MS) return status.notifiedKey;
  if (cfg.notify) {
    chrome.notifications.create('wab-status', {
      type: 'basic', iconUrl: 'icons/icon128.png', priority: 1,
      title: `WhatsApp Bridge: ${status.label}`, message: status.hint,
    });
  }
  return status.key;
}

chrome.notifications.onClicked.addListener(async (id) => {
  if (id !== 'wab-status') return;
  chrome.notifications.clear(id);
  const [tab] = await chrome.tabs.query({ url: WA_URL });
  if (tab) {
    chrome.tabs.update(tab.id, { active: true });
    chrome.windows.update(tab.windowId, { focused: true });
  } else {
    chrome.tabs.create({ url: 'https://web.whatsapp.com/' });
  }
});

// ── Triggers ──────────────────────────────────────────────────────────────────
function ensureAlarm() {
  chrome.alarms.get(ALARM, (a) => { if (!a) chrome.alarms.create(ALARM, { periodInMinutes: 0.5 }); });
}
chrome.runtime.onInstalled.addListener(() => { ensureAlarm(); refresh('installed'); });
chrome.runtime.onStartup.addListener(() => { ensureAlarm(); refresh('startup'); });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === ALARM) refresh('alarm'); });

const isWa = (url) => typeof url === 'string' && url.startsWith('https://web.whatsapp.com/');
chrome.tabs.onRemoved.addListener(() => refresh('tab-closed'));
chrome.tabs.onUpdated.addListener((_id, info, tab) => {
  if (info.status === 'complete' && isWa(tab.url)) refresh('tab-loaded');
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.baseUrl || changes.token)) refresh('config');
});

// bridge.js pokes on tab state change / SSE open+error; the popup asks for a
// fresh check and gets the status back.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'wab:poke') {
    // give the server a moment to register the status/stream before reading it
    setTimeout(() => refresh('poke:' + (msg.why || '')), 300);
    return false;
  }
  if (msg?.type === 'wab:refresh') {
    refresh('popup').then(sendResponse);
    return true; // async response
  }
  return false;
});

ensureAlarm();
refresh('worker-start');
