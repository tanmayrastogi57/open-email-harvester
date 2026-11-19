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
