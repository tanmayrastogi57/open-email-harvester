'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'oeh-applications-'));
process.env.OEH_OUTREACH_DATA = path.join(directory, 'outreach.json');
process.env.OEH_GMAIL_TOKEN_DATA = path.join(directory, 'gmail.json');
const crm = require('../server/outreach');
const gmail = require('../server/gmail');
const { start } = require('../server/bridge');
const { handle } = require('../server/mcp');
const email = 'recruiter@example.org';
const date = (day) => `2026-10-${String(day).padStart(2, '0')}T12:00:00Z`;
const mcp = (name, args) => handle({ id: 1, method: 'tools/call', params: { name, arguments: args } }).result;
test.beforeEach(() => fs.writeFileSync(crm.FILE, '[]'));

test('Gmail sync separates two openings, follows timestamps, and is stable on replay', () => {
  const sent = (threadId, day, role) => ({ direction: 'sent', to: email, threadId, messageId: 'm' + day, subject: 'Application: ' + role, at: date(day) });
  const reply = (day, eventType) => ({ direction: 'inbound', from: email, to: 'owner@example.org', threadId: 't1', messageId: 'm' + day, eventType, at: date(day) });
  const batch = [reply(7, 'interview'), sent('t2', 3, 'Designer'), sent('t1', 5, 'Availability'), reply(4, 'reply'), sent('t1', 1, 'Engineer')];
  assert.equal(crm.reconcileGmail(batch).added, 2);
  const first = crm.list().find((r) => r.threadId === 't1');
  const second = crm.list().find((r) => r.threadId === 't2');
  assert.notEqual(first.applicationId, second.applicationId);
  assert.deepEqual([first.role, first.status, first.firstContactAt, first.lastOutboundAt, first.lastInboundAt], ['Engineer', 'interview', date(1), date(5), date(7)]);
  assert.deepEqual([second.role, second.status, second.events.length], ['Designer', 'sent', 1]);
  const serialized = fs.readFileSync(crm.FILE, 'utf8');
  assert.equal(crm.reconcileGmail(batch.slice().reverse()).updated, 0);
  assert.equal(fs.readFileSync(crm.FILE, 'utf8'), serialized);
  crm.reconcileGmail([reply(2, 'reply'), reply(7, 'reply')]);
  const replayed = crm.list().find((r) => r.applicationId === first.applicationId);
  assert.equal(replayed.status, 'interview');
  assert.equal(replayed.events.filter((e) => e.messageId === 'm7').length, 1);
  crm.reconcileGmail([{ ...sent('t1', 9, 'Interview logistics'), to: 'assistant@example.org' }, reply(10, 'reply')]);
  const active = crm.list().find((r) => r.applicationId === first.applicationId);
  assert.deepEqual([active.email, active.status, active.lastInboundAt], [email, 'interview', date(10)]);
});

test('MCP and REST target one manual application and reject ambiguous email-only writes', async () => {
  const sourceUrl = 'https://www.linkedin.com/feed/';
  crm.upsert([{ email, role: 'Engineer', jobPostId: 'p1', sourceUrl }, { email, role: 'Designer', sourceUrl }]);
  crm.upsert([{ email, role: 'Designer', jobPostId: 'p2', sourceUrl }]);
  const target = crm.list().find((r) => r.jobPostId === 'p2');
  assert.equal(mcp('record_outreach_event', { email, type: 'note' }).isError, true);
  const result = mcp('record_outreach_event', { applicationId: target.applicationId, type: 'interview', at: date(2) });
  assert.equal(JSON.parse(result.content[0].text).status, 'interview');
  const bridge = await start(0, '127.0.0.1');
  try {
    const route = 'http://127.0.0.1:' + bridge.address().port + '/outreach/' + encodeURIComponent(email);
    const patch = (body) => fetch(route, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await patch({ nextFollowUpAt: date(10) })).status, 400);
    assert.equal((await (await patch({ applicationId: target.applicationId, nextFollowUpAt: date(10) })).json()).applicationId, target.applicationId);
    const rows = await (await fetch(route.slice(0, route.lastIndexOf('/')))).json();
    assert.equal(rows.length, 2);
    assert.equal(rows.find((r) => r.jobPostId === 'p1').nextFollowUpAt, undefined);
    assert.equal(rows.find((r) => r.jobPostId === 'p2').nextFollowUpAt, date(10));
  } finally { bridge.close(); }
});

test('legacy mixed threads retain the original notes, follow-up and reproducible IDs', () => {
  const events = [
    { type: 'sent', threadId: 'a', messageId: 'one', subject: 'Application: Developer', at: date(1) },
    { type: 'interview', threadId: 'a', messageId: 'two', at: date(2) },
    { type: 'sent', threadId: 'b', messageId: 'three', subject: 'Application: Designer', at: date(3) },
    { type: 'note', note: 'unassigned note', at: date(4) },
  ];
  fs.writeFileSync(crm.FILE, JSON.stringify([{ id: email, email, events, threadId: 'b', source: 'gmail', role: 'Designer', status: 'interview', notes: 'keep', nextFollowUpAt: date(10) }]));
  const rows = crm.list();
  const a = rows.find((r) => r.threadId === 'a'), b = rows.find((r) => r.threadId === 'b');
  assert.deepEqual([a.role, a.status, a.events.length, a.notes], ['Developer', 'interview', 2, undefined]);
  assert.deepEqual([b.id, b.notes, b.status, b.nextFollowUpAt, b.events.length], [email, 'keep', 'sent', date(10), 2]);
  assert.deepEqual(crm.list(), rows);
  crm.setFollowUp(email, date(11), null, a.applicationId);
  assert.equal(crm.list().find((r) => r.threadId === 'a').applicationId, a.applicationId);
  assert.equal(crm.list().find((r) => r.threadId === 'b').nextFollowUpAt, date(10));
});

test('direct Gmail sync attaches a recent reply to an already tracked thread', async (t) => {
  crm.upsert([{ email, threadId: 'tracked', role: 'Engineer', status: 'sent' }]);
  fs.writeFileSync(process.env.OEH_GMAIL_TOKEN_DATA, JSON.stringify({ refreshToken: 'fixture', accessToken: 'fixture', expiresAt: Date.now() + 3600000 }));
  const fetched = [];
  t.mock.method(global, 'fetch', async (input) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/messages')) return Response.json({ messages: url.searchParams.get('q').startsWith('in:sent') ? [] : [{ id: 'reply', threadId: 'tracked' }, { id: 'unrelated', threadId: 'other' }] });
    fetched.push(url.pathname.split('/').pop());
    return Response.json({ id: 'reply', threadId: 'tracked', internalDate: String(Date.now() + 1000), payload: { headers: [{ name: 'From', value: email }, { name: 'To', value: 'owner@example.org' }, { name: 'Subject', value: 'Technical interview invitation' }] } });
  });
  assert.equal((await gmail.syncOutreach()).replies, 1);
  assert.deepEqual(fetched, ['reply']);
  assert.deepEqual(crm.list().map((r) => [r.email, r.status]), [[email, 'interview']]);
});
