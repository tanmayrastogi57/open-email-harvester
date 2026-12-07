/* Pure contact-store logic (merge/dedupe/filter/CSV). Shared by extension and server. */
(function (root) {
  'use strict';
  function key(c) { return (c.email || c.phone || c.url || '').toLowerCase(); }

  // Preserve evidence from distinct posts, but keep each post's fields together.
  // A later render may add a permalink, a longer snippet, or author metadata.
  function mergeContext(prev, incoming) {
    const out = { ...prev };
    for (const field of ['postUrl', 'authorName', 'authorRole', 'authorCompany', 'pageTitle', 'site']) {
      if (incoming[field]) out[field] = incoming[field];
    }
    if (incoming.snippet && (!out.snippet || incoming.snippet.length >= out.snippet.length)) out.snippet = incoming.snippet;
    out.isPostPermalink = Boolean(prev.isPostPermalink || incoming.isPostPermalink);
    return out;
  }
  function mergePostContexts(prev, incoming) {
    if (!Array.isArray(incoming.postContexts) || !incoming.postContexts.length) return;
    const contexts = new Map((Array.isArray(prev.postContexts) ? prev.postContexts : []).filter((c) => c?.postUrl).map((c) => [c.postUrl, c]));
    for (const c of incoming.postContexts) {
      if (!c?.postUrl) continue;
      contexts.set(c.postUrl, mergeContext(contexts.get(c.postUrl) || {}, c));
    }
    // Prefer a real post URL over a search-page fallback. Keep a bounded history.
    const rows = [...contexts.values()];
    const preferred = rows.find((c) => c.postUrl === prev.postUrl && c.isPostPermalink) || rows.find((c) => c.isPostPermalink) || rows.find((c) => c.postUrl === prev.postUrl) || rows[0];
    if (!preferred) return;
    prev.postContexts = [preferred, ...rows.filter((c) => c !== preferred).slice(-19)];
    for (const field of ['postUrl', 'isPostPermalink', 'snippet', 'authorName', 'authorRole', 'authorCompany', 'site', 'pageTitle']) prev[field] = preferred[field] || (field === 'isPostPermalink' ? false : '');
    if (!prev.name && preferred.authorName) prev.name = preferred.authorName;
    if (!prev.role && preferred.authorRole) prev.role = preferred.authorRole;
    if ((!prev.company || prev.company === preferred.site) && preferred.authorCompany) prev.company = preferred.authorCompany;
  }

  function merge(list, incoming) {
    const map = new Map(list.map((c) => [key(c), c]));
    let added = 0;
    for (const c of incoming) {
      const k = key(c);
      if (!k) continue;
      const prev = map.get(k);
      if (prev) {
        prev.tags = [...new Set([...(prev.tags || []), ...(c.tags || [])])];
        prev.sources = [...new Set([...(prev.sources || []), ...(c.sources || [])])];
        prev.jobPostIds = [...new Set([...(prev.jobPostIds || []), ...(c.jobPostIds || [])])];
        if (!prev.name && c.name) prev.name = c.name;
        if (!prev.company && c.company) prev.company = c.company;
        if (!prev.role && c.role) prev.role = c.role;
        if (c.notes && !prev.notes) prev.notes = c.notes;
        if (!prev.validity && c.validity) prev.validity = c.validity;
        mergePostContexts(prev, c);
      } else {
        const next = Object.assign({ id: k, tags: [], sources: [], jobPostIds: [], notes: '', createdAt: new Date().toISOString() }, c);
        if (next.email) next.email = k;
        mergePostContexts(next, c);
        map.set(k, next);
        added++;
      }
    }
    return { list: [...map.values()], added };
  }

  function fromScan(scan) {
    const src = scan.url ? [scan.url] : [];
    const base = { pageTitle: scan.title, company: scan.domain, sources: src };
    return [
      ...scan.emails.map((e) => Object.assign({ type: 'email', email: e.email, name: e.name, domain: e.domain }, base)),
      ...scan.phones.map((p) => Object.assign({ type: 'phone', phone: p, domain: scan.domain }, base)),
      ...scan.socials.map((u) => Object.assign({ type: 'social', url: u, domain: scan.domain }, base)),
    ];
  }

  // A fresh capture owns only the links to that specific post. Keep the contact
  // itself, its notes, and associations with every other source.
  function reconcileJobLinks(contacts, jobs, aliases) {
    const observed = new Map();
    for (const job of jobs) {
      if (job?.captureHash && Array.isArray(job.contacts)) observed.set(job.id, new Set(job.contacts.map(key)));
    }
    let changed = false;
    for (const contact of contacts) {
      const value = key(contact);
      const keep = (id) => !observed.has(id) || observed.get(id).has(value);
      const links = contact.jobPostIds || [];
      const remaining = [...new Set(links.map((id) => aliases?.get(id) || id).filter(keep))];
      if (remaining.length !== links.length || remaining.some((id, i) => id !== links[i])) {
        contact.jobPostIds = remaining;
        changed = true;
      }
      if (aliases?.has(contact.sourcePostId)) {
        contact.sourcePostId = aliases.get(contact.sourcePostId);
        changed = true;
      }
      if (contact.sourcePostId && !keep(contact.sourcePostId)) {
        contact.sourcePostId = remaining[0] || null;
        changed = true;
      }
    }
    return changed;
  }

  function filter(list, q) {
    const opts = q || {};
    const s = (opts.query || '').toLowerCase();
    return list.filter((c) =>
      (!s || JSON.stringify(c).toLowerCase().includes(s)) &&
      (!opts.tag || (c.tags || []).includes(opts.tag)) &&
      (!opts.type || c.type === opts.type) &&
      (!opts.domain || c.domain === opts.domain));
  }

  function groupByDomain(list) {
    const g = {};
    for (const c of list) (g[c.domain || '(none)'] = g[c.domain || '(none)'] || []).push(c);
    return g;
  }

  const COLS = ['type', 'email', 'phone', 'url', 'name', 'domain', 'company', 'role', 'pageTitle', 'tags', 'notes', 'sources', 'jobPostIds', 'createdAt'];
  function csvCell(v) {
    const s = Array.isArray(v) ? v.join('|') : v == null ? '' : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function toCSV(list) {
    return [COLS.join(','), ...list.map((c) => COLS.map((k) => csvCell(c[k])).join(','))].join('\n');
  }
  function parseCSV(text) {
    const rows = [];
    let row = [], cell = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) {
        if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch;
      } else if (ch === '"') q = true;
      else if (ch === ',') { row.push(cell); cell = ''; } else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; } else if (ch !== '\r') cell += ch;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    const [head, ...body] = rows;
    return body.filter((r) => r.length > 1).map((r) => {
      const o = {};
      head.forEach((h, i) => { o[h] = ['tags', 'sources', 'jobPostIds'].includes(h) ? (r[i] ? r[i].split('|') : []) : r[i] || ''; });
      return o;
    });
  }

  const api = { merge, fromScan, reconcileJobLinks, filter, groupByDomain, toCSV, parseCSV, key };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.OEHStore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
