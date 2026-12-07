/* global OEHAutoScan */
const api = globalThis.browser || globalThis.chrome;
const DEFAULTS = { autoScan: false, syncEnabled: true, analysisEnabled: true, openDashboardOnStartup: true, bridgeUrl: 'http://127.0.0.1:8765', bridgeToken: '' };
const DEFAULT_SITES = ['linkedin.com', 'naukri.com', 'hirist.tech', 'wellfound.com', 'indeed.com'];
const ids = Object.keys(DEFAULTS);
let savedSettings = {};
function bridgeHeaders(settings) { const headers = {}; if (settings.bridgeToken) headers.Authorization = 'Bearer ' + settings.bridgeToken; return headers; }
async function currentSettings() { return Object.assign({}, DEFAULTS, (await api.storage.local.get('settings')).settings); }
function setBusy(id, busy, label) { const button = document.getElementById(id); button.disabled = busy; button.setAttribute('aria-busy', String(busy)); if (label) button.textContent = label; }
function renderGmailStatus(data) {
  const connected = Boolean(data.connected);
  const status = document.getElementById('gmailStatus');
  status.dataset.state = connected ? 'connected' : data.configured ? 'ready' : 'error';
  status.textContent = connected ? `Connected: ${data.email || 'Gmail account'}${data.lastSyncAt ? ` · Last sync ${data.lastSyncAt}` : ''}` : (data.configured ? 'Gmail OAuth is configured but no account is connected.' : 'Gmail OAuth is not configured on the bridge.');
  document.getElementById('connectGmail').textContent = connected ? 'Reconnect Gmail' : 'Connect Gmail';
  document.getElementById('syncGmail').textContent = 'Sync now';
  document.getElementById('disconnectGmail').textContent = 'Disconnect';
  document.getElementById('syncGmail').disabled = !connected;
  document.getElementById('disconnectGmail').disabled = !connected;
}
async function gmailStatus() {
  const settings = await currentSettings();
  try {
    const r = await fetch(settings.bridgeUrl.replace(/\/$/, '') + '/auth/gmail/status', { headers: bridgeHeaders(settings) });
    if (!r.ok) throw new Error('Status request failed');
    renderGmailStatus(await r.json());
  } catch { const status = document.getElementById('gmailStatus'); status.dataset.state = 'error'; status.textContent = 'Bridge unavailable. Start the local bridge and save settings.'; document.getElementById('connectGmail').textContent = 'Connect Gmail'; document.getElementById('syncGmail').textContent = 'Sync now'; document.getElementById('disconnectGmail').textContent = 'Disconnect'; document.getElementById('syncGmail').disabled = true; document.getElementById('disconnectGmail').disabled = true; }
}
function renderScope() { document.getElementById('allowlist').disabled = document.getElementById('allSites').checked; }
document.getElementById('allSites').onchange = renderScope;
(async () => {
  savedSettings = (await api.storage.local.get('settings')).settings || {};
  const s = Object.assign({}, DEFAULTS, savedSettings);
  for (const k of ids) { const e = document.getElementById(k); if (e.type === 'checkbox') e.checked = s[k]; else e.value = s[k]; }
  // Existing broad opt-ins keep their scope. New installations default to the
  // job-site allowlist, with the auto-scan toggle still off.
  document.getElementById('allSites').checked = s.allSites === true || (s.allSites !== false && !Array.isArray(s.allowlist) && s.autoScan === true);
  document.getElementById('allowlist').value = (Array.isArray(s.allowlist) ? s.allowlist : DEFAULT_SITES).join('\n');
  renderScope(); document.getElementById('save').disabled = false;
})();
document.getElementById('save').onclick = async () => {
  const s = { ...savedSettings };
  for (const k of ids) { const e = document.getElementById(k); s[k] = e.type === 'checkbox' ? e.checked : e.value.trim(); }
  s.allSites = document.getElementById('allSites').checked;
  s.allowlist = [...new Set(document.getElementById('allowlist').value.split(/[\n,]+/).map((h) => h.trim().toLowerCase().replace(/^\*\./, '').replace(/^www\./, '')).filter(Boolean))];
  const msg = document.getElementById('msg');
  if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/.test(s.bridgeUrl)) { msg.textContent = 'Bridge URL must be localhost.'; return; }
  const origins = OEHAutoScan.policy(s);
  if (!s.allSites && origins.length !== s.allowlist.length * 2) { msg.textContent = 'Enter valid domain names, without paths or protocols.'; return; }
  if (s.autoScan && !origins.length) { msg.textContent = 'Add at least one site or enable all sites.'; return; }
  const wanted = s.autoScan;
  try {
    // Request synchronously from the click handler before any awaited operation.
    const granted = wanted ? await api.permissions.request({ origins }) : false;
    const permissions = await api.permissions.getAll();
    s.autoScan = wanted && OEHAutoScan.grantedPatterns(s, permissions.origins).length > 0;
    await api.storage.local.set({ settings: s });
    savedSettings = s;
    document.getElementById('autoScan').checked = s.autoScan;
    msg.textContent = wanted && !s.autoScan ? 'Saved (auto-scan permission denied).' : wanted && !granted ? 'Saved (auto-scan limited to sites already granted).' : 'Saved.';
    // Scope is enforced even if a prior optional grant is still present. Do
    // not revoke site permissions that the separate feed scanner may need.
    await gmailStatus();
  } catch (e) { msg.textContent = String(e.message || e); }
};
document.getElementById('connectGmail').onclick = async () => {
  setBusy('connectGmail', true, 'Opening Gmail…');
  try { const s = await currentSettings(); await api.tabs.create({ url: s.bridgeUrl.replace(/\/$/, '') + '/auth/gmail/start' }); } catch (e) { document.getElementById('gmailStatus').textContent = String(e.message || e); setBusy('connectGmail', false, 'Connect Gmail'); }
};
document.getElementById('syncGmail').onclick = async () => {
  setBusy('syncGmail', true, 'Syncing…');
  try {
    const s = await currentSettings();
    const r = await fetch(s.bridgeUrl.replace(/\/$/, '') + '/outreach/sync', { method: 'POST', headers: bridgeHeaders(s) });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || 'Gmail sync failed');
    await gmailStatus();
  } catch (e) { document.getElementById('gmailStatus').textContent = String(e.message || e); } finally { await gmailStatus(); }
};
document.getElementById('disconnectGmail').onclick = async () => {
  setBusy('disconnectGmail', true, 'Disconnecting…');
  try { const s = await currentSettings(); await fetch(s.bridgeUrl.replace(/\/$/, '') + '/auth/gmail/disconnect', { method: 'POST', headers: bridgeHeaders(s) }); await gmailStatus(); } catch (e) { document.getElementById('gmailStatus').textContent = String(e.message || e); await gmailStatus(); }
};
gmailStatus();
setInterval(gmailStatus, 5000);
