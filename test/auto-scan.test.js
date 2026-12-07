'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const C = require('../extension/src/auto-scan-core.js');
const S = require('../extension/src/store.js');
const F = require('../extension/src/filters.js');

test('auto-scan is opt-in and intersects the allowlist with actual grants', () => {
  assert.deepEqual(C.grantedPatterns({ autoScan: false }, ['<all_urls>']), []);
  assert.deepEqual(C.grantedPatterns({ autoScan: true, allSites: false, allowlist: ['linkedin.com', 'indeed.com'] }, ['https://www.linkedin.com/*', 'http://127.0.0.1:8765/*']), ['https://www.linkedin.com/*']);
  assert.deepEqual(C.grantedPatterns({ autoScan: true, allowlist: [] }, ['<all_urls>']), []);
  const matches = C.grantedPatterns({ autoScan: true, allowlist: ['linkedin.com'] }, ['<all_urls>']);
  assert.deepEqual(matches, ['http://*.linkedin.com/*', 'https://*.linkedin.com/*']);
  assert.equal(C.matches('https://linkedin.com/feed/', matches), true);
  assert.equal(C.matches('https://www.linkedin.com/feed/', matches), true);
  assert.equal(C.matches('https://linkedin.com.evil.test/', matches), false);
  assert.equal(C.matches('https://indeed.com/', matches), false);
  assert.equal(C.matches('http://localhost:8765/', C.grantedPatterns({ autoScan: true }, ['<all_urls>'])), false);
});

test('legacy all-sites opt-in and exact/partial host grants are supported', () => {
  assert.deepEqual(C.grantedPatterns({ autoScan: true }, ['https://www.linkedin.com/*']), ['https://www.linkedin.com/*']);
  assert.deepEqual(C.grantedPatterns({ autoScan: true, allSites: true, allowlist: ['linkedin.com'] }, ['<all_urls>', 'http://127.0.0.1:8765/*', 'http://localhost:8765/*']), ['http://*/*', 'https://*/*']);
  assert.deepEqual(C.grantedPatterns({ autoScan: true, allowlist: ['linkedin.com'] }, ['https://*.jobs.linkedin.com/*']), ['https://*.jobs.linkedin.com/*']);
});

test('recognizes real LinkedIn permalinks, strips tracking, rejects search and external links', () => {
  const page = 'https://www.linkedin.com/search/results/content/?keywords=python';
  assert.equal(C.permalink('/feed/update/urn:li:activity:123/?trk=feed', page), 'https://www.linkedin.com/feed/update/urn:li:activity:123/');
  assert.equal(C.permalink('/posts/jane_hiring-activity-123-abcd?trk=feed', page), 'https://www.linkedin.com/posts/jane_hiring-activity-123-abcd/');
  assert.equal(C.urnPermalink('urn:li:activity:123'), 'https://www.linkedin.com/feed/update/urn:li:activity:123/');
  assert.equal(C.permalink(page, page), '');
  assert.equal(C.permalink('https://linkedin.com.evil.test/posts/foo', page), '');
  assert.equal(C.urnPermalink('not-a-post'), '');
});

test('nearby snippets include the address and never exceed 300 characters', () => {
  const address = 'jobs@example.com';
  const text = 'x '.repeat(300) + address + ' y'.repeat(300);
  const snippet = C.snippet(text, address);
  assert.equal(snippet.length, 300);
  assert.ok(snippet.includes(address));
  assert.ok(C.snippet('x '.repeat(300) + 'jobs [at] example [dot] com', address).includes('jobs [at]'));
});

function contact(email, postUrl, isPostPermalink, fields = {}) {
  const context = { postUrl, isPostPermalink, pageTitle: 'LinkedIn Search', site: 'linkedin.com', ...fields };
  return { type: 'email', email, sources: [postUrl], ...context, postContexts: [context] };
}
test('case-insensitive merge retains notes, upgrades fallback URL and keeps distinct post contexts', () => {
  const search = 'https://www.linkedin.com/search/results/content/';
  const post1 = 'https://www.linkedin.com/feed/update/urn:li:activity:1/';
  const post2 = 'https://www.linkedin.com/feed/update/urn:li:activity:2/';
  const old = [{ email: 'jobs@example.com', type: 'email', notes: 'user note', tags: ['lead'], company: 'linkedin.com', sources: [search], jobPostIds: ['job-1'] }];
  const a = contact('JOBS@example.com', search, false, { snippet: 'short' });
  const b = contact('jobs@example.com', post1, true, { snippet: 'Email jobs@example.com for details', authorName: 'Jane', authorRole: 'Recruiter', authorCompany: 'Example Inc' });
  const c = contact('jobs@example.com', post2, true, { snippet: 'Different post', authorName: 'John' });
  const { list, added } = S.merge(old, [a, b, c]);
  assert.equal(added, 0);
  assert.equal(list.length, 1);
  assert.equal(list[0].postUrl, post1);
  assert.equal(list[0].authorName, 'Jane');
  assert.equal(list[0].company, 'Example Inc');
  assert.equal(list[0].role, 'Recruiter');
  assert.equal(list[0].notes, 'user note');
  assert.deepEqual(list[0].tags, ['lead']);
  assert.deepEqual(list[0].jobPostIds, ['job-1']);
  assert.deepEqual(list[0].sources, [search, post1, post2]);
  assert.equal(list[0].postContexts.length, 3);
  assert.equal(list[0].postContexts.find((x) => x.postUrl === post2).authorName, 'John');
  const before = JSON.stringify(list);
  assert.equal(JSON.stringify(S.merge(list, [b, c]).list), before);
});

// Browser-free harness for the actual observer. Fake only the DOM, scheduling,
// messaging and extraction boundary; execute observer.js itself unchanged.
function harness() {
  let mutation;
  let interval;
  let nextId = 0;
  let state = { allowed: true, feedBusy: false };
  let settings = { autoScan: true, allSites: true };
  let failOnce = false;
  const timeouts = new Map();
  const messages = [];
  const changes = [];
  const body = { innerText: '', querySelectorAll: () => [], closest: () => null, getAttribute: () => null };
  const document = { body, title: 'Example', visibilityState: 'visible', addEventListener() {}, querySelectorAll: () => [] };
  const context = vm.createContext({
    OEHAutoScan: C, OEHFilters: F,
    OEHExtractor: { extractEmails: (s) => [...new Set((String(s).match(/[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || []).map((e) => e.toLowerCase()))] },
    chrome: { storage: { local: { get: async () => ({ settings }) }, onChanged: { addListener(fn) { changes.push(fn); } } }, runtime: {
      onMessage: { addListener() {} }, sendMessage: async (msg) => {
        if (msg.type === 'oehAutoStatus') return state;
        if (failOnce) { failOnce = false; throw new Error('worker restarted'); }
        messages.push(...msg.items.map((x) => x.email)); return { ok: true };
      },
    } },
    document, location: { href: 'https://example.com/' },
    MutationObserver: class { constructor(fn) { mutation = fn; } observe() {} disconnect() {} },
    setTimeout(fn) { timeouts.set(++nextId, fn); return nextId; }, clearTimeout(id) { timeouts.delete(id); },
    setInterval(fn) { interval = fn; }, addEventListener() {},
  });
  const source = fs.readFileSync(path.join(__dirname, '../extension/observer.js'), 'utf8');
  vm.runInContext(source, context);
  async function flush() {
    await new Promise(setImmediate);
    for (let i = 0; timeouts.size && i < 10; i++) {
      const batch = [...timeouts.values()]; timeouts.clear(); batch.forEach((fn) => fn());
      await new Promise(setImmediate);
    }
  }
  return { body, messages, flush, mutate: () => mutation([]), tick: () => interval(), setState: (s) => { state = s; }, fail: () => { failOnce = true; }, disable: () => { settings = { autoScan: false }; changes.forEach((fn) => fn({ settings: {} }, 'local')); }, reinject: () => vm.runInContext(source, context) };
}

test('persistent observer captures initial and later DOM, skips repeats and reinjection', async () => {
  const h = harness();
  h.body.innerText = 'initial@example.com';
  await h.flush();
  assert.deepEqual(h.messages, ['initial@example.com']);
  h.body.innerText += ' late@example.com'; h.mutate();
  await h.flush();
  assert.deepEqual(h.messages, ['initial@example.com', 'late@example.com']);
  h.mutate(); h.reinject(); h.tick(); await h.flush();
  assert.deepEqual(h.messages, ['initial@example.com', 'late@example.com']);
});

test('observer pauses during feed scan, resumes and retries a failed worker message', async () => {
  const h = harness();
  h.setState({ allowed: false, feedBusy: true });
  h.body.innerText = 'pending@example.com'; await h.flush();
  assert.deepEqual(h.messages, []);
  h.setState({ allowed: true, feedBusy: false }); h.fail(); h.tick(); await h.flush();
  assert.deepEqual(h.messages, []);
  h.tick(); await h.flush();
  assert.deepEqual(h.messages, ['pending@example.com']);
  h.disable(); await h.flush();
  h.body.innerText += ' disabled@example.com'; h.mutate(); h.tick(); await h.flush();
  assert.deepEqual(h.messages, ['pending@example.com']);
});
