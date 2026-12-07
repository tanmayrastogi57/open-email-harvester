/* global OEHAutoScan, OEHFilters */
const api = globalThis.browser || globalThis.chrome;
const DEFAULTS = { autoScan: false, syncEnabled: true, analysisEnabled: true, openDashboardOnStartup: true, bridgeUrl: 'http://127.0.0.1:8765', bridgeToken: '' };
const ids = Object.keys(DEFAULTS);
let savedSettings = {};
function bridgeHeaders(settings) { const headers = {}; if (settings.bridgeToken) headers.Authorization = 'Bearer ' + settings.bridgeToken; return headers; }
async function currentSettings() { return Object.assign({}, DEFAULTS, (await api.storage.local.get('settings')).settings); }
function bridgeBase(settings) { return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/.test(settings.bridgeUrl) ? settings.bridgeUrl.replace(/\/$/, '') : ''; }
function statusText(id, state, message) {
  const element = document.getElementById(id);
  // Avoid announcing identical status text every five seconds.
  if (element.dataset.state !== state) element.dataset.state = state;
  if (element.textContent !== message) element.textContent = message;
}
let statusGeneration = 0;
let gmailBusy = false;
function gmailButtons(configured, connected) {
  document.getElementById('connectGmail').disabled = gmailBusy || !configured;
  document.getElementById('syncGmail').disabled = gmailBusy || !connected;
  document.getElementById('disconnectGmail').disabled = gmailBusy || !connected;
  document.getElementById('connectGmail').textContent = connected ? 'Reconnect Gmail' : 'Connect Gmail';
  document.getElementById('syncGmail').textContent = 'Sync now';
  document.getElementById('disconnectGmail').textContent = 'Disconnect';
}
function renderGmailStatus(data) {
  const configured = data.configured === true;
  const connected = configured && data.connected === true;
  statusText('gmailStatus', connected ? 'connected' : configured ? 'ready' : 'error', connected ? `Connected: ${data.email || 'Gmail account'}${data.lastSyncAt ? ` · Last sync ${data.lastSyncAt}` : ''}` : (configured ? 'Gmail OAuth is configured but no account is connected.' : 'Gmail OAuth is not configured on the bridge.'));
  gmailButtons(configured, connected);
}
function renderUnavailable(message) {
  statusText('bridgeStatus', 'error', message);
  statusText('modelStatus', 'error', 'Model status unavailable while the bridge is offline.');
  statusText('gmailStatus', 'error', 'Bridge unavailable. Start the local bridge and save settings.');
  document.getElementById('openBridgeDashboard').disabled = true;
  gmailButtons(false, false);
}
async function gmailStatus() {
  if (gmailBusy) return;
  const generation = ++statusGeneration;
  const isCurrent = () => generation === statusGeneration && !gmailBusy;
  const settings = await currentSettings();
  const base = bridgeBase(settings);
  if (!isCurrent()) return;
  if (!base) { renderUnavailable('Bridge unavailable. Save a valid localhost URL.'); return; }
  try {
    const r = await fetch(base + '/health', { signal: AbortSignal.timeout(2000), cache: 'no-store', redirect: 'error' });
    if (!r.ok || (await r.json()).ok !== true) throw new Error('Health check failed');
  } catch {
    if (isCurrent()) renderUnavailable('Bridge unavailable. Start the local bridge (npm run bridge or autostart).');
    return;
  }
  if (!isCurrent()) return;
  statusText('bridgeStatus', 'connected', `Bridge online: ${base}`);
  statusText('modelStatus', 'checking', 'Model readiness not checked. Open the dashboard and use Check model health. A running bridge does not mean a model is available.');
  document.getElementById('openBridgeDashboard').disabled = false;
  try {
    const r = await fetch(base + '/auth/gmail/status', { headers: bridgeHeaders(settings), signal: AbortSignal.timeout(2000), cache: 'no-store', redirect: 'error' });
    if (r.status === 401 || r.status === 403) throw new Error('Gmail status unauthorized. Check the saved bridge token.');
    if (!r.ok) throw new Error('Gmail status request failed.');
    const data = await r.json();
    if (isCurrent()) renderGmailStatus(data);
  } catch (e) {
    if (!isCurrent()) return;
    statusText('gmailStatus', 'error', `Bridge online, but Gmail status unavailable. ${e.message || e}`);
    gmailButtons(false, false);
  }
}
async function runGmailAction(action) {
  if (gmailBusy) return;
  gmailBusy = true;
  ++statusGeneration;
  gmailButtons(false, false);
  let error;
  try {
    const s = await currentSettings();
    const base = bridgeBase(s);
    if (!base) throw new Error('Bridge URL must be localhost.');
    if (action === 'connect') {
      await api.tabs.create({ url: base + '/auth/gmail/start' });
    } else {
      const endpoint = action === 'sync' ? '/outreach/sync' : '/auth/gmail/disconnect';
      const r = await fetch(base + endpoint, { method: 'POST', headers: bridgeHeaders(s), redirect: 'error' });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || 'Gmail request failed');
    }
  } catch (e) { error = String(e.message || e); }
  finally {
    gmailBusy = false;
    await gmailStatus();
    if (error) statusText('gmailStatus', 'error', error);
  }
}
function renderScope() { document.getElementById('allowlist').disabled = document.getElementById('allSites').checked; }
document.getElementById('allSites').onchange = renderScope;
(async () => {
  savedSettings = (await api.storage.local.get('settings')).settings || {};
  const s = Object.assign({}, DEFAULTS, savedSettings);
  for (const k of ids) { const e = document.getElementById(k); if (e.type === 'checkbox') e.checked = s[k]; else e.value = s[k]; }
  // Only a previously explicit all-sites choice is preserved.
  document.getElementById('allSites').checked = s.allSites === true;
  document.getElementById('allowlist').value = (Array.isArray(s.allowlist) ? s.allowlist : OEHAutoScan.DEFAULT_SITES).join('\n');
  document.getElementById('ignoreList').value = [...OEHFilters.ignoredEmails(s)].join('\n');
  renderScope(); document.getElementById('save').disabled = false;
})();
document.getElementById('save').onclick = async () => {
  const s = { ...savedSettings };
  for (const k of ids) { const e = document.getElementById(k); s[k] = e.type === 'checkbox' ? e.checked : e.value.trim(); }
  s.allSites = document.getElementById('allSites').checked;
  s.ignoreList = OEHFilters.normalizeIgnoreList(document.getElementById('ignoreList').value);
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
document.getElementById('openBridgeDashboard').onclick = async () => {
  const base = bridgeBase(await currentSettings());
  if (base) await api.tabs.create({ url: base + '/outreach/dashboard' });
};
document.getElementById('connectGmail').onclick = () => runGmailAction('connect');
document.getElementById('syncGmail').onclick = () => runGmailAction('sync');
document.getElementById('disconnectGmail').onclick = () => runGmailAction('disconnect');
gmailStatus();
setInterval(gmailStatus, 5000);
