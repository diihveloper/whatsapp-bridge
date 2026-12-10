'use strict';
const $ = (id) => document.getElementById(id);

function set(id, text, level) {
  const el = $(id);
  el.textContent = text;
  el.className = 'v ' + (level || '');
}

function ago(ts) {
  if (!ts) return '';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return `há ${s}s`;
  if (s < 3600) return `há ${Math.round(s / 60)} min`;
  return `há ${Math.round(s / 3600)} h`;
}

const WA_STATE = {
  connected: ['conectado', 'ok'],
  needs_auth: ['pedindo QR / login', 'warn'],
  logged_out: ['deslogado', 'warn'],
  no_tab: ['sem aba ligada', 'warn'],
  unknown: ['aba sem status (recarregue)', 'warn'],
  loading: ['carregando', 'warn'],
  stalled: ['travado: não captura', 'error'],
};

function render(s) {
  if (!s) return;
  const d = s.detail || {};
  $('dot').className = 'dot ' + s.level;
  $('label').textContent = s.label;
  $('hint').textContent = s.hint + (s.key !== 'connected' && s.since ? ` (${ago(s.since)})` : '');

  const serverUp = !['server_down', 'unconfigured'].includes(s.key);
  if (s.key === 'unconfigured') set('server', 'não configurado', 'idle');
  else set('server', serverUp ? `online${d.mode ? ` (${d.mode})` : ''}` : `offline${d.error ? ` — ${d.error}` : ''}`, serverUp ? 'ok' : 'error');

  if (s.key === 'unconfigured') set('token', 'ausente', 'idle');
  else if (s.key === 'bad_token') set('token', 'recusado', 'error');
  else if (serverUp) set('token', 'ok', 'ok');
  else set('token', '—', 'idle');

  if (d.mode === 'baileys') {
    set('tab', 'não necessária', 'idle');
  } else {
    const tabs = d.waTabs ?? 0;
    if (!tabs) set('tab', 'fechada', 'warn');
    else if (d.tabAttached === false) set('tab', 'aberta, sem ligação', 'warn');
    else if (d.tabAttached) set('tab', tabs > 1 ? `ligada (${tabs} abertas!)` : 'ligada', tabs > 1 ? 'warn' : 'ok');
    else set('tab', 'aberta', serverUp ? 'ok' : 'idle');
  }

  if (!serverUp || s.key === 'bad_token') set('wa', '—', 'idle');
  else if (s.key === 'connected') set('wa', 'conectado', 'ok');
  else {
    const [txt, lvl] = WA_STATE[d.waState] || [d.waState || 'desconhecido', 'warn'];
    set('wa', txt, lvl);
  }

  $('checked').textContent = s.checkedAt ? `verificado ${ago(s.checkedAt)}` : '';
}

async function check() {
  $('check').disabled = true;
  try { render(await chrome.runtime.sendMessage({ type: 'wab:refresh' })); }
  finally { $('check').disabled = false; }
}

chrome.storage.session.get('status').then(({ status }) => render(status));
chrome.storage.session.onChanged.addListener((c) => { if (c.status) render(c.status.newValue); });
check();

$('check').onclick = check;
$('options').onclick = () => chrome.runtime.openOptionsPage();
$('openWa').onclick = async () => {
  const [tab] = await chrome.tabs.query({ url: 'https://web.whatsapp.com/*' });
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: 'https://web.whatsapp.com/' });
  }
  window.close();
};
chrome.storage.local.get('notify').then(({ notify }) => { $('notify').checked = notify !== false; });
$('notify').onchange = (e) => chrome.storage.local.set({ notify: e.target.checked });
