/* Shared auto-scan policy and capture helpers; usable from node:test. */
(function (root) {
  'use strict';
  const DEFAULT_SITES = Object.freeze(['linkedin.com', 'naukri.com', 'hirist.tech', 'wellfound.com', 'indeed.com']);
  const clean = (value, max = 300) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
  function host(value) {
    try { return new URL(value).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
  }
  function isLinkedIn(value) { const h = host(value); return h === 'linkedin.com' || h.endsWith('.linkedin.com'); }
  function localHost(h) { return /^(?:localhost|127(?:\.\d+){3}|\[::1\])(?::\d+)?$/.test(h); }
  function domain(value) {
    const h = String(value || '').trim().toLowerCase().replace(/^\*\./, '').replace(/^www\./, '');
    return /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(h) && !localHost(h) ? h : '';
  }
  function policy(settings) {
    if (settings.allSites === true) return ['http://*/*', 'https://*/*'];
    return [...new Set((Array.isArray(settings.allowlist) ? settings.allowlist : DEFAULT_SITES).map(domain).filter(Boolean))].flatMap((h) => [`http://*.${h}/*`, `https://*.${h}/*`]);
  }
  function parse(pattern) {
    const m = /^(https?|\*):\/\/([^/]+)\/.*$/.exec(pattern);
    return m ? { schemes: m[1] === '*' ? ['http', 'https'] : [m[1]], h: m[2].toLowerCase() } : null;
  }
  function covers(pattern, h) {
    return pattern === '*' || (pattern.startsWith('*.') ? h === pattern.slice(2) || h.endsWith('.' + pattern.slice(2)) : pattern === h);
  }
  function intersection(a, b) {
    if (a === '*' || a === b) return b;
    if (b === '*') return a;
    if (a.startsWith('*.') && covers(a, b.replace(/^\*\./, ''))) return b;
    if (b.startsWith('*.') && covers(b, a.replace(/^\*\./, ''))) return a;
    return '';
  }
  function grantedPatterns(settings, origins) {
    if (!settings.autoScan) return [];
    const grants = (origins || []).flatMap((p) => p === '<all_urls>' ? ['http://*/*', 'https://*/*'] : [p]).map(parse).filter(Boolean);
    const out = new Set();
    for (const wanted of policy(settings).map(parse).filter(Boolean)) {
      for (const grant of grants) {
        const h = intersection(wanted.h, grant.h);
        if (!h || localHost(h)) continue;
        for (const scheme of wanted.schemes) if (grant.schemes.includes(scheme)) out.add(`${scheme}://${h}/*`);
      }
    }
    return [...out].sort();
  }
  function matches(url, patterns) {
    try {
      const u = new URL(url);
      return !localHost(u.hostname) && patterns.some((p) => { const m = parse(p); return m && m.schemes.includes(u.protocol.slice(0, -1)) && covers(m.h, u.hostname.toLowerCase()); });
    } catch { return false; }
  }
  function permalink(url, pageUrl) {
    if (!isLinkedIn(pageUrl)) return '';
    try {
      const u = new URL(url, pageUrl);
      if (!/^https?:$/.test(u.protocol) || !isLinkedIn(u.href)) return '';
      const path = u.pathname.replace(/\/+$/, '');
      if (!/^\/(?:feed\/(?:update|share)|posts|pulse)\/[^/]+$/i.test(path)) return '';
      return `https://www.linkedin.com${path}/`;
    } catch { return ''; }
  }
  function urnPermalink(urn) {
    return /^urn:li:(?:activity|share|ugcPost):\d+$/.test(urn || '') ? `https://www.linkedin.com/feed/update/${urn}/` : '';
  }
  function snippet(text, email) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    const lower = value.toLowerCase();
    const direct = lower.indexOf(email.toLowerCase());
    const pos = direct >= 0 ? direct : lower.indexOf(email.toLowerCase().split('@')[0]);
    return value.slice(Math.max(0, pos - 130), Math.max(0, pos - 130) + 300);
  }
  function signature(item) {
    return JSON.stringify([item.email, item.postUrl, item.authorName, item.authorRole, item.authorCompany, item.snippet, item.pageTitle]);
  }
  const api = { DEFAULT_SITES, clean, host, isLinkedIn, policy, grantedPatterns, matches, permalink, urnPermalink, snippet, signature };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.OEHAutoScan = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
