'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const M = require('../extension/src/bot-model.js');
const S = require('../extension/src/store.js');
const F = require('../extension/src/filters.js');
const T1 = '2026-01-01T00:00:00.000Z';
const T2 = '2026-01-02T00:00:00.000Z';
const T3 = '2026-01-03T00:00:00.000Z';

test('FNV-1a 64-bit IDs are stable and case-insensitive', () => {
  assert.equal(M.hashEmail('test@example.com'), '67d72223300e8928');
  assert.equal(M.hashEmail('TEST@EXAMPLE.COM'), '67d72223300e8928');
  assert.match(M.hashEmail('a@x.io'), /^[a-f0-9]{16}$/);
});

test('normalization maps issue-01 context and derives v2 tags', () => {
  const r = M.normalize({ email: ' TEST@Example.com ', createdAt: T1, pageTitle: 'Jobs', sources: ['https://www.linkedin.com/search'], postUrl: 'https://www.linkedin.com/posts/123', snippet: 'Hiring remote developers in Noida with 3+ years', authorName: 'Recruiter' }, T2);
  assert.deepEqual(Object.keys(r), M.COLUMNS);
  assert.equal(r.email, 'test@example.com');
  assert.equal(r.post_url, 'https://www.linkedin.com/posts/123');
  assert.equal(r.page_title, 'Jobs');
  assert.equal(r.site, 'linkedin.com');
  assert.equal(r.first_seen, T1);
  assert.equal(r.last_seen, T1);
  assert.equal(r.hiring_signal, true);
  assert.equal(r.location_tag, 'remote');
  assert.equal(r.exp_min, '3');
  assert.equal(r.name, 'Recruiter');
  assert.equal(r.status, 'new');
  assert.equal(M.normalize({ phone: '123' }, T1), null);
  assert.equal(M.normalize({ email: 'invalid' }, T1), null);
  assert.equal(M.normalize({ email: 'x@y.io' }, T1).post_url, '');
  assert.equal(M.normalize({ email: 'x@y.io', sources: ['https://example.com'] }, T1).post_url, 'https://example.com');
  for (const [text, tag] of [['Noida', 'ncr'], ['Mumbai', 'india'], ['USA', 'us'], ['Paris', 'other']]) assert.equal(M.tags(text).location_tag, tag);
});

test('merge preserves first_seen and status; imports do not increment', () => {
  const old = M.normalize({ email: 'a@x.io', status: 'applied', seen_count: 7, snippet: 'Hiring in Delhi' }, T1);
  const live = M.merge(old, { email: 'A@X.IO', status: 'new', snippet: '' }, T2);
  assert.equal(live.first_seen, T1);
  assert.equal(live.last_seen, T2);
  assert.equal(live.seen_count, 8);
  assert.equal(live.status, 'applied');
  assert.equal(live.location_tag, 'ncr');
  const imported = M.merge(live, { email: 'a@x.io', status: 'replied', seen_count: 99 }, T3, false);
  assert.equal(imported.status, 'replied');
  assert.equal(imported.seen_count, 8);
  assert.equal(imported.last_seen, T2);
  assert.equal(M.merge(imported, { email: 'a@x.io', status: '  ' }, T3, false).status, 'replied');
});

test('CSV is BOM-prefixed, quoted, CRLF and formula-safe; empty export has header', () => {
  const row = { ...M.normalize({ email: 'a@x.io' }, T1), name: '=SUM(1,2)', company: '+x', role: '-x', snippet: 'Hi "there"\nnext\rline', page_title: '@x', site: '\tx', status: '\rx' };
  const csv = M.toCSV([row]);
  assert.ok(csv.startsWith('\ufeff' + M.COLUMNS.map((s) => `"${s}"`).join(',') + '\r\n'));
  assert.ok(csv.endsWith('\r\n'));
  const [back] = S.parseCSV(csv.slice(1));
  assert.equal(back.name, "'=SUM(1,2)");
  assert.equal(back.company, "'+x");
  assert.equal(back.role, "'-x");
  assert.equal(back.page_title, "'@x");
  assert.equal(back.site, "'\tx");
  assert.equal(back.status, "' x");
  assert.equal(back.snippet, 'Hi "there" next line');
  assert.equal(back.hiring_signal, 'false');
  assert.equal(M.toCSV([]).split('\r\n').length, 2);
  assert.equal(typeof JSON.parse(JSON.stringify(row)).hiring_signal, 'boolean');
});

test('real store adapter counts once per delivery, retains context and imports status', () => {
  const first = M.mergeContacts(S.merge, [], [{ email: 'a@x.io', tags: ['lead'] }, { email: 'A@X.IO' }, { phone: '123', type: 'phone' }], true, T1);
  assert.equal(first.added, 2);
  assert.equal(first.list[0].seen_count, 1);
  const context = { postUrl: 'https://linkedin.com/posts/123', isPostPermalink: true, snippet: 'Hiring in Delhi' };
  const second = M.mergeContacts(S.merge, first.list, [{ email: 'a@x.io', postContexts: [context] }, { email: 'A@X.IO' }], true, T2);
  const [record] = M.records(second.list, T2);
  assert.equal(record.seen_count, 2);
  assert.equal(record.first_seen, T1);
  assert.equal(record.last_seen, T2);
  assert.equal(record.post_url, context.postUrl);
  assert.equal(record.snippet, context.snippet);
  assert.deepEqual(second.list[0].tags, ['lead']);
  const csv = M.toCSV([{ ...record, status: 'applied', seen_count: 20 }]);
  const imported = M.mergeContacts(S.merge, second.list, S.parseCSV(csv.slice(1)), false, T3);
  assert.equal(imported.list[0].status, 'applied');
  assert.equal(imported.list[0].seen_count, 2);
  assert.equal(imported.list[0].last_seen, T2);
  const live = M.mergeContacts(S.merge, imported.list, [{ email: 'a@x.io' }], true, T3);
  assert.equal(live.list[0].status, 'applied');
  assert.equal(live.list[0].seen_count, 3);
  assert.equal(M.records(live.list, T3).length, 1);
  assert.equal(S.toCSV(live.list).split('\n')[0], 'type,email,phone,url,name,domain,company,role,pageTitle,tags,notes,sources,jobPostIds,createdAt');
});

test('new imported bot records keep supplied timestamps and counters', () => {
  const row = M.normalize({ email: 'a@x.io', first_seen: T1, last_seen: T2, seen_count: 12, status: 'sent', post_url: 'https://example.com/post', page_title: 'Job' }, T3);
  const { list } = M.mergeContacts(S.merge, [], S.parseCSV(M.toCSV([row]).slice(1)), false, T3);
  assert.equal(list[0].id, 'a@x.io');
  assert.equal(list[0].type, 'email');
  assert.deepEqual(M.records(list, T3), [row]);
});

function makeEvent() {
  const listeners = new Set();
  return { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn), emit: (...args) => { for (const fn of listeners) fn(...args); } };
}
function workerHarness(initial) {
  let contacts = initial;
  let queue = Promise.resolve();
  let failCSV = false;
  const downloads = [];
  const warnings = [];
  const storageChanged = makeEvent();
  const startup = makeEvent();
  const installed = makeEvent();
  const api = {
    storage: { local: { get: async () => ({ contacts }), set: async (items) => { if (Object.prototype.hasOwnProperty.call(items, 'contacts')) contacts = items.contacts; } }, onChanged: storageChanged },
    runtime: { onStartup: startup, onInstalled: installed },
    downloads: {
      onChanged: makeEvent(),
      download: async (opts) => { downloads.push(opts); if (failCSV && opts.filename.endsWith('.csv')) throw new Error('disk full'); return downloads.length; },
      search: async () => [{ state: 'complete' }],
      cancel: async () => {},
    },
  };
  const lockQueues = new Map();
  const context = { chrome: api, OEHStore: { ...S }, OEHBotModel: M, OEHFilters: F, TextEncoder, btoa, setTimeout, clearTimeout,
    console: { warn: (...args) => warnings.push(args) }, navigator: { locks: { request: (name, fn) => {
      const prev = lockQueues.get(name) || Promise.resolve();
      const work = prev.catch(() => {}).then(fn);
      lockQueues.set(name, work);
      queue = queue.catch(() => {}).then(() => work);
      return work;
    } } } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../extension/bot-worker.js'), 'utf8'), context);
  return { downloads, warnings, startup, installed, set: (items) => { contacts = items; storageChanged.emit({ contacts: { newValue: items } }, 'local'); }, fail: (value) => { failCSV = value; }, flush: async () => { await queue.catch(() => {}); await new Promise((resolve) => setImmediate(resolve)); } };
}
const content = (opts) => Buffer.from(opts.url.split(',')[1], 'base64').toString('utf8');

test('worker exports both files on install, contact change and clear, without bridge', async () => {
  const h = workerHarness([{ email: 'a@x.io', createdAt: T1, name: 'José' }]);
  h.installed.emit();
  await h.flush();
  assert.deepEqual(h.downloads.map((d) => d.filename), ['email_harvester/emails.csv', 'email_harvester/emails.json']);
  for (const d of h.downloads) { assert.equal(d.conflictAction, 'overwrite'); assert.equal(d.saveAs, false); }
  assert.ok(content(h.downloads[0]).startsWith('\ufeff'));
  assert.equal(JSON.parse(content(h.downloads[1]))[0].name, 'José');
  h.set([]);
  await h.flush();
  assert.equal(content(h.downloads[2]), M.toCSV([]));
  assert.deepEqual(JSON.parse(content(h.downloads[3])), []);
});

test('failed CSV does not prevent JSON; subsequent change retries both', async () => {
  const h = workerHarness([{ email: 'a@x.io', createdAt: T1 }]);
  h.fail(true);
  h.startup.emit();
  await h.flush();
  assert.equal(h.downloads.length, 2);
  assert.equal(h.warnings.length, 1);
  h.fail(false);
  h.set([{ email: 'a@x.io', createdAt: T1, status: 'sent' }]);
  await h.flush();
  assert.equal(h.downloads.length, 4);
  assert.equal(JSON.parse(content(h.downloads[3]))[0].status, 'sent');
});
