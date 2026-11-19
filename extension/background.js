/* global OEHExtractor, OEHValidate, OEHStore, importScripts */
if (typeof importScripts === 'function' && typeof OEHExtractor === 'undefined') {
  importScripts('src/browser-shim.js', 'src/extractor.js', 'src/validate.js', 'src/store.js');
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
async function setJobs(list) { await api.storage.local.set({ jobPosts: list }); }

function mergeJobs(list, incoming) {
  const map = new Map(list.map((job) => [String(job.id || job.sourceUrl || ''), job]));
  for (const job of incoming || []) {
    const key = String(job.id || job.sourceUrl || '');
    if (!key) continue;
    const previous = map.get(key) || {};
    map.set(key, Object.assign({}, previous, job, {
      requiredSkills: [...new Set([...(previous.requiredSkills || []), ...(job.requiredSkills || [])])],
      preferredSkills: [...new Set([...(previous.preferredSkills || []), ...(job.preferredSkills || [])])],
      evidence: job.evidence && job.evidence.length ? job.evidence : (previous.evidence || []),
      contacts: job.contacts && job.contacts.length ? job.contacts : (previous.contacts || []),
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
  return {
    job: { id: post.postId, postId: post.postId, sourceUrl: post.sourceUrl, source: 'linkedin', postType: post.postType, postedAt: post.postedAt, postedAtText: post.postedAtText, author: post.author, isJobPost: false, contacts: [], evidence: [], confidence: { overall: 0 }, analysisStatus: error === 'heuristic_skip' ? 'skipped' : (error ? 'model_unavailable' : 'not_requested'), analysisError: error && error !== 'heuristic_skip' ? error : null, updatedAt: new Date().toISOString() },
    contacts,
  };
}

function looksLikeJobOpportunity(post) {
  const text = String(post.text || '').toLowerCase();
  const hiring = /\b(hiring|hire|job|jobs|opening|opportunity|position|role|career|recruit|vacanc|interview|apply|joiners?|resume|cv|referral|developer|engineer|designer|analyst|intern(ship)?|freelance|contract)\b/.test(text);
  const requirements = /\b(experience|years?|skills?|required|location|remote|onsite|on-site|hybrid|salary|lpa|rate|contract|full[- ]?time|w2|c2c|notice period|availability|dm|contact|email|phone)\b/.test(text);
  return hiring && requirements;
}

/* Runs in the page. It captures bounded, deduplicated post snapshots and scrolls incrementally. */
async function crawlFeedInPage(options) {
  const opts = Object.assign({ days: 3, maxPosts: 200, maxScrolls: 60, pauseMs: 450 }, options || {});
  const cutoff = Date.now() - Number(opts.days) * 86400000;
  const primarySelectors = [
    'div.feed-shared-update-v2',
    'div[data-urn*="activity"]',
    'div[data-id*="urn:li:activity"]',
    'div[data-test-id*="post"]',
    'div[id^="expanded"][id*="FeedType"]',
    '[role="listitem"][componentkey*="update-card-focus"]',
  ];
  const commentSelectors = ['.comments-comment-item', 'article.comments-comment-entity', '[data-test-id="comment"]'];
  const seen = new Map();
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const simpleHash = (value) => { let h = 2166136261; for (const ch of String(value)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619); return ('00000000' + (h >>> 0).toString(16)).slice(-8); };
  const clean = (value, max = 30000) => String(value || '').replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
  const dateFromText = (value) => {
    const text = String(value || '').trim().toLowerCase();
    const match = text.match(/^(\d+)\s*(m|min|h|hr|d|day|w|week|mo|month|y|yr|year)s?\b/);
    if (match) {
      const amount = Number(match[1]);
      const units = { m: 60000, min: 60000, h: 3600000, hr: 3600000, d: 86400000, day: 86400000, w: 604800000, week: 604800000, mo: 2592000000, month: 2592000000, y: 31536000000, yr: 31536000000, year: 31536000000 };
      return new Date(Date.now() - amount * (units[match[2]] || 0)).toISOString();
    }
    if (/^yesterday\b/.test(text)) return new Date(Date.now() - 86400000).toISOString();
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  };
  const timestamp = (node) => {
    const time = node.querySelector('time[datetime], time, [datetime]');
    let raw = time?.getAttribute('datetime') || time?.innerText || time?.getAttribute('aria-label') || time?.getAttribute('title') || '';
    if (!raw) {
      const match = String(node.innerText || '').match(/(?:^|\n)\s*(\d+\s*(?:m|min|h|hr|d|day|w|week|mo|month|y|yr|year)s?|yesterday)\s*[•·]/i);
      raw = match ? match[1] : '';
    }
    return { raw: clean(raw, 120), iso: dateFromText(raw) };
  };
  const linkFor = (node) => [...node.querySelectorAll('a[href]')].map((a) => a.href).find((href) => /linkedin\.com\/(posts|feed\/update|feed\/share|pulse|groups\/[^/]+\/\?[^#]*highlightedUpdateUrn|activity:)/i.test(href)) || '';
  const authorFor = (node) => {
    if (!node) return '';
    const candidates = [...node.querySelectorAll('.update-components-actor__name, [data-test-id="actor-name"], a[href*="/in/"], a[href*="/company/"], a[href*="/groups/"]')];
    return clean(candidates.map((candidate) => candidate.innerText).find((value) => clean(value, 300)) || '', 300);
  };
  const classify = (node, text) => {
    const lower = text.toLowerCase();
    if (node.matches('[data-sponsored], .feed-shared-update-v2--is-sponsored') || /\bsponsored\b|\bpromoted\b/.test(lower)) return 'sponsored';
    if (/\breposted\b|\breposted this\b|\breshared\b/.test(lower)) return 'repost';
    return 'original';
  };
  const toItem = (node, parent) => {
    const text = clean(node.innerText, 30000);
    if (text.length < 30) return null;
    const time = timestamp(node);
    const link = linkFor(node) || linkFor(parent || node);
    const urn = node.getAttribute('data-urn') || node.getAttribute('data-id') || link;
    const baseId = urn || simpleHash(text.slice(0, 400));
    const isComment = commentSelectors.some((selector) => node.matches(selector));
    const postId = isComment ? `${parent?.getAttribute('data-urn') || link || 'feed'}:comment:${simpleHash(text)}` : baseId;
    return { postId, sourceUrl: link || location.href, title: document.title, postType: isComment ? 'comment' : classify(node, text), postedAt: time.iso, postedAtText: time.raw, author: authorFor(node) || authorFor(parent), text, links: [...node.querySelectorAll('a[href]')].map((a) => a.href).slice(0, 100) };
  };
  const collect = () => {
    const nodes = [];
    const selector = primarySelectors.join(',');
    document.querySelectorAll(selector).forEach((node) => nodes.push({ node, parent: null }));
    document.querySelectorAll(commentSelectors.join(',')).forEach((node) => nodes.push({ node, parent: node.closest(selector) }));
    let added = 0;
    for (const pair of nodes) {
      const item = toItem(pair.node, pair.parent);
      if (!item || seen.has(item.postId)) continue;
      seen.set(item.postId, item); added++;
    }
    return added;
  };
  let recentSeen = false; let olderStreak = 0; let idle = 0;
  for (let i = 0; i < Number(opts.maxScrolls) && seen.size < Number(opts.maxPosts); i += 1) {
    const before = seen.size;
    const added = collect();
    const newly = added ? [...seen.values()].slice(-added) : [];
    let oldNow = 0;
    for (const item of newly) {
      if (item.postedAt && Date.parse(item.postedAt) >= cutoff) recentSeen = true;
      if (item.postedAt && Date.parse(item.postedAt) < cutoff) oldNow++;
    }
    if (recentSeen && oldNow) olderStreak += oldNow;
    else if (added) olderStreak = 0;
    if (recentSeen && olderStreak >= 8 && i >= 2) break;
    window.scrollBy(0, Math.max(window.innerHeight * 0.85, 650));
    await sleep(Number(opts.pauseMs));
    if (seen.size === before) idle++; else idle = 0;
    if (idle >= 8) break;
  }
  return { posts: [...seen.values()], cutoff: new Date(cutoff).toISOString(), scanned: seen.size, oldestSeen: [...seen.values()].map((x) => x.postedAt).filter(Boolean).sort()[0] || null };
}

async function scanTab(tabId) {
  const [res] = await api.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  if (!res || !res.result) throw new Error('Could not read this page');
  const scan = OEHExtractor.extractAll(res.result);
  const items = OEHStore.fromScan(scan).map((c) => (c.email ? Object.assign(c, { validity: OEHValidate.validate(c.email).status }) : c));
  const { list, added } = OEHStore.merge(await getContacts(), items);
  await setContacts(list);
  const sync = await syncToBridge(items);
  return { scan: { url: scan.url, title: scan.title, emails: scan.emails.length, phones: scan.phones.length, socials: scan.socials.length }, added, total: list.length, sync };
}

async function scanFeed(tabId, options) {
  log('scanFeed started', { tabId, options });
  const tab = await api.tabs.get(tabId);
  if (!/^https?:\/\/(?:www\.)?linkedin\.com\//i.test(tab?.url || '')) {
    throw new Error('Open a LinkedIn feed or LinkedIn post search page before scanning posts.');
  }
  const [res] = await api.scripting.executeScript({ target: { tabId }, func: crawlFeedInPage, args: [options] });
  const crawl = res?.result;
  if (!crawl) throw new Error('Could not read the feed');
  log('feed captured', { scanned: crawl.scanned, posts: crawl.posts.length, oldestSeen: crawl.oldestSeen });
  const settings = await getSettings();
  let jobs = await getJobs();
  let contacts = await getContacts();
  const cutoff = Date.parse(crawl.cutoff);
  const candidates = crawl.posts.filter((post) => !post.postedAt || Date.parse(post.postedAt) >= cutoff);
  const modelCandidates = candidates.filter(looksLikeJobOpportunity);
  const cachedIds = new Set(jobs.filter((job) => job.model && job.analysisStatus === 'analyzed').map((job) => String(job.id || job.postId)));
  const uncachedModelCount = modelCandidates.filter((post) => !cachedIds.has(String(post.postId))).length;
  let analyzed = 0; let modelAnalyzed = 0; let modelCached = 0; let skippedModel = 0; let jobPosts = 0; let errors = 0; let contactsAdded = 0;
  for (const post of candidates) {
    const useModel = settings.analysisEnabled && looksLikeJobOpportunity(post);
    const cached = jobs.find((job) => String(job.id || job.postId) === String(post.postId) && job.model && job.analysisStatus === 'analyzed');
    const useCached = useModel && Boolean(cached);
    if (useModel) {
      if (useCached) modelCached++;
      else {
        modelAnalyzed++;
        log('analyzing post', { index: modelAnalyzed, total: uncachedModelCount, postId: post.postId, postType: post.postType });
        api.runtime.sendMessage({ type: 'scanProgress', phase: 'analyzing', current: modelAnalyzed, total: uncachedModelCount, postId: post.postId }).catch(() => {});
      }
    } else {
      skippedModel++;
    }
    let result;
    try { result = useCached ? { job: cached, contacts: [] } : (useModel ? await analyzePostRemotely(post, settings) : fallbackJob(post, settings.analysisEnabled ? 'heuristic_skip' : null)); }
    catch (e) { errors++; log('model error', { postId: post.postId, error: String(e.message || e) }); result = fallbackJob(post, String(e.message || e)); }
    if (result.job) { jobs = mergeJobs(jobs, [result.job]); jobPosts += result.job.isJobPost ? 1 : 0; }
    if (result.contacts?.length) {
      const merged = OEHStore.merge(contacts, result.contacts.map((c) => c.email ? Object.assign(c, { validity: OEHValidate.validate(c.email).status }) : c));
      contacts = merged.list; contactsAdded += merged.added;
    }
    await setJobs(jobs); await setContacts(contacts); analyzed++;
  }
  const syncContacts = await syncToBridge(contacts);
  const syncJobs = await syncJobsToBridge(jobs);
  log('scanFeed complete', { scanned: crawl.scanned, analyzed, modelAnalyzed, modelCached, skippedModel, jobPosts, contactsAdded, errors });
  return { scanned: crawl.scanned, candidates: candidates.length, analyzed, modelAnalyzed, modelCached, skippedModel, modelEnabled: Boolean(settings.analysisEnabled), jobPosts, contactsAdded, errors, skippedOld: crawl.posts.length - candidates.length, oldestSeen: crawl.oldestSeen, sync: { contacts: syncContacts, jobs: syncJobs } };
}

api.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    if (msg.type === 'scan') return scanTab(msg.tabId);
    if (msg.type === 'scanFeed') return scanFeed(msg.tabId, msg.options || {});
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
  if (!s.autoScan) return;
  const ok = await api.permissions.contains({ origins: ['<all_urls>'] });
  if (ok) scanTab(tabId).catch(() => {});
});
