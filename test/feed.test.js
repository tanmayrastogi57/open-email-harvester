'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function feedScript(file, globals) {
  const context = vm.createContext(globals);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../extension/src', file), 'utf8'), context);
  return context;
}

test('rescans retain a legacy comment ID and distinguish a second native comment with identical text', () => {
  const { queuePosts } = feedScript('feed-run.js', {});
  const legacyId = 'post:comment:12345678';
  const run = { seen: [], pending: [], aliases: {}, legacyIds: { ['#' + legacyId]: true } };
  const comment = { postId: 'native-1', parentPostId: 'post', previousId: legacyId };
  queuePosts(run, [{ ...comment }, { ...comment, postId: 'native-2' }]);
  assert.equal(run.pending[0].postId, legacyId);
  assert.equal(run.pending[0].captureId, 'native-1');
  assert.equal(run.pending[1].postId, 'native-2');
  queuePosts(run, [{ ...comment, previousId: 'changed-text' }]);
  assert.equal(run.pending[2].postId, legacyId);
  assert.equal(run.pending[2].parentPostId, 'post');
});

test('rescanning an edited post refreshes its contact links and preserves other associations', async () => {
  const state = { jobPosts: [], contacts: [] };
  let analyses = 0;
  const { analyzeNext } = feedScript('feed-run.js', {
    TextEncoder, crypto: require('node:crypto').webcrypto,
    getSettings: async () => ({ analysisEnabled: true }), looksLikeJobOpportunity: () => true,
    getJobs: async () => state.jobPosts, getContacts: async () => state.contacts,
    OEHStore: require('../extension/src/store'), OEHValidate: require('../extension/src/validate'),
    OEHFilters: require('../extension/src/filters.js'),
    mergeJobs: (_, incoming) => incoming,
    analyzePostRemotely: async (post) => {
      analyses++;
      const contacts = post.links.map((email) => ({ email, jobPostIds: [post.postId], sourcePostId: post.postId }));
      return { job: { id: post.postId, model: 'fixture', analysisStatus: 'analyzed', contacts }, contacts };
    },
    navigator: { locks: { request: async (_, action) => action() } },
    api: { storage: { local: { set: async (update) => Object.assign(state, update) }, session: { set: async () => {} } } },
  });
  const post = { postId: 'post-1', text: 'Hiring a developer', links: ['before@example.org'] };
  const scan = (p) => analyzeNext({ pending: [{ ...p }], seen: [], modelCached: 0, modelAnalyzed: 0, analyzed: 0, contactsAdded: 0 });
  await scan(post);
  await scan(post);
  assert.equal(analyses, 1);
  state.contacts[0].jobPostIds.push('comment-2');
  await scan({ ...post, links: [] });
  assert.equal(analyses, 2);
  assert.deepEqual(state.contacts[0].jobPostIds, ['comment-2']);
  assert.equal(state.contacts[0].sourcePostId, 'comment-2');
  assert.equal(state.jobPosts[0].contacts.length, 0);
});

test('a delayed load-more response gets one click while the scan waits', () => {
  let clicks = 0;
  const button = {
    innerText: 'Show more results',
    getAttribute: () => null,
    getClientRects: () => [1],
    closest: () => null,
    matches: () => false,
    click: () => { clicks++; },
  };
  const main = { querySelectorAll: () => [button], querySelector: () => null };
  const { advanceFeed } = feedScript('feed-page.js', {
    document: { querySelector: () => main }, location: { href: 'https://www.linkedin.com/feed/' },
  });
  const { control } = advanceFeed('');
  advanceFeed(control);
  advanceFeed(control);
  assert.equal(clicks, 1);
  advanceFeed(''); // New posts have since been collected.
  assert.equal(clicks, 2);
});

test('infinite scroll advances the post container when the document itself cannot scroll', () => {
  const pane = { scrollHeight: 1200, clientHeight: 400, scrollTop: 0 };
  const main = { querySelectorAll: () => [], querySelector: () => ({ parentElement: pane }) };
  const root = { scrollTop: 0 };
  const { advanceFeed } = feedScript('feed-page.js', {
    document: { querySelector: () => main, scrollingElement: root },
    getComputedStyle: () => ({ overflowY: 'auto' }),
  });
  assert.equal(advanceFeed('').moved, true);
  assert.equal(pane.scrollTop, 340);
  assert.equal(root.scrollTop, 0);
});

test('infinite scroll does not choose a non-scrollable wrapper over the page scroller', () => {
  const wrapper = { scrollHeight: 1200, clientHeight: 400, scrollTop: 0 };
  const root = { scrollHeight: 2000, clientHeight: 500, scrollTop: 0 };
  const main = { querySelectorAll: () => [], querySelector: () => ({ parentElement: wrapper }) };
  const style = (candidate) => ({ overflowY: candidate === root ? 'auto' : 'visible' });
  const { advanceFeed } = feedScript('feed-page.js', {
    document: { querySelector: () => main, scrollingElement: root, documentElement: root, body: wrapper },
    getComputedStyle: style,
  });
  assert.equal(advanceFeed('').moved, true);
  assert.equal(wrapper.scrollTop, 0);
  assert.equal(root.scrollTop, 425);
});

test('feed capture stays on the selected tab while loading more posts', async () => {
  const run = { sourceId: 1, tabId: 1, url: 'https://www.linkedin.com/feed/', readingSource: true, seen: [], pending: [], cutoff: 0 };
  const checkpoints = [];
  const targets = [];
  let invocation = 0;
  const post = { postId: 'post-1', postedAt: null };
  const { captureNext } = feedScript('feed-run.js', {
    readFeedPosts() {},
    setTimeout: (resolve) => resolve(),
    api: {
      tabs: { async get() {
        return { status: 'complete', url: 'https://www.linkedin.com/feed/' };
      } },
      scripting: { async executeScript({ target }) {
        targets.push(target.tabId); invocation++;
        if (invocation === 2) return [{ result: [post] }];
        if (invocation === 4) return [{ result: [] }];
        return [{ result: { moved: true } }];
      } },
      storage: { session: { async set(state) { checkpoints.push(structuredClone(state)); } } },
    },
    URL,
  });
  await captureNext(run);
  assert.equal(checkpoints[0].feedRun.readingSource, true);
  await captureNext(run);
  assert.deepEqual(targets, [1, 1, 1, 1]);
  assert.deepEqual(checkpoints[1].feedRun.pending, [post]);
  assert.equal(checkpoints[1].feedStatus.scanned, 1);
});

test('closing the selected scan tab ends cleanly after preserving processed posts', async () => {
  const run = { sourceId: 1, tabId: 2, readingSource: false, seen: ['post-1'], pending: [], cutoff: 0,
    analyzed: 1, modelAnalyzed: 1, modelCached: 0, contactsAdded: 0, jobPosts: 0, errors: 1 };
  const checkpoints = [];
  const { captureNext } = feedScript('feed-run.js', {
    readFeedPosts() {},
    api: {
      tabs: { async get() { throw Error('No tab with id: 1.'); } },
      scripting: { async executeScript() { throw Error('No tab with id: 1.'); } },
      storage: { session: { async set(state) { checkpoints.push(structuredClone(state)); } } },
    },
    URL,
  });
  await captureNext(run);
  assert.equal(run.reason, 'The LinkedIn tab was closed');
  assert.equal(checkpoints.at(-1).feedStatus.phase, 'reading');
  assert.equal(checkpoints.at(-1).feedStatus.analyzed, 1);
});
