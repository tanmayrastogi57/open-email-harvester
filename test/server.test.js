'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
process.env.OEH_DATA = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oeh-')), 'c.json');
process.env.OEH_OUTREACH_DATA = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oeh-outreach-')), 'outreach.json');
process.env.OEH_GMAIL_TOKEN_DATA = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oeh-gmail-')), 'gmail-tokens.json');
process.env.OEH_JOBS_DATA = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oeh-jobs-')), 'jobs.json');
process.env.OEH_MODEL_SETTINGS_FILE = path.join(path.dirname(process.env.OEH_JOBS_DATA), 'model-settings.json');
const { handle } = require('../server/mcp.js');
const { upsert: upsertJobs } = require('../server/jobs.js');
const { start } = require('../server/bridge.js');

const call = (name, args) => JSON.parse(handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }).result.content[0].text);

test('MCP initialize + tools/list', () => {
  assert.equal(handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }).result.serverInfo.name, 'open-email-harvester');
  assert.ok(handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' }).result.tools.length >= 17);
  assert.equal(handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
});
test('MCP outreach tracking', () => {
  assert.equal(call('upsert_outreach', { records: [{ email: 'hire@example.com', company: 'Example', role: 'AI Engineer', sourceUrl: 'https://example.com/job' }] }).added, 1);
  call('record_outreach_event', { email: 'hire@example.com', type: 'sent', subject: 'Application' });
  call('record_outreach_event', { email: 'hire@example.com', type: 'reply', note: 'Asked for availability' });
  assert.equal(call('list_outreach', { status: 'replied' })[0].company, 'Example');
  assert.equal(call('outreach_summary').counts.replied, 1);
});
test('Gmail metadata reconciliation is idempotent and thread-aware', () => {
  const messages = [
    { messageId: 'm1', threadId: 't1', direction: 'sent', email: 'recruiter@example.com', subject: 'Application: Python Developer', at: '2026-11-05T10:00:00Z' },
    { messageId: 'm2', threadId: 't1', direction: 'inbound', email: 'recruiter@example.com', subject: 'Re: Application: Python Developer', at: '2026-11-05T11:00:00Z' },
  ];
  assert.equal(call('reconcile_outreach_from_gmail', { messages }).replies, 1);
  assert.equal(call('reconcile_outreach_from_gmail', { messages }).total, 2);
  assert.equal(call('list_outreach', { query: 'recruiter@example.com' })[0].status, 'replied');
});
test('MCP add/tag/search/extract', () => {
  assert.equal(call('add_contacts', { contacts: [{ email: 'Jane@Example.com' }] }).added, 1);
  call('tag_contact', { id: 'jane@example.com', tags: ['lead'], notes: 'n' });
  assert.equal(call('list_contacts', { tag: 'lead' }).length, 1);
  const r = call('extract_from_text', { text: 'bob [at] example [dot] org', save: true });
  assert.equal(r.emails[0].email, 'bob@example.org');
  assert.equal(call('search_contacts', { query: 'bob' }).length, 1);
});
test('MCP job records are searchable by the connected AI', () => {
  assert.equal(upsertJobs([{ id: 'post-1', sourceUrl: 'https://www.linkedin.com/posts/post-1', company: 'Example', role: 'Backend Engineer', requiredSkills: ['Python', 'Django'], isJobPost: true }]).added, 1);
  assert.equal(call('search_job_posts', { query: 'Django' })[0].company, 'Example');
  assert.equal(call('job_summary').jobPosts, 1);
});
test('HTTP bridge', async () => {
  fs.rmSync(process.env.OEH_JOBS_DATA, { force: true });
  const srv = await start(0, '127.0.0.1');
  const base = 'http://127.0.0.1:' + srv.address().port;
  try {
    assert.equal((await (await fetch(base + '/health')).json()).ok, true);
    assert.equal((await (await fetch(base + '/auth/gmail/status')).json()).connected, false);
    assert.equal((await (await fetch(base + '/outreach/sync', { method: 'POST' })).json()).skipped, true);
    const dashboard = await (await fetch(base + '/outreach/dashboard')).text();
    assert.equal(dashboard.includes('Connect Gmail'), true);
    assert.equal(dashboard.includes('Harvested contacts'), true);
    assert.equal(dashboard.includes("fetchJson('/jobs'"), true);
    await fetch(base + '/contacts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify([{ email: 'c@example.net' }]) });
    const list = await (await fetch(base + '/contacts?query=example.net')).json();
    assert.equal(list.length, 1);
    const csv = await (await fetch(base + '/export?format=csv')).text();
    assert.match(csv, /c@example\.net/);
    await fetch(base + '/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify([{ id: 'http-job', company: 'HTTP Co', role: 'Python Engineer', isJobPost: true }]) });
    const jobs = await (await fetch(base + '/jobs?query=Python')).json();
    assert.equal(jobs.length, 1);
    assert.equal((await (await fetch(base + '/jobs/summary')).json()).jobPosts, 1);
  } finally { srv.close(); }
});

test('dashboard selection drives health checks and subsequent job analysis', async () => {
  const requests = [];
  const provider = require('node:http').createServer(async (req, res) => {
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'example:4b' }] }));
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'example:4b' }] }));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push(body);
    if (body.model !== 'example:4b') { res.writeHead(404); return res.end(); }
    res.end(JSON.stringify({ message: { content: '{"isJobPost":true,"role":"Engineer"}' } }));
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  const endpoint = 'http://127.0.0.1:' + provider.address().port;
  const bridge = await start(0, '127.0.0.1');
  const base = 'http://127.0.0.1:' + bridge.address().port;
  const headers = { 'X-OEH-Dashboard': '1', 'Content-Type': 'application/json' };
  const post = (route, body, extra) => fetch(base + route, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  try {
    assert.equal((await post('/model/settings', {}, { Origin: 'https://elsewhere.example' })).status, 403);
    assert.deepEqual(await (await post('/model/list', { endpoint })).json(), ['example:4b']);
    assert.deepEqual(await (await post('/model/list', { endpoint: endpoint + '/v1/chat/completions' })).json(), ['example:4b']);
    await post('/model/settings', { endpoint, model: 'example:4b' });
    assert.deepEqual(await (await fetch(base + '/model/settings', { headers })).json(), { endpoint: endpoint + '/api/chat', model: 'example:4b' });
    assert.equal((await post('/model/settings', { endpoint: 'invalid', model: 'other' })).status, 400);
    const count = (await (await fetch(base + '/jobs/summary')).json()).total;
    assert.equal((await (await post('/model/health', {})).json()).model, 'example:4b');
    assert.equal((await (await fetch(base + '/jobs/summary')).json()).total, count);
    const result = await (await post('/jobs/analyze', { text: 'Example is hiring an Engineer.' })).json();
    assert.equal(result.job.model, 'example:4b');
    assert.equal(result.job.role, 'Engineer');
    assert.equal(requests.length, 2);
    await post('/model/settings', { endpoint, model: 'absent' });
    assert.match((await (await post('/model/health', {})).json()).error, /HTTP 404/);
  } finally {
    bridge.close();
    provider.close();
  }
});

test('repeated bridge syncs and MCP reads keep post, comment and contact identities separate', async () => {
  const sourceUrl = 'https://www.linkedin.com/feed/update/urn:li:activity:123/';
  const records = [
    { id: 'fixture-post', postType: 'original', isJobPost: true, sourceUrl, contacts: [{ email: 'hiring@example.org' }] },
    { id: 'fixture-comment', parentPostId: 'fixture-post', postType: 'comment', sourceUrl, contacts: [{ email: 'commenter@example.org' }] },
  ];
  const contacts = records.map((r) => ({ ...r.contacts[0], jobPostIds: [r.id], sources: [sourceUrl] }));
  const bridge = await start(0, '127.0.0.1');
  const base = 'http://127.0.0.1:' + bridge.address().port;
  async function sync(route, data) {
    const response = await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    assert.equal(response.status, 200);
    return response.json();
  }
  try {
    for (const added of [2, 0]) {
      assert.equal((await sync('/jobs', records)).added, added);
      assert.equal((await sync('/contacts', contacts)).added, added);
    }
    const dashboardJobs = await (await fetch(base + '/jobs?query=fixture-')).json();
    assert.deepEqual(call('list_job_posts', { query: 'fixture-' }), dashboardJobs);
    assert.equal(dashboardJobs.length, 2);
    for (const expected of records) {
      const job = dashboardJobs.find((j) => j.id === expected.id);
      assert.equal(job.parentPostId, expected.parentPostId || null);
      assert.deepEqual(job.contacts, expected.contacts);
      assert.deepEqual(call('list_contacts', { query: expected.contacts[0].email })[0].jobPostIds, [job.id]);
    }
    const feed = [{ sourceUrl: 'https://www.linkedin.com/feed/', text: 'Opening A' }, { sourceUrl: 'https://www.linkedin.com/feed/', text: 'Opening B' }];
    assert.equal((await sync('/jobs', feed)).added, 2);
    assert.equal((await sync('/jobs', feed)).added, 0);
    // Seed the URL-based ID written by an older release, with a stale contact
    // that still legitimately belongs to the comment.
    const oldId = sourceUrl.replace(':123/', ':777/?trk=legacy');
    const currentId = 'urn:li:activity:777';
    await sync('/jobs', [{ id: oldId, contacts: [{ email: 'legacy@example.org' }] }]);
    await sync('/contacts', [{ email: 'legacy@example.org', jobPostIds: [oldId, 'fixture-comment'], sourcePostId: oldId, notes: 'keep me' },
      { email: 'owner@example.org', jobPostIds: [currentId], sourcePostId: currentId }]);
    const fresh = { sourceUrl: oldId.replace('legacy', 'new'), captureHash: 'capture-1', contacts: [{ email: 'owner@example.org' }] };
    assert.equal((await sync('/jobs', [{ id: 'fixture-reply', parentPostId: currentId, postType: 'comment' }, fresh])).added, 1);
    assert.equal(call('list_job_posts', { query: 'fixture-reply' })[0].parentPostId, oldId);
    const legacy = call('list_contacts', { query: 'legacy@example.org' })[0];
    assert.deepEqual(legacy.jobPostIds, ['fixture-comment']);
    assert.equal(legacy.sourcePostId, 'fixture-comment');
    assert.equal(legacy.notes, 'keep me');
    assert.deepEqual(call('list_contacts', { query: 'owner@example.org' })[0].jobPostIds, [oldId]);
    await sync('/jobs', [{ ...fresh, captureHash: 'capture-2', contacts: [] }]);
    assert.deepEqual(call('list_contacts', { query: 'owner@example.org' })[0].jobPostIds, []);
    assert.deepEqual(call('list_job_posts', { query: 'capture-2' })[0].contacts, []);
  } finally { bridge.close(); }
});
