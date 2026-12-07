/* Shared contact filtering; usable in extension scripts and node:test. */
(function (root) {
  'use strict';
  const DEFAULT_IGNORE_LIST = Object.freeze(['tanmayrastogi57@gmail.com']);
  const normalizeEmail = (value) => typeof value === 'string' ? value.trim().toLowerCase() : '';
  function normalizeIgnoreList(values) {
    return [...new Set((Array.isArray(values) ? values : String(values || '').split(/\r?\n/)).map(normalizeEmail).filter(Boolean))];
  }
  function ignoredEmails(settings = {}) {
    return new Set(normalizeIgnoreList(Array.isArray(settings.ignoreList) ? settings.ignoreList : DEFAULT_IGNORE_LIST));
  }
  function isIgnored(email, ignored) {
    const normalized = normalizeEmail(email);
    return Boolean(normalized && ignored.has(normalized));
  }
  function filterContacts(items, ignored) {
    return (Array.isArray(items) ? items : []).filter((item) => !isIgnored(typeof item === 'string' ? item : item?.email, ignored));
  }
  function filterJobs(items, ignored) {
    return (Array.isArray(items) ? items : []).map((job) => Array.isArray(job?.contacts)
      ? { ...job, contacts: filterContacts(job.contacts, ignored) } : job);
  }
  const api = { DEFAULT_IGNORE_LIST, normalizeIgnoreList, ignoredEmails, isIgnored, filterContacts, filterJobs };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.OEHFilters = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
