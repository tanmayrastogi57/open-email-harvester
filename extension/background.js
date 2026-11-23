/* exported mergeJobs, analyzePostRemotely, fallbackJob, looksLikeJobOpportunity */
/* global OEHExtractor, OEHValidate, OEHStore, startFeedScan, resumeFeed, FEED_ALARM, importScripts */
if (typeof importScripts === 'function' && typeof OEHExtractor === 'undefined') {
  importScripts('src/browser-shim.js', 'src/extractor.js', 'src/validate.js', 'src/store.js', 'src/feed-page.js', 'src/feed-run.js');
}
const api = globalThis.browser || globalThis.chrome;
const DEFAULTS = { autoScan: false, syncEnabled: true, analysisEnabled: true, openDashboardOnStartup: true, bridgeUrl: 'http://127.0.0.1:8765', bridgeToken: '' };
const log = (...args) => console.info('[OEH]', ...args);

async function getSettings() {
  const saved = (await api.storage.local.get('settings')).settings || {};
  const settings = Object.assign({}, DEFAULTS, saved);
  if (!Object.prototype.hasOwnProperty.call(saved, 'syncEnabled')) settings.syncEnabled = true;
  if (!Object.prototype.hasOwnProperty.call(saved, 'analysisEnabled')) settings.analysisEnabled = true;
  return settings;
}
async function getContacts() { return (await api.storage.local.get('contacts')).contacts || []; }
async function setContacts(list) { await api.storage.local.set({ contacts: list }); }
async function getJobs() { return (await api.storage.local.get('jobPosts')).jobPosts || []; }

function mergeJobs(list, incoming) {
  const map = new Map(list.map((job) => [String(job.id || job.postId || job.sourceUrl || ''), job]));
  for (const job of incoming || []) {
    const key = String(job.id || job.postId || '');
    if (!key) continue;
    const previous = map.get(key) || {};
    map.set(key, Object.assign({}, previous, job, {
      requiredSkills: [...new Set([...(previous.requiredSkills || []), ...(job.requiredSkills || [])])],
      preferredSkills: [...new Set([...(previous.preferredSkills || []), ...(job.preferredSkills || [])])],
      evidence: job.evidence && job.evidence.length ? job.evidence : (previous.evidence || []),
      contacts: Array.isArray(job.contacts) && (job.captureHash || job.contacts.length) ? job.contacts : (previous.contacts || []),
    }));
  }
  return [...map.values()];
}

function bridgeBase(settings) {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/.test(settings.bridgeUrl) ? settings.bridgeUrl.replace(/\/$/, '') : '';
}
function bridgeHeaders(settings) {
  const headers = { 'Content-Type': 'application/json' };
  if (settings.bridgeToken) headers.Authorization = 'Bearer ' + settings.bridgeToken;
  return headers;
}

async function waitForBridge(base, attempts = 12) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      const r = await fetch(base.replace(/\/$/, '') + '/health', { signal: AbortSignal.timeout(800) });
      if (r.ok) return true;
    } catch { /* The bridge may still be starting. */ }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

async function openDashboardOnStartup() {
  const s = await getSettings();
  const base = bridgeBase(s);
  if (!s.openDashboardOnStartup || !base) return;
  if (await waitForBridge(base)) await api.tabs.create({ url: base + '/outreach/dashboard' });
}

async function syncToBridge(items) {
  const s = await getSettings();
  const base = bridgeBase(s);
  if (!s.syncEnabled || !base) return { synced: false };
  try {
    const r = await fetch(base + '/contacts', { method: 'POST', headers: bridgeHeaders(s), body: JSON.stringify(items) });
    return { synced: r.ok };
  } catch (e) { return { synced: false, error: String(e) }; }
}

async function syncJobsToBridge(items) {
  const s = await getSettings();
  const base = bridgeBase(s);
  if (!s.syncEnabled || !base || !items.length) return { synced: false };
  try {
    const r = await fetch(base + '/jobs', { method: 'POST', headers: bridgeHeaders(s), body: JSON.stringify(items) });
    return { synced: r.ok };
  } catch (e) { return { synced: false, error: String(e) }; }
}

async function analyzePostRemotely(post, settings) {
  const base = bridgeBase(settings);
  if (!base) throw new Error('Bridge URL must be localhost');
  const r = await fetch(base + '/jobs/analyze', { method: 'POST', headers: bridgeHeaders(settings), body: JSON.stringify({ post }) });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `Job analysis failed (${r.status})`);
  return body;
}

function fallbackJob(post, error) {
  const scan = OEHExtractor.extractAll({ url: post.sourceUrl, title: post.title, text: post.text, links: post.links });
  const contacts = OEHStore.fromScan(scan).map((c) => Object.assign(c, { sourcePostId: post.postId, jobPostIds: [post.postId] }));
  const jobContacts = contacts.map(({ type, email, phone, url, name }) => ({ type, email, phone, url, name }));
  return {
    job: { id: post.postId, postId: post.postId, parentPostId: post.parentPostId, sourceUrl: post.sourceUrl, source: 'linkedin', postType: post.postType, postedAt: post.postedAt, postedAtText: post.postedAtText, author: post.author, isJobPost: false, contacts: jobContacts, evidence: [], confidence: { overall: 0 }, analysisStatus: error === 'heuristic_skip' ? 'skipped' : (error ? 'model_unavailable' : 'not_requested'), analysisError: error && error !== 'heuristic_skip' ? error : null, updatedAt: new Date().toISOString() },
    contacts,
  };
}

function looksLikeJobOpportunity(post) {
  const text = String(post.text || '').toLowerCase();
  const hiring = /\b(hiring|hire|job|jobs|opening|opportunity|position|role|career|recruit|vacanc|interview|apply|joiners?|resume|cv|referral|developer|engineer|designer|analyst|intern(ship)?|freelance|contract)\b/.test(text);
  const requirements = /\b(experience|years?|skills?|required|location|remote|onsite|on-site|hybrid|salary|lpa|rate|contract|full[- ]?time|w2|c2c|notice period|availability|dm|contact|email|phone)\b/.test(text);
  return hiring && requirements;
}

async function scanTab(tabId) {
  const [res] = await api.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  if (!res || !res.result) throw new Error('Could not read this page');
  const scan = OEHExtractor.extractAll(res.result);
  const items = OEHStore.fromScan(scan).map((c) => (c.email ? Object.assign(c, { validity: OEHValidate.validate(c.email).status }) : c));
  const { list, added } = await navigator.locks.request('oeh-contacts', async () => {
    const merged = OEHStore.merge(await getContacts(), items);
    await setContacts(merged.list);
    return merged;
  });
  const sync = await syncToBridge(items);
  return { scan: { url: scan.url, title: scan.title, emails: scan.emails.length, phones: scan.phones.length, socials: scan.socials.length }, added, total: list.length, sync };
}

api.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === FEED_ALARM) void resumeFeed();
});

api.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    if (msg.type === 'scan') return scanTab(msg.tabId);
    if (msg.type === 'scanFeed') return startFeedScan(msg.tabId, msg.options || {});
    if (msg.type === 'syncAll') return { contacts: await syncToBridge(await getContacts()), jobs: await syncJobsToBridge(await getJobs()) };
    return null;
  })().then(reply, (e) => { log('message error', { type: msg.type, error: String(e.message || e) }); reply({ error: String(e.message || e) }); });
  return true;
});

// The Windows per-user startup task launches the bridge. This listener waits
// briefly for it and opens the local dashboard when Chrome starts.
api.runtime.onStartup.addListener(() => openDashboardOnStartup().catch(() => {}));

api.commands && api.commands.onCommand.addListener(async (cmd) => {
  if (cmd !== 'scan-page') return;
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (tab) scanTab(tab.id).catch(() => {});
});

// Auto-scan only runs when the user enabled it AND granted optional host permission.
api.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.status !== 'complete' || !/^https?:/.test(tab.url || '')) return;
  const s = await getSettings();
  if (!s.autoScan || (await api.storage.session.get('feedRun')).feedRun?.tabId === tabId) return;
  const ok = await api.permissions.contains({ origins: ['<all_urls>'] });
  if (ok) scanTab(tabId).catch(() => {});
});
