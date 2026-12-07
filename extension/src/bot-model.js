/* Offline v2-compatible bot records, independent of the human contact schema. */
(function (root) {
  'use strict';
  const COLUMNS = ['id', 'email', 'name', 'company', 'role', 'post_url', 'page_title', 'snippet', 'site', 'first_seen', 'last_seen', 'seen_count', 'hiring_signal', 'location_tag', 'exp_min', 'status'];
  const clean = (s, max = 4096) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  function hashEmail(email) {
    let h = 0xcbf29ce484222325n;
    for (const byte of new TextEncoder().encode(String(email).toLowerCase())) {
      h ^= BigInt(byte);
      h = BigInt.asUintN(64, h * 0x100000001b3n);
    }
    return h.toString(16).padStart(16, '0');
  }
  function siteOf(url) {
    try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
  }
  function tags(snippet) {
    const s = clean(snippet, 300);
    const hiring_signal = /\b(?:hiring|we['’]?re hiring|share\s+(?:your\s+)?(?:cv|resume)|send\s+(?:cv|resume)|looking\s+for|openings?)\b/i.test(s);
    const location_tag = /\bremote\b/i.test(s) ? 'remote' : /\b(?:delhi|noida|gurugram|gurgaon|ncr)\b/i.test(s) ? 'ncr' : /\b(?:bengaluru|bangalore|mumbai|hyderabad|pune|india)\b/i.test(s) ? 'india' : /\b(?:usa|united states|u\.s\.a\.|us-based|u\.s\.)\b/i.test(s) ? 'us' : 'other';
    const years = s.match(/\b(\d{1,2})(?=\s*(?:\+\s*)?(?:yrs?\.?|years?\b|\+\s*years?\b))/i);
    return { hiring_signal, location_tag, exp_min: years ? years[1] : '' };
  }
  function normalize(raw, now = new Date().toISOString()) {
    const email = clean(raw?.email, 254).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) return null;
    const snippet = clean(raw.snippet, 300);
    const post_url = clean(raw.postUrl || raw.post_url || (Array.isArray(raw.sources) && raw.sources[0]) || raw.pageUrl || '');
    const first_seen = raw.first_seen || raw.createdAt || raw.timestamp || now;
    return {
      id: hashEmail(email), email, name: clean(raw.name || raw.authorName, 240),
      company: clean(raw.company || raw.authorCompany, 240), role: clean(raw.role || raw.authorRole, 500),
      post_url, page_title: clean(raw.pageTitle || raw.page_title, 1000), snippet,
      site: clean(raw.site || siteOf(post_url), 255), first_seen,
      last_seen: raw.last_seen || raw.timestamp || first_seen,
      seen_count: Math.max(1, Number.parseInt(raw.seen_count, 10) || 1),
      ...tags(snippet), status: clean(raw.status, 60) || 'new',
    };
  }
  function merge(oldItem, incoming, now = new Date().toISOString(), increment = true) {
    const next = normalize(incoming, now);
    const prev = normalize(oldItem, now);
    if (!next) return prev;
    if (!prev) return increment ? { ...next, last_seen: now, seen_count: 1 } : next;
    const pick = (key) => next[key] || prev[key];
    return { ...prev, name: pick('name'), company: pick('company'), role: pick('role'),
      post_url: pick('post_url'), page_title: pick('page_title'), snippet: pick('snippet'), site: pick('site'),
      first_seen: prev.first_seen, last_seen: increment ? now : prev.last_seen,
      seen_count: prev.seen_count + (increment ? 1 : 0), ...tags(pick('snippet')),
      status: increment ? prev.status : (clean(incoming.status, 60) || prev.status) };
  }
  function csvEscape(value) {
    let v = String(value ?? '');
    const dangerous = /^[=+@\-\t\r]/.test(v);
    v = v.replace(/\r\n|\r|\n/g, ' ');
    if (dangerous || /^[=+@\-\t\r]/.test(v)) v = "'" + v;
    return '"' + v.replace(/"/g, '""') + '"';
  }
  function toCSV(items) {
    return '\ufeff' + [COLUMNS, ...items.map((item) => COLUMNS.map((key) => item[key]))]
      .map((row) => row.map(csvEscape).join(',')).join('\r\n') + '\r\n';
  }
  function records(contacts, now = new Date().toISOString()) {
    const byEmail = new Map();
    for (const raw of contacts || []) {
      const rec = normalize(raw, now);
      if (!rec) continue;
      const prev = byEmail.get(rec.email);
      byEmail.set(rec.email, prev ? merge(prev, raw, now, false) : rec);
    }
    return [...byEmail.values()];
  }
  // Adapt the existing store without changing its normal merge or post-context rules.
  function mergeContacts(baseMerge, list, incoming, live, now = new Date().toISOString()) {
    const previous = new Map(records(list, now).map((r) => [r.email, r]));
    const deliveries = new Map();
    const prepared = (incoming || []).map((raw) => {
      const rec = normalize(raw, now);
      if (!rec) return raw;
      const batch = deliveries.get(rec.email) || [];
      batch.push(raw);
      deliveries.set(rec.email, batch);
      const item = { ...raw, email: rec.email, type: raw.type || 'email' };
      if (live && !item.createdAt) item.createdAt = now;
      if (!live) {
        item.id = rec.email;
        if (!item.domain) item.domain = rec.email.split('@')[1];
        if (!item.createdAt) item.createdAt = rec.first_seen;
        if (!item.postUrl && rec.post_url) item.postUrl = rec.post_url;
        if (!item.pageTitle && rec.page_title) item.pageTitle = rec.page_title;
        if (!item.sources?.length && rec.post_url) item.sources = [rec.post_url];
      }
      return item;
    });
    const result = baseMerge(list, prepared);
    for (const contact of result.list) {
      const email = normalize(contact, now)?.email;
      const batch = deliveries.get(email);
      if (!batch) continue;
      let state = previous.get(email);
      for (const [index, raw] of batch.entries()) {
        state = merge(state, raw, now, live && index === 0);
        // A repeated live candidate can enrich fields, but cannot change status.
        if (live && index > 0) state.status = previous.get(email)?.status || 'new';
      }
      if (live && !previous.has(email)) {
        state.first_seen = contact.createdAt || now;
        state.status = 'new';
      }
      for (const key of ['first_seen', 'last_seen', 'seen_count', 'status']) contact[key] = state[key];
      // The issue-01 preferred context wins. Fill missing fields for imported/legacy rows.
      if (!contact.postContexts?.length) {
        if (!contact.postUrl && state.post_url) contact.postUrl = state.post_url;
        if (!contact.pageTitle && state.page_title) contact.pageTitle = state.page_title;
        if (!contact.snippet && state.snippet) contact.snippet = state.snippet;
        if (!contact.site && state.site) contact.site = state.site;
      }
    }
    return result;
  }
  const model = { COLUMNS, hashEmail, siteOf, tags, normalize, merge, toCSV, records, mergeContacts };
  if (typeof module !== 'undefined' && module.exports) module.exports = model;
  else root.OEHBotModel = model;
})(globalThis);
