/* exported startFeedScan */
/* global api, readFeedPosts, linkedInPermalinkId, advanceFeed, looksLikeJobOpportunity, getSettings, getJobs, getContacts, mergeJobs, fallbackJob, analyzePostRemotely, OEHStore, OEHValidate, OEHFilters, syncToBridge, syncJobsToBridge */
const FEED_ALARM = 'resume-feed-scan';
const MAX_POSTS = 200;
const MAX_ADVANCES = 60;
const LOAD_WAIT_MS = 20000;
const isLinkedIn = (url) => /^https:\/\/(?:www\.)?linkedin\.com\//i.test(url || '');
function sameLinkedInPage(left, right) {
  try {
    const a = new URL(left); const b = new URL(right);
    return a.protocol === b.protocol && a.hostname.replace(/^www\./i, '') === b.hostname.replace(/^www\./i, '') &&
      a.pathname.replace(/\/+$/, '') === b.pathname.replace(/\/+$/, '');
  } catch { return false; }
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function feedStatus(run, phase, extra = {}) {
  return { phase, scanned: run.seen.length, analyzed: run.analyzed, modelAnalyzed: run.modelAnalyzed,
    modelCached: run.modelCached, contactsAdded: run.contactsAdded, jobPosts: run.jobPosts, errors: run.errors, ...extra };
}

async function checkpoint(run) {
  await api.storage.session.set({ feedRun: run, feedStatus: feedStatus(run, run.pending.length ? 'analyzing' : 'reading') });
}

async function startFeedScan(sourceId, options) {
  return navigator.locks.request('oeh-feed-start', async () => {
    if ((await api.storage.session.get('feedRun')).feedRun) return { started: false };
    const source = await api.tabs.get(sourceId);
    if (!isLinkedIn(source.url)) throw new Error('Open a LinkedIn feed or post search before scanning.');
    const days = Number(options.days) || 3;
    const run = { sourceId, tabId: sourceId, url: source.url, cutoff: Date.now() - days * 86400000,
      seen: [], pending: [], readingSource: true, advances: 0, control: '', recent: false, oldStreak: 0,
      analyzed: 0, modelAnalyzed: 0, modelCached: 0, jobPosts: 0, contactsAdded: 0, errors: 0 };
    run.aliases = {};
    run.legacyIds = {};
    for (const job of await getJobs()) {
      if (job.captureId) run.aliases['#' + job.captureId] = job.id;
      else {
        const permalinkId = linkedInPermalinkId(job.id, job.postType === 'comment');
        if (permalinkId && permalinkId !== job.id) run.aliases['#' + permalinkId] = job.id;
        if (/(?:^|:comment:)[\da-f]{8}$/.test(job.id)) run.legacyIds['#' + job.id] = true;
      }
    }
    try {
      await api.alarms.create(FEED_ALARM, { periodInMinutes: 1 });
      await checkpoint(run);
    } catch (error) {
      await finishFeed(run, error);
      throw error;
    }
    void resumeFeed();
    return { started: true };
  });
}

async function finishFeed(run, error) {
  await api.storage.session.set({ feedRun: null, feedStatus: feedStatus(run, error ? 'error' : 'done',
    { reason: error ? String(error.message || error) : run.reason }) });
}

async function analyzeNext(run) {
  const post = run.pending[0];
  const settings = await getSettings();
  const input = new TextEncoder().encode(JSON.stringify([post.text, post.links || []]));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  post.captureHash = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const useModel = settings.analysisEnabled && looksLikeJobOpportunity(post);
  const cached = useModel && (await getJobs()).find((job) =>
    String(job.id || job.postId) === post.postId && job.captureHash === post.captureHash && job.model && job.analysisStatus === 'analyzed');
  let result;
  if (cached) {
    result = { job: { ...cached, parentPostId: post.parentPostId ?? cached.parentPostId }, contacts: [] };
    run.modelCached++;
  } else if (useModel) {
    try {
      // A worker restart during a slow bridge request must not retry the same post forever.
      if (run.inFlight === post.postId) throw new Error('Local model request was interrupted');
      run.inFlight = post.postId;
      await checkpoint(run);
      result = await analyzePostRemotely(post, settings);
    } catch (error) {
      result = fallbackJob(post, String(error.message || error));
      run.errors++;
    }
    run.modelAnalyzed++;
  } else {
    result = fallbackJob(post, settings.analysisEnabled ? 'heuristic_skip' : null);
  }
  await navigator.locks.request('oeh-contacts', async () => {
    const ignored = OEHFilters.ignoredEmails(await getSettings());
    const items = OEHFilters.filterContacts(result.contacts, ignored).map((c) => c.email ? { ...c, validity: OEHValidate.validate(c.email).status } : c);
    const changes = {};
    const oldContacts = await getContacts();
    const cleanContacts = OEHFilters.filterContacts(oldContacts, ignored);
    if (cleanContacts.length !== oldContacts.length) changes.contacts = cleanContacts;
    if (result.job) {
      [result.job] = OEHFilters.filterJobs([result.job], ignored);
      result.job.captureHash = post.captureHash;
      if (post.captureId || result.job.id !== post.postId) result.job.captureId = post.captureId || post.postId;
      changes.jobPosts = OEHFilters.filterJobs(mergeJobs(await getJobs(), [result.job]), ignored);
      if (result.job.isJobPost) run.jobPosts++;
    }
    if (!cached) {
      const merged = OEHStore.merge(cleanContacts, items);
      OEHStore.reconcileJobLinks(merged.list, [result.job]);
      changes.contacts = merged.list;
      run.contactsAdded += merged.added;
    }
    if (Object.keys(changes).length) await api.storage.local.set(changes);
  });
  run.pending.shift();
  delete run.inFlight;
  run.analyzed++;
  await checkpoint(run);
}

async function readBatch(run) {
  const id = run.sourceId;
  const tab = await api.tabs.get(id);
  if (tab.status === 'loading') return null;
  if (!isLinkedIn(tab.url) || !sameLinkedInPage(tab.url, run.url) || /\/(?:login|authwall|checkpoint)(?:[/?]|$)/.test(new URL(tab.url).pathname)) {
    throw new Error('The source tab navigated away from the LinkedIn feed.');
  }
  const [loaded] = await api.scripting.executeScript({ target: { tabId: id }, files: ['src/feed-page.js'] });
  const target = loaded?.documentId ? { tabId: id, documentIds: [loaded.documentId] } : { tabId: id };
  const [frame] = await api.scripting.executeScript({ target, func: (...args) => readFeedPosts(...args),
    args: [run.seen, Math.min(8, MAX_POSTS - run.seen.length), run.url] });
  if (!Array.isArray(frame?.result)) throw new Error('Could not read posts in the scan tab.');
  return frame.result;
}

function queuePosts(run, posts) {
  function storedId(id, previousId) {
    if (!id) return null;
    const key = '#' + id;
    if (run.aliases?.[key]) return run.aliases[key];
    if (run.legacyIds?.['#' + previousId] && !run.legacyIds[key]) {
      delete run.legacyIds['#' + previousId];
      run.aliases[key] = previousId;
      return previousId;
    }
    return id;
  }
  for (const post of posts) {
    run.seen.push(post.postId);
    if (!post.postedAt || Date.parse(post.postedAt) >= run.cutoff) {
      const id = storedId(post.postId, post.previousId);
      if (id !== post.postId) {
        post.captureId = post.postId;
        post.postId = id;
      }
      if (post.parentPostId) post.parentPostId = storedId(post.parentPostId, post.previousParentId);
      delete post.previousId;
      delete post.previousParentId;
      run.pending.push(post);
      run.oldStreak = 0;
      if (post.postedAt) run.recent = true;
    } else if (run.recent) run.oldStreak++;
  }
  run.control = '';
  delete run.waitSince;
}

function tabMissing(error) {
  return /no tab with id|tab not found|invalid tab id/i.test(String(error?.message || error));
}

async function feedIsNavigating(tabId, error) {
  if (tabMissing(error)) return false;
  try {
    const tab = await api.tabs.get(tabId);
    return tab.status === 'loading' || /frame.*removed|document.*unloaded/i.test(String(error.message || error));
  } catch (lookupError) {
    if (tabMissing(lookupError)) return false;
    throw lookupError;
  }
}

async function captureNext(run) {
  let posts;
  try { posts = await readBatch(run); }
  catch (error) {
    if (tabMissing(error)) {
      run.reason = 'The LinkedIn tab was closed';
      await checkpoint(run);
      return;
    } else if (/source tab navigated away/i.test(String(error.message || error))) {
      run.reason = 'The LinkedIn tab navigated away from the feed';
      await checkpoint(run);
      return;
    } else if (await feedIsNavigating(run.sourceId, error)) posts = null;
    else throw error;
  }
  if (posts === null) {
    run.waitSince ||= Date.now();
    if (Date.now() - run.waitSince >= LOAD_WAIT_MS) run.reason = 'LinkedIn did not finish loading in time';
    if (!run.reason) await pause(1000);
    await checkpoint(run);
    return;
  }
  if (posts?.length) {
    queuePosts(run, posts);
    if (run.seen.length >= MAX_POSTS) run.reason = 'Post limit reached';
    else if (run.oldStreak >= 8) run.reason = 'Reached older posts';
  } else {
    run.waitSince ||= Date.now();
    if (Date.now() - run.waitSince >= LOAD_WAIT_MS) {
      if (posts === null) run.reason = 'Page load timed out';
      else if (run.advances >= MAX_ADVANCES) run.reason = 'Feed advance limit reached';
      else run.reason = 'No additional posts loaded for 20 seconds';
    } else if (posts !== null && run.advances < MAX_ADVANCES) {
      // A full-page Next link can replace the document before injection returns.
      const [frame] = await api.scripting.executeScript({ target: { tabId: run.sourceId }, func: advanceFeed, args: [run.control] })
        .catch(async (error) => {
          if (tabMissing(error)) {
            run.reason = 'The LinkedIn tab was closed';
            return [];
          }
          if (await feedIsNavigating(run.sourceId, error)) return [];
          throw error;
        });
      const action = frame?.result;
      if (!action || action.moved || (action.control && action.control !== run.control)) {
        run.advances++;
        run.waitSince = Date.now();
      }
      run.control = action?.control || '';
    }
    if (!run.reason) await pause(1000);
  }
  await checkpoint(run);
}

async function resumeFeed() {
  await navigator.locks.request('oeh-feed-worker', { ifAvailable: true }, async (lock) => {
    if (!lock) return;
    const { feedRun: run } = await api.storage.session.get('feedRun');
    if (!run) {
      await navigator.locks.request('oeh-feed-start', async () => {
        if (!(await api.storage.session.get('feedRun')).feedRun) await api.alarms.clear(FEED_ALARM);
      });
      return;
    }
    // Time spent with the worker suspended does not count as waiting for a page.
    if (run.waitSince) run.waitSince = Date.now();
    try {
      while (run.pending.length || !run.reason) {
        if (run.pending.length) await analyzeNext(run);
        else await captureNext(run);
      }
      await syncToBridge(await getContacts());
      await syncJobsToBridge(await getJobs());
      await finishFeed(run);
    } catch (error) { await finishFeed(run, error); }
  });
}
