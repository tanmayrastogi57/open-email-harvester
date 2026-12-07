/* Persistent, top-frame email observer. Manual scans still use content.js. */
/* global OEHExtractor, OEHAutoScan, OEHFilters */
(() => {
  'use strict';
  if (globalThis.__oehAutoObserver) return;
  globalThis.__oehAutoObserver = true;
  const api = globalThis.browser || globalThis.chrome;
  const core = OEHAutoScan;
  const linkedin = core.isLinkedIn(location.href);
  const cards = 'article, .feed-shared-update-v2, .occludable-update, [data-view-name="feed-full-update"], [data-testid="feed-update"], [data-urn^="urn:li:activity:"], [data-urn^="urn:li:share:"], [data-urn^="urn:li:ugcPost:"], [data-id^="urn:li:activity:"], [componentkey*="update-card-focus"], [data-test-id*="post"], .jobs-search-results__list-item, .job_seen_beacon';
  const attrs = ['href', 'title', 'aria-label', 'alt', 'data-email', 'data-contact', 'data-mail', 'content', 'value', 'data-urn', 'data-id', 'data-company-name', 'class', 'aria-expanded', 'hidden'];
  const emailAttrs = attrs.slice(0, 9);
  const attrSelector = emailAttrs.map((a) => `[${a}]`).join(',');
  const skip = 'script, style, noscript, svg, canvas, template, textarea, input, [contenteditable="true"]';
  const authorSelector = '.update-components-actor__name, .feed-shared-actor__name, [data-test-id="actor-name"], [data-testid="post-author"], .author-name, .actor-name';
  const roleSelector = '.update-components-actor__description, .feed-shared-actor__description, [data-testid="post-author-headline"], .author-headline';
  const seen = new Set();
  const pending = new Map();
  let cache = new WeakMap();
  let expanded = new WeakMap();
  let timer = null;
  let working = false;
  let dirty = true;
  let fullScan = true;
  let genericDirty = true;
  const dirtyCards = new Set();
  let enabled = false;
  let ignored = OEHFilters.ignoredEmails();
  let refreshVersion = 0;
  let retryRefresh = false;
  let observing = false;
  let lastUrl = location.href;
  let lastTitle = document.title;
  let paused = false;

  const observer = new MutationObserver((changes) => {
    if (linkedin) {
      for (const change of changes) {
        const target = change.target.nodeType === 1 ? change.target : change.target.parentElement;
        const card = cardFor(target);
        if (card) dirtyCards.add(card);
        else genericDirty = true;
        for (const added of change.addedNodes || []) {
          if (added.nodeType !== 1) continue;
          const owner = cardFor(added);
          if (owner) dirtyCards.add(owner);
          else for (const child of added.querySelectorAll(cards)) { const root = cardFor(child); if (root) dirtyCards.add(root); }
        }
      }
    } else genericDirty = true;
    dirty = true; schedule();
  });
  function markDirty() { dirty = true; fullScan = true; genericDirty = true; schedule(); }
  function schedule() {
    if (!enabled || timer !== null || working) return;
    timer = setTimeout(() => { timer = null; void process(); }, 400);
  }
  function observe() {
    if (observing) return;
    observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: attrs });
    observing = true;
  }
  function stop() {
    observer.disconnect(); observing = false;
    if (timer !== null) clearTimeout(timer);
    timer = null; paused = false;
    cache = new WeakMap(); expanded = new WeakMap(); pending.clear(); seen.clear(); dirtyCards.clear(); dirty = true; fullScan = true; genericDirty = true;
  }
  async function refresh() {
    const version = ++refreshVersion;
    retryRefresh = false;
    // Stop reading immediately while a new policy is being checked.
    enabled = false;
    stop();
    try {
      const { settings = {} } = await api.storage.local.get('settings');
      if (version !== refreshVersion) return;
      ignored = OEHFilters.ignoredEmails(settings);
      if (settings.autoScan !== true || !core.matches(location.href, core.policy(settings))) return;
      const status = await api.runtime.sendMessage({ type: 'oehAutoStatus' });
      if (version !== refreshVersion) return;
      enabled = Boolean(status?.allowed || status?.feedBusy);
      retryRefresh = !status;
      if (enabled) { observe(); markDirty(); }
    } catch { if (version === refreshVersion) { enabled = false; stop(); retryRefresh = true; } }
  }
  function cardFor(el) {
    let card = el?.closest?.(cards) || null;
    // Nested wrappers for a single feed card should not generate a second source.
    while (card?.parentElement?.closest(cards)) card = card.parentElement.closest(cards);
    return card;
  }
  function textOf(el) { return typeof el?.innerText === 'string' ? el.innerText : el?.textContent || ''; }
  function field(el, selector, max) { return core.clean(textOf(el.querySelector(selector)), max); }
  function cardInfo(card) {
    const urns = [card, ...card.querySelectorAll('[data-urn], [data-id]')];
    let postUrl = '';
    for (const node of urns) {
      postUrl = core.urnPermalink(node.getAttribute('data-urn')) || core.urnPermalink(node.getAttribute('data-id'));
      if (postUrl) break;
    }
    if (!postUrl) {
      const links = [...card.querySelectorAll('a[href]')];
      const preferred = links.filter((a) => a.matches('[rel~="bookmark"]') || a.querySelector('time, [datetime]') || /^(?:view|open|link to) (?:this )?post|permalink/i.test(core.clean(a.getAttribute('aria-label') || textOf(a))));
      for (const a of [...preferred, ...links]) { postUrl = core.permalink(a.href, location.href); if (postUrl) break; }
    }
    const company = card.querySelector('[data-company-name], .company-name');
    return { postUrl: postUrl || location.href, isPostPermalink: Boolean(postUrl), authorName: field(card, authorSelector, 240) || field(card, 'a[href*="/in/"], a[href*="/company/"]', 240), authorRole: field(card, roleSelector, 500), authorCompany: core.clean(company?.getAttribute('data-company-name') || textOf(company), 240) };
  }
  function values(root, outsideCards) {
    const rows = [];
    for (const el of [root, ...root.querySelectorAll(attrSelector)]) {
      if (el.closest(skip) || (outsideCards && cardFor(el))) continue;
      for (const attr of emailAttrs) {
        const value = el.getAttribute(attr);
        if (!value) continue;
        if (attr === 'href' && /^mailto:/i.test(value)) {
          const address = value.slice(7).split('?')[0];
          try { rows.push(decodeURIComponent(address)); } catch { rows.push(address); }
        } else rows.push(value);
      }
    }
    return rows;
  }
  function visibleOutsideCards(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const parts = [];
    while (walker.nextNode()) {
      const el = walker.currentNode.parentElement;
      if (!el || el.closest(skip) || cardFor(el) || el.closest('[hidden], [aria-hidden="true"]')) continue;
      parts.push(walker.currentNode.nodeValue);
    }
    return parts.join(' ');
  }
  function capture(root, info, outsideCards = false) {
    const text = outsideCards ? visibleOutsideCards(root) : textOf(root);
    const attributes = values(root, outsideCards);
    const fingerprint = JSON.stringify([text, attributes, info, document.title]);
    if (cache.get(root) === fingerprint) return;
    const base = { ...info, pageUrl: location.href, pageTitle: document.title, site: core.host(location.href) };
    const emails = OEHExtractor.extractEmails([text, ...attributes].join('\n'));
    const textEmails = new Set(OEHExtractor.extractEmails(text));
    for (const email of emails) {
      if (OEHFilters.isIgnored(email, ignored)) continue;
      const nearby = textEmails.has(email) ? text : attributes.find((a) => OEHExtractor.extractEmails(a).includes(email)) || text;
      const item = { ...base, email, snippet: core.snippet(nearby, email) };
      // A generic page growing around a known email is not new evidence.
      // For cards, retain context improvements (including newly expanded text).
      const sig = root === document.body ? JSON.stringify([email, item.postUrl]) : core.signature(item);
      if (!seen.has(sig)) pending.set(sig, item);
    }
    cache.set(root, fingerprint);
  }
  function expandPosts() {
    if (!linkedin || document.visibilityState === 'hidden') return;
    let clicks = 0;
    for (const el of document.querySelectorAll('button, [role="button"]')) {
      if (clicks >= 4) break;
      if (!cardFor(el) || el.disabled || el.getAttribute('aria-disabled') === 'true' || el.getAttribute('aria-expanded') === 'true') continue;
      const label = core.clean(el.getAttribute('aria-label') || textOf(el));
      const visibleLabel = core.clean(textOf(el));
      const knownToggle = el.matches('.feed-shared-inline-show-more-text__see-more-less-toggle, [data-testid="show-more-text"], [data-test-id="show-more-text"]');
      const isMore = /^(?:[.\s…]*see more|show more)(?:$|[,.:]|\s+(?:of (?:this )?(?:post|text)|post text)$)/i.test(label) || /^(?:[.\s…]*see more|show more)$/i.test(visibleLabel);
      if (!isMore && !(knownToggle && !/see less|show less/i.test(label + ' ' + visibleLabel) && /more/i.test(label + ' ' + visibleLabel))) continue;
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      if (!r.width || !r.height || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth || style.visibility === 'hidden' || style.display === 'none') continue;
      const key = `${lastUrl}|${label}|${cardFor(el).getAttribute('data-urn') || ''}`;
      if (expanded.get(el) === key) continue;
      expanded.set(el, key); clicks++; el.click();
    }
  }
  async function process() {
    if (!enabled || working) return;
    working = true;
    const version = refreshVersion;
    let retry = false;
    try {
      const status = await api.runtime.sendMessage({ type: 'oehAutoStatus' });
      if (!enabled || version !== refreshVersion) return;
      if (!status?.allowed) {
        if (status?.feedBusy) { paused = true; dirty = true; }
        else if (status && status.allowed === false) { enabled = false; stop(); }
        else retry = true;
        return;
      }
      if (paused) { paused = false; dirty = true; fullScan = true; genericDirty = true; }
      if (lastUrl !== location.href || lastTitle !== document.title) {
        lastUrl = location.href; lastTitle = document.title; cache = new WeakMap(); expanded = new WeakMap(); dirty = true; fullScan = true; genericDirty = true;
      }
      expandPosts();
      if (dirty && document.body) {
        dirty = false;
        const roots = linkedin ? (fullScan ? [...document.querySelectorAll(cards)].filter((el) => cardFor(el) === el) : [...dirtyCards].filter((el) => el.isConnected && cardFor(el) === el)) : [];
        const scanGeneric = !linkedin || fullScan || genericDirty;
        dirtyCards.clear(); fullScan = false; genericDirty = false;
        for (const card of roots) capture(card, cardInfo(card));
        if (scanGeneric) capture(document.body, { postUrl: core.permalink(location.href, location.href) || location.href, isPostPermalink: Boolean(core.permalink(location.href, location.href)), authorName: '', authorRole: '', authorCompany: '' }, linkedin && Boolean(document.querySelector(cards)));
      }
      while (enabled && version === refreshVersion && pending.size) {
        const batch = [...pending.entries()].slice(0, 100);
        const result = await api.runtime.sendMessage({ type: 'oehAutoContacts', items: batch.map(([, item]) => item) });
        if (version !== refreshVersion) return;
        if (!result?.ok || result.ignored) { retry = true; break; }
        for (const [sig] of batch) { pending.delete(sig); seen.add(sig); }
        while (seen.size > 20000) seen.delete(seen.values().next().value);
      }
    } catch { retry = true; dirty = true; fullScan = true; genericDirty = true; }
    finally {
      working = false;
      // Failed/paused messages are retried by the heartbeat rather than a hot loop.
      if (enabled && !retry && !paused && (dirty || pending.size)) schedule();
    }
  }
  api.storage.onChanged.addListener((changes, area) => { if (area === 'local' && changes.settings) void refresh(); });
  api.runtime.onMessage.addListener((msg) => { if (msg.type === 'oehAutoWake') { void refresh(); } });
  addEventListener('scroll', () => { if (linkedin) schedule(); }, { passive: true, capture: true });
  addEventListener('popstate', markDirty);
  addEventListener('hashchange', markDirty);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) markDirty(); });
  setInterval(() => {
    if (retryRefresh) { void refresh(); return; }
    if (!enabled) return;
    if (lastUrl !== location.href || lastTitle !== document.title) dirty = true;
    if (dirty || pending.size || linkedin || paused) schedule();
  }, 1600);
  void refresh();
})();
