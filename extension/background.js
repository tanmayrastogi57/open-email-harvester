/* exported mergeJobs, analyzePostRemotely, fallbackJob, looksLikeJobOpportunity */
/* global OEHExtractor, OEHValidate, OEHStore, OEHAutoScan, OEHFilters, startFeedScan, resumeFeed, FEED_ALARM, importScripts */
if (typeof importScripts === 'function' && typeof OEHExtractor === 'undefined') {
  importScripts('src/browser-shim.js', 'src/extractor.js', 'src/validate.js', 'src/store.js', 'src/filters.js', 'src/auto-scan-core.js', 'src/feed-page.js', 'src/feed-run.js');
}
const api = globalThis.browser || globalThis.chrome;
const DEFAULTS = { autoScan: false, syncEnabled: true, analysisEnabled: true, openDashboardOnStartup: true, bridgeUrl: 'http://127.0.0.1:8765', bridgeToken: '' };
const log = (...args) => console.info('[OEH]', ...args);
const AUTO_ID = 'oeh-auto-observer';
const AUTO_FILES = ['src/extractor.js', 'src/auto-scan-core.js', 'src/filters.js', 'observer.js'];

async function getSettings() {
  const saved = (await api.storage.local.get('settings')).settings || {};
  const settings = Object.assign({}, DEFAULTS, saved);
  if (!Object.prototype.hasOwnProperty.call(saved, 'syncEnabled')) settings.syncEnabled = true;
  if (!Object.prototype.hasOwnProperty.call(saved, 'analysisEnabled')) settings.analysisEnabled = true;
  settings.allSites = saved.allSites === true;
  settings.allowlist = Array.isArray(saved.allowlist) ? saved.allowlist : [...OEHAutoScan.DEFAULT_SITES];
  settings.ignoreList = [...OEHFilters.ignoredEmails(saved)];
  return settings;
}
async function getContacts() { return (await api.storage.local.get('contacts')).contacts || []; }
async function setContacts(list) { await api.storage.local.set({ contacts: list }); }
async function getJobs() { return (await api.storage.local.get('jobPosts')).jobPosts || []; }

// Purge persisted contact records and job contact lists under the shared lock.
async function purgeIgnored() {
  return navigator.locks.request('oeh-contacts', async () => {
    const ignored = OEHFilters.ignoredEmails(await getSettings());
    const contacts = await getContacts();
    const jobs = await getJobs();
    const cleanContacts = OEHFilters.filterContacts(contacts, ignored);
    const cleanJobs = OEHFilters.filterJobs(jobs, ignored);
    const changes = {};
    if (cleanContacts.length !== contacts.length) changes.contacts = cleanContacts;
    if (JSON.stringify(cleanJobs) !== JSON.stringify(jobs)) changes.jobPosts = cleanJobs;
    if (Object.keys(changes).length) await api.storage.local.set(changes);
  });
}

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
      const r = await fetch(base.replace(/\/$/, '') + '/health', { signal: AbortSignal.timeout(800), cache: 'no-store', redirect: 'error' });
      if (r.ok && (await r.json()).ok === true) return true;
    } catch { /* The bridge may still be starting. */ }
    if (i + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

async function openDashboardOnStartup() {
  const s = await getSettings();
  const base = bridgeBase(s);
  if (!s.openDashboardOnStartup || !base) return;
  if (!(await waitForBridge(base))) return;
  // Settings may have changed while waiting for the login service.
  const latest = await getSettings();
  if (latest.openDashboardOnStartup && bridgeBase(latest) === base) {
    await api.tabs.create({ url: base + '/outreach/dashboard' });
  }
}

async function syncToBridge(items, timeoutMs) {
  const s = await getSettings();
  const base = bridgeBase(s);
  if (!s.syncEnabled || !base) return { synced: false };
  items = OEHFilters.filterContacts(items, OEHFilters.ignoredEmails(s));
  if (!items.length) return { synced: false };
  try {
    const r = await fetch(base + '/contacts', { method: 'POST', headers: bridgeHeaders(s), body: JSON.stringify(items), ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}) });
    return { synced: r.ok };
  } catch (e) { return { synced: false, error: String(e) }; }
}

async function syncJobsToBridge(items) {
  const s = await getSettings();
  const base = bridgeBase(s);
  items = OEHFilters.filterJobs(items, OEHFilters.ignoredEmails(s));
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
  const candidates = OEHStore.fromScan(scan).map((c) => (c.email ? Object.assign(c, { validity: OEHValidate.validate(c.email).status }) : c));
  const { list, added, items } = await navigator.locks.request('oeh-contacts', async () => {
    const ignored = OEHFilters.ignoredEmails(await getSettings());
    const items = OEHFilters.filterContacts(candidates, ignored);
    const merged = OEHStore.merge(OEHFilters.filterContacts(await getContacts(), ignored), items);
    await setContacts(merged.list);
    return { ...merged, items };
  });
  const sync = await syncToBridge(items);
  return { scan: { url: scan.url, title: scan.title, emails: items.filter((c) => c.email).length, phones: scan.phones.length, socials: scan.socials.length }, added, total: list.length, sync };
}

// Use persistent registration for future navigations. Only the intersection of
// the user's policy and actual host grants is registered; no activeTab shortcut.
async function autoPatterns() {
  const [settings, permissions] = await Promise.all([getSettings(), api.permissions.getAll()]);
  return OEHAutoScan.grantedPatterns(settings, permissions.origins);
}
async function autoStatus(sender) {
  if (sender.id !== api.runtime.id || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id)) return { allowed: false };
  const url = sender.url || sender.tab.url || '';
  if (!OEHAutoScan.matches(url, await autoPatterns())) return { allowed: false };
  const { feedRun } = await api.storage.session.get('feedRun');
  const feedBusy = feedRun?.tabId === sender.tab.id || feedRun?.sourceId === sender.tab.id;
  return { allowed: !feedBusy, feedBusy };
}
function autoItem(row, sender) {
  if (!row || typeof row.email !== 'string' || row.email.length > 254) return null;
  const email = OEHExtractor.normalizeEmail(row.email);
  if (!OEHExtractor.extractEmails(email).includes(email)) return null;
  const validity = OEHValidate.validate(email).status;
  if (validity === 'invalid') return null;
  let url = sender.url || sender.tab.url;
  try {
    const captured = new URL(row.pageUrl);
    if (captured.origin === new URL(url).origin) url = captured.href;
  } catch { /* Use the trusted sender URL. */ }
  const site = OEHAutoScan.host(url);
  const permalink = OEHAutoScan.permalink(row.postUrl, url);
  const postUrl = permalink || url;
  const authorName = OEHAutoScan.clean(row.authorName, 240);
  const authorRole = OEHAutoScan.clean(row.authorRole, 500);
  const authorCompany = OEHAutoScan.clean(row.authorCompany, 240);
  const snippet = OEHAutoScan.clean(row.snippet, 300);
  const pageTitle = OEHAutoScan.clean(row.pageTitle, 500);
  const context = { postUrl, isPostPermalink: Boolean(permalink), snippet, authorName, authorRole, authorCompany, pageTitle, site };
  return { type: 'email', email, domain: email.split('@')[1], validity,
    name: authorName || OEHExtractor.guessName(email), role: authorRole, company: authorCompany,
    sources: [postUrl], ...context, postContexts: [context] };
}
async function ingestAuto(msg, sender) {
  if (!Array.isArray(msg.items) || msg.items.length > 100) return { ok: false, error: 'Invalid auto-scan batch' };
  // Same lock as startFeedScan prevents the feed run from starting between the
  // authorization check and the contact commit. Bridge I/O is outside locks.
  const result = await navigator.locks.request('oeh-feed-start', async () => {
    if (!(await autoStatus(sender)).allowed) return { ok: true, ignored: true };
    const candidates = msg.items.map((row) => autoItem(row, sender)).filter(Boolean);
    return navigator.locks.request('oeh-contacts', async () => {
      if (!(await autoStatus(sender)).allowed) return { ok: true, ignored: true };
      const ignored = OEHFilters.ignoredEmails(await getSettings());
      const items = OEHFilters.filterContacts(candidates, ignored);
      const old = await getContacts();
      const before = JSON.stringify(old);
      const merged = OEHStore.merge(OEHFilters.filterContacts(old, ignored), items);
      if (JSON.stringify(merged.list) !== before) await setContacts(merged.list);
      return { ok: true, added: merged.added, total: merged.list.length, items };
    });
  });
  const { items, ...reply } = result;
  // Do not make local capture depend on localhost being available.
  if (items?.length) {
    // Wait outside the storage locks, with a short deadline so an
    // unavailable bridge cannot stall continuous scanning.
    await syncToBridge(items, 4000);
  }
  return reply;
}
async function reconcileAuto() {
  return navigator.locks.request('oeh-auto-registration', async () => {
    const matches = await autoPatterns();
    const existing = (await api.scripting.getRegisteredContentScripts({ ids: [AUTO_ID] }))[0];
    if (existing && (!matches.length || JSON.stringify([...existing.matches].sort()) !== JSON.stringify(matches) || JSON.stringify(existing.js) !== JSON.stringify(AUTO_FILES))) {
      await api.scripting.unregisterContentScripts({ ids: [AUTO_ID] });
    }
    if (matches.length && (!existing || JSON.stringify([...existing.matches].sort()) !== JSON.stringify(matches) || JSON.stringify(existing.js) !== JSON.stringify(AUTO_FILES))) {
      await api.scripting.registerContentScripts([{ id: AUTO_ID, matches, js: AUTO_FILES, runAt: 'document_idle', allFrames: false, persistAcrossSessions: true }]);
    }
    // Registration does not inject into pages already open when settings change.
    const tabs = await api.tabs.query({});
    await Promise.allSettled(tabs.filter((tab) => Number.isInteger(tab.id)).map(async (tab) => {
      if (OEHAutoScan.matches(tab.url || '', matches)) {
        try { await api.scripting.executeScript({ target: { tabId: tab.id }, files: AUTO_FILES }); } catch { /* Restricted or navigating page. */ }
      }
      try { await api.tabs.sendMessage(tab.id, { type: 'oehAutoWake' }, { frameId: 0 }); } catch { /* No observer in this tab. */ }
    }));
  });
}
function refreshAutoRegistration() { void reconcileAuto().catch((e) => log('auto registration error', String(e.message || e))); }
api.runtime.onInstalled.addListener(refreshAutoRegistration);
api.runtime.onInstalled.addListener(() => {
  void (async () => {
    const saved = (await api.storage.local.get('settings')).settings || {};
    // Persist new policy fields without overwriting unrelated settings.
    if (typeof saved.allSites !== 'boolean' || !Array.isArray(saved.allowlist) || !Array.isArray(saved.ignoreList)) {
      await api.storage.local.set({ settings: { ...saved, allSites: saved.allSites === true, allowlist: Array.isArray(saved.allowlist) ? saved.allowlist : [...OEHAutoScan.DEFAULT_SITES], ignoreList: [...OEHFilters.ignoredEmails(saved)] } });
    }
    await purgeIgnored();
  })().catch((e) => log('ignore-list initialization error', String(e.message || e)));
});
api.runtime.onStartup.addListener(refreshAutoRegistration);
api.permissions.onAdded.addListener(refreshAutoRegistration);
api.permissions.onRemoved.addListener(refreshAutoRegistration);
api.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) {
    refreshAutoRegistration();
    void purgeIgnored().catch((e) => log('ignore-list cleanup error', String(e.message || e)));
  }
  if (area === 'session' && changes.feedRun) {
    const previous = changes.feedRun.oldValue;
    const next = changes.feedRun.newValue;
    if (previous?.tabId === next?.tabId && previous?.sourceId === next?.sourceId) return;
    const ids = new Set([previous?.tabId, previous?.sourceId, next?.tabId, next?.sourceId].filter(Number.isInteger));
    for (const id of ids) void api.tabs.sendMessage(id, { type: 'oehAutoWake' }, { frameId: 0 }).catch(() => {});
  }
});

api.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === FEED_ALARM) void resumeFeed();
});

api.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    if (msg.type === 'oehAutoStatus') return autoStatus(sender);
    if (msg.type === 'oehAutoContacts') return ingestAuto(msg, sender);
    if (msg.type === 'scan') return scanTab(msg.tabId);
    if (msg.type === 'scanFeed') return startFeedScan(msg.tabId, msg.options || {});
    if (msg.type === 'syncAll') return { contacts: await syncToBridge(await getContacts()), jobs: await syncJobsToBridge(await getJobs()) };
    return null;
  })().then(reply, (e) => { log('message error', { type: msg.type, error: String(e.message || e) }); reply({ error: String(e.message || e) }); });
  return true;
});

// The Linux user service or Windows startup task launches the bridge.
// Open the dashboard only after a successful health check.
api.runtime.onStartup.addListener(() => openDashboardOnStartup().catch(() => {}));

api.commands && api.commands.onCommand.addListener(async (cmd) => {
  if (cmd !== 'scan-page') return;
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (tab) scanTab(tab.id).catch(() => {});
});
