'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const chromeBinary = [process.env.CHROME_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
  .find((file) => file && fs.existsSync(file));

test('feed capture isolates nested cards and keeps identities across layout and link changes', { skip: !chromeBinary && 'Set CHROME_BIN to run the browser fixture' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oeh-feed-dom-'));
  const file = path.join(dir, 'fixture.html');
  const reader = fs.readFileSync(path.join(__dirname, '../extension/src/feed-page.js'), 'utf8');
  const html = `<!doctype html><main>
    <div data-test-id="posts-list">
      <div class="feed-shared-update-v2"><div data-urn="urn:li:activity:123"><p>Hiring! Email hiring@example.org for details.</p>
        <article class="comments-comment-entity" data-urn="urn:li:comment:789">commenter@example.org</article>
      </div></div>
      <div class="feed-shared-update-v2"><time id="age">1h</time><p>First independent opening: one@example.org</p><a href="https://www.linkedin.com/posts/shared-reference">background reading</a></div>
      <div class="feed-shared-update-v2"><p>Second independent opening: two@example.org</p><a href="https://www.linkedin.com/posts/shared-reference">background reading</a></div>
      <div class="feed-shared-update-v2"><p>Another opening: three@example.org</p><a id="time" href="https://www.linkedin.com/feed/update/urn:li:activity:456/?trk=first"><time>1h</time></a></div>
    </div></main><pre id="output"></pre><script>${reader}
    const first = readFeedPosts([], 20);
    document.querySelector('#age').textContent = '2h';
    document.querySelector('#time').href = 'https://www.linkedin.com/feed/update/urn:li:activity:456/?trk=second';
    document.querySelector('article').remove();
    const second = readFeedPosts([], 20);
    document.querySelector('#output').textContent = JSON.stringify([first,second].map(items => items.map(({postId,parentPostId,text})=>({postId,parentPostId,text}))));
    </script>`;
  fs.writeFileSync(file, html);
  try {
    const run = spawnSync(chromeBinary, ['--headless', '--disable-gpu', '--disable-extensions', '--disable-background-networking',
      '--no-first-run', '--user-data-dir=' + path.join(dir, 'profile'), pathToFileURL(file).href, '--dump-dom'],
    { encoding: 'utf8', timeout: 30000, windowsHide: true });
    assert.equal(run.status, 0, run.error?.message || run.stderr);
    const [first, second] = JSON.parse(run.stdout.match(/<pre id="output">([^<]*)<\/pre>/)[1]);
    assert.equal(first.length, 5);
    assert.equal(second.length, 4);
    const parent = first.find((record) => record.postId === 'urn:li:activity:123');
    assert.doesNotMatch(parent.text, /commenter@/);
    assert.equal(first.find((record) => record.text.includes('commenter@')).parentPostId, parent.postId);
    assert.deepEqual(first.filter((record) => !record.parentPostId).map((record) => record.postId), second.map((record) => record.postId));
    assert.equal(new Set(second.map((record) => record.postId)).size, 4);
    for (const email of ['one', 'two', 'three']) assert.equal(second.filter((record) => record.text.includes(email + '@example.org')).length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test('feed capture returns more than the first three cards and advances a See more control', { skip: !chromeBinary && 'Set CHROME_BIN to run the browser fixture' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oeh-feed-many-'));
  const file = path.join(dir, 'fixture.html');
  const reader = fs.readFileSync(path.join(__dirname, '../extension/src/feed-page.js'), 'utf8');
  const cards = Array.from({ length: 10 }, (_, index) =>
    `<div class="feed-shared-update-v2" data-urn="urn:li:activity:${index + 1}"><p>Opening ${index + 1} contact${index + 1}@example.org</p></div>`).join('');
  const html = `<!doctype html><main style="height:400px;overflow:auto"><div>${cards}</div><button id="more" class="feed-shared-paginator__see-more-btn">See more results</button></main><pre id="output"></pre><script>${reader}
    const items = readFeedPosts([], 8);
    let clicks = 0; document.querySelector('#more').onclick = () => clicks++;
    const advanced = advanceFeed('');
    document.querySelector('#output').textContent = JSON.stringify({count: items.length, ids: items.map(item => item.postId), advanced, clicks});
    </script>`;
  fs.writeFileSync(file, html);
  try {
    const run = spawnSync(chromeBinary, ['--headless', '--disable-gpu', '--disable-extensions', '--disable-background-networking',
      '--no-first-run', '--user-data-dir=' + path.join(dir, 'profile'), pathToFileURL(file).href, '--dump-dom'],
    { encoding: 'utf8', timeout: 30000, windowsHide: true });
    assert.equal(run.status, 0, run.error?.message || run.stderr);
    const result = JSON.parse(run.stdout.match(/<pre id="output">([^<]*)<\/pre>/)[1]);
    assert.equal(result.count, 8);
    assert.equal(new Set(result.ids).size, 8);
    assert.equal(result.clicks, 1);
    assert.equal(result.advanced.moved, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test('feed capture keeps text inside LinkedIn display-contents wrappers', { skip: !chromeBinary && 'Set CHROME_BIN to run the browser fixture' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oeh-feed-contents-'));
  const file = path.join(dir, 'fixture.html');
  const reader = fs.readFileSync(path.join(__dirname, '../extension/src/feed-page.js'), 'utf8');
  const html = `<!doctype html><main>${[1, 2].map((index) =>
    `<div class="feed-shared-update-v2" data-urn="urn:li:activity:${index}"><div data-display-contents="true" style="display:contents"><p>Opening ${index} contact${index}@example.org</p><button>Like</button></div></div>`).join('')}</main><pre id="output"></pre><script>${reader}
    const items = readFeedPosts([], 8);
    document.querySelector('#output').textContent = JSON.stringify(items.map(item => ({id:item.postId,text:item.text})));
    </script>`;
  fs.writeFileSync(file, html);
  try {
    const run = spawnSync(chromeBinary, ['--headless', '--disable-gpu', '--disable-extensions', '--disable-background-networking',
      '--no-first-run', '--user-data-dir=' + path.join(dir, 'profile'), pathToFileURL(file).href, '--dump-dom'],
    { encoding: 'utf8', timeout: 30000, windowsHide: true });
    assert.equal(run.status, 0, run.error?.message || run.stderr);
    const result = JSON.parse(run.stdout.match(/<pre id="output">([^<]*)<\/pre>/)[1]);
    assert.equal(result.length, 2);
    assert.match(result[0].text, /contact1@example\.org/);
    assert.match(result[1].text, /contact2@example\.org/);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});
