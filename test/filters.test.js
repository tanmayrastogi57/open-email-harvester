'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const filters = require('../extension/src/filters.js');
const core = require('../extension/src/auto-scan-core.js');
const defaultEmail = 'tanmayrastogi57@gmail.com';
const sites = ['linkedin.com', 'naukri.com', 'hirist.tech', 'wellfound.com', 'indeed.com'];
const broadGrant = ['<all_urls>'];

test('legacy auto-scan settings never imply all-sites access', () => {
  assert.deepEqual(core.DEFAULT_SITES, sites);
  for (const settings of [{ autoScan: true }, { autoScan: true, allSites: false }, { autoScan: true, allSites: 'true' }]) {
    const patterns = core.grantedPatterns(settings, broadGrant);
    assert.equal(patterns.length, 10);
    for (const domain of sites) {
      assert.equal(core.matches(`https://${domain}/jobs`, patterns), true);
      assert.equal(core.matches(`http://www.${domain}/jobs`, patterns), true);
    }
    for (const url of ['https://chatgpt.com/', 'https://mail.google.com/', 'https://fake-linkedin.com/', 'https://linkedin.com.example.org/', 'https://linkedin.com@evil.example/', 'ftp://linkedin.com/']) {
      assert.equal(core.matches(url, patterns), false, url);
    }
  }
});

test('all-sites is explicit, excludes localhost and respects grants', () => {
  const settings = { autoScan: true, allSites: true };
  const patterns = core.grantedPatterns(settings, broadGrant);
  assert.equal(core.matches('https://chatgpt.com/', patterns), true);
  assert.equal(core.matches('https://mail.google.com/', patterns), true);
  for (const url of ['http://localhost:8765/', 'http://127.0.0.1/', 'http://[::1]/', 'file:///tmp/a']) {
    assert.equal(core.matches(url, patterns), false, url);
  }
  assert.deepEqual(core.grantedPatterns(settings, ['https://www.linkedin.com/*']), ['https://www.linkedin.com/*']);
  assert.deepEqual(core.grantedPatterns({ ...settings, autoScan: false }, broadGrant), []);
  assert.deepEqual(core.grantedPatterns(settings, []), []);
});

test('custom and empty allowlists override defaults and intersect grants', () => {
  const settings = { autoScan: true, allowlist: [' WWW.Example.com ', '*.example.com'] };
  assert.equal(core.matches('https://sub.example.com/', core.grantedPatterns(settings, broadGrant)), true);
  assert.equal(core.matches('https://linkedin.com/', core.grantedPatterns(settings, broadGrant)), false);
  assert.deepEqual(core.grantedPatterns(settings, ['https://sub.example.com/*', 'https://linkedin.com/*']), ['https://sub.example.com/*']);
  assert.deepEqual(core.grantedPatterns({ autoScan: true, allowlist: [] }, broadGrant), []);
  assert.deepEqual(core.grantedPatterns({ autoScan: true, allowlist: ['https://example.com/path', 'localhost'] }, broadGrant), []);
});

test('ignore defaults apply to missing settings but explicit empty list is honored', () => {
  assert.deepEqual([...filters.ignoredEmails()], [defaultEmail]);
  assert.deepEqual([...filters.ignoredEmails({ ignoreList: null })], [defaultEmail]);
  assert.equal(filters.ignoredEmails({ ignoreList: [] }).size, 0);
  assert.equal(filters.isIgnored(defaultEmail, filters.ignoredEmails({ ignoreList: ['other@example.org'] })), false);
});

test('ignore list is exact, trimmed, case-insensitive and deduplicated', () => {
  const list = filters.normalizeIgnoreList(` ${defaultEmail.toUpperCase()} \r\n\n${defaultEmail}\nOther@Example.org `);
  assert.deepEqual(list, [defaultEmail, 'other@example.org']);
  const ignored = filters.ignoredEmails({ ignoreList: list });
  assert.equal(filters.isIgnored(` ${defaultEmail.toUpperCase()} `, ignored), true);
  assert.equal(filters.isIgnored('tanmayrastogi57+jobs@gmail.com', ignored), false);
  assert.equal(filters.isIgnored('other@example.org.evil.test', ignored), false);
});

test('filter incoming and previously stored contacts without dropping role or non-email contacts', () => {
  const old = [{ email: defaultEmail.toUpperCase() }, { email: 'hr@company.com', validity: 'role' }, { phone: '+1234567890' }];
  const incoming = [{ email: defaultEmail }, { email: 'jobs@company.com', validity: 'role' }, { type: 'social', url: 'https://example.org/' }];
  const ignored = filters.ignoredEmails();
  assert.deepEqual(filters.filterContacts(old, ignored), old.slice(1));
  assert.deepEqual(filters.filterContacts(incoming, ignored), incoming.slice(1));
  assert.deepEqual(filters.filterContacts([defaultEmail, 'hr@company.com'], ignored), ['hr@company.com']);
  assert.equal(old.length, 3);
  assert.equal(incoming.length, 3);
});

test('job contacts are cleaned without modifying jobs or other metadata', () => {
  const job = { id: 'job-1', contacts: [{ email: defaultEmail }, { email: 'jobs@company.com' }, { phone: '1234' }], evidence: ['Hiring'] };
  const empty = { id: 'job-2' };
  assert.deepEqual(filters.filterJobs([job, empty], filters.ignoredEmails()), [{ ...job, contacts: job.contacts.slice(1) }, empty]);
  assert.equal(job.contacts.length, 3);
});

// Exercise the supplied background entry points using a minimal browser/store
// double. The archive does not contain the production extractor/store modules.
test('manual scan bypasses scope, auto-ingest enforces scope, both prune ignored contacts', async () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const state = { settings: { autoScan: true, syncEnabled: false }, contacts: [{ email: defaultEmail.toUpperCase() }], jobPosts: [] };
  const event = { addListener() {} };
  const context = vm.createContext({
    console, URL,
    chrome: {
      runtime: { id: 'extension', onInstalled: event, onStartup: event, onMessage: event },
      storage: { local: { async get(key) { return { [key]: state[key] }; }, async set(changes) { Object.assign(state, changes); } }, session: { async get() { return {}; } }, onChanged: event },
      permissions: { async getAll() { return { origins: broadGrant }; }, onAdded: event, onRemoved: event },
      alarms: { onAlarm: event },
      scripting: { async executeScript() { return [{ result: { url: 'https://chatgpt.com/', title: 'Manual', emails: [defaultEmail, 'hr@company.com'], phones: [], socials: [] } }]; } },
    },
    navigator: { locks: { request(name, callback) { return callback(); } } },
    OEHAutoScan: core, OEHFilters: filters,
    OEHExtractor: { extractAll: (value) => value, normalizeEmail: (value) => value.toLowerCase(), extractEmails: (value) => [value], guessName: () => '' },
    OEHValidate: { validate: () => ({ status: 'role' }) },
    OEHStore: { fromScan: (scan) => scan.emails.map((email) => ({ type: 'email', email })), merge: (old, incoming) => ({ list: [...old, ...incoming], added: incoming.length }) },
    FEED_ALARM: 'test-feed',
  });
  vm.runInContext(fs.readFileSync(require.resolve('../extension/background.js'), 'utf8'), context);
  const manual = await vm.runInContext('scanTab(1)', context);
  assert.equal(manual.added, 1);
  assert.equal(manual.scan.emails, 1);
  assert.equal(state.contacts.length, 1);
  assert.equal(state.contacts[0].email, 'hr@company.com');
  context.sender = { id: 'extension', frameId: 0, tab: { id: 1, url: 'https://chatgpt.com/' } };
  context.batch = { items: [{ email: defaultEmail }, { email: 'jobs@company.com' }] };
  assert.equal((await vm.runInContext('ingestAuto(batch, sender)', context)).ignored, true);
  context.sender.tab.url = 'https://www.linkedin.com/feed/';
  state.contacts.push({ email: defaultEmail });
  const captured = await vm.runInContext('ingestAuto(batch, sender)', context);
  assert.equal(captured.added, 1);
  assert.deepEqual(Array.from(state.contacts, (item) => item.email), ['hr@company.com', 'jobs@company.com']);
  state.settings.ignoreList = ['HR@COMPANY.COM'];
  await vm.runInContext('purgeIgnored()', context);
  assert.deepEqual(Array.from(state.contacts, (item) => item.email), ['jobs@company.com']);
});

test('bot exports overwrite both files with the latest filtered records', async () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const state = { contacts: [{ email: defaultEmail }, { email: 'hr@company.com' }, { email: 'jobs@company.com' }], settings: {} };
  const callbacks = [];
  const exports = [];
  const downloads = [];
  const event = { addListener() {}, removeListener() {} };
  const context = vm.createContext({
    console, TextEncoder, btoa, setTimeout, clearTimeout,
    OEHFilters: filters,
    OEHStore: { merge() {} },
    OEHBotModel: { records: (items) => items, toCSV: (items) => ['email', ...items.map((item) => item.email)].join('\n') },
    navigator: { locks: { request(name, callback) { const work = callback(); if (name === 'oeh-bot-export') exports.push(work); return work; } } },
    chrome: {
      runtime: { onInstalled: event, onStartup: event },
      storage: { local: { async get() { return { ...state }; }, async set(changes) { Object.assign(state, changes); } }, onChanged: { addListener(callback) { callbacks.push(callback); } } },
      downloads: { onChanged: event, async download(options) { downloads.push(options); return downloads.length; }, async search() { return [{ state: 'complete' }]; } },
    },
  });
  vm.runInContext(fs.readFileSync(require.resolve('../extension/bot-worker.js'), 'utf8'), context);
  callbacks[0]({ contacts: {} }, 'local');
  await exports[0];
  assert.equal(state.contacts.length, 2);
  assert.equal(downloads.length, 2);
  const contents = (entry) => Buffer.from(entry.url.split(',')[1], 'base64').toString('utf8');
  assert.equal(downloads[0].filename, 'email_harvester/emails.csv');
  assert.equal(downloads[1].filename, 'email_harvester/emails.json');
  assert.equal(downloads[0].conflictAction, 'overwrite');
  assert.equal(contents(downloads[0]), 'email\nhr@company.com\njobs@company.com');
  assert.equal(JSON.parse(contents(downloads[1])).length, 2);
  state.settings.ignoreList = ['HR@COMPANY.COM'];
  callbacks[0]({ settings: {} }, 'local');
  await exports[1];
  assert.equal(contents(downloads[2]), 'email\njobs@company.com');
  assert.deepEqual(JSON.parse(contents(downloads[3])), [{ email: 'jobs@company.com' }]);
});
