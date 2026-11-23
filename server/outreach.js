'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID, createHash } = require('node:crypto');

const FILE = process.env.OEH_OUTREACH_DATA || path.join(os.homedir(), '.open-email-harvester', 'outreach.json');
const STATUSES = ['new', 'sent', 'followed_up', 'replied', 'interview', 'rejected', 'bounced', 'closed'];

function now() { return new Date().toISOString(); }
function normEmail(email) { return String(email || '').trim().toLowerCase(); }
function load() {
  try {
    const value = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (!Array.isArray(value)) throw new Error('Invalid outreach data');
    return value.flatMap(readApplication);
  } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}
function save(list) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const temp = FILE + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(list, null, 2), { mode: 0o600 });
    fs.renameSync(temp, FILE);
  } finally { fs.rmSync(temp, { force: true }); }
}
function addressValue(value) {
  if (Array.isArray(value)) return value.map(addressValue).find(Boolean) || '';
  const text = String(value || '').trim();
  const match = text.match(/<([^>]+)>/);
  return normEmail(match ? match[1] : text);
}
const eventStatuses = { sent: 'sent', followup: 'followed_up', reply: 'replied', interview: 'interview', rejection: 'rejected', bounce: 'bounced' };
const eventOrder = ['sent', 'followup', 'reply', 'bounce', 'interview', 'rejection', 'status'];
function compareEvents(a, b) {
  return (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0) ||
    eventOrder.indexOf(a.type) - eventOrder.indexOf(b.type) || String(a.id || '').localeCompare(String(b.id || ''));
}
function refreshHistory(record) {
  record.events.sort(compareEvents);
  let status = 'new';
  for (const event of record.events) {
    if (event.type === 'status') { status = event.status; continue; }
    if (status === 'closed' || !eventStatuses[event.type]) continue;
    if (event.type === 'sent' && status !== 'new') continue;
    if (event.type === 'followup' && !['new', 'sent', 'followed_up'].includes(status)) continue;
    if (event.type === 'reply' && ['interview', 'rejected'].includes(status)) continue;
    status = eventStatuses[event.type];
  }
  if (record.events.some((e) => eventStatuses[e.type] || e.type === 'status')) record.status = status;
  const outbound = record.events.filter((e) => e.type === 'sent' || e.type === 'followup');
  const inbound = record.events.filter((e) => ['reply', 'interview', 'rejection'].includes(e.type));
  const earliest = outbound[0], latest = outbound.at(-1);
  if (earliest) {
    if (!record.firstContactAt || Date.parse(earliest.at) < Date.parse(record.firstContactAt)) record.firstContactAt = earliest.at;
    if (!record.lastOutboundAt || Date.parse(latest.at) >= Date.parse(record.lastOutboundAt)) record.lastOutboundAt = latest.at;
  }
  if (inbound.length) record.lastInboundAt = inbound.at(-1).at;
  const interview = record.events.filter((e) => e.type === 'interview' && e.interviewUrl).at(-1);
  if (interview) record.interviewUrl = interview.interviewUrl;
}
function legacyId(record, thread) {
  return 'legacy-' + createHash('sha256').update(JSON.stringify([record.id || record.email, thread])).digest('hex').slice(0, 24);
}
function readApplication(record) {
  if (record.applicationId) return [record];
  const events = record.events || [];
  const threads = [...new Set(events.filter((e) => e.type === 'sent' && e.threadId).map((e) => e.threadId))];
  const main = threads.includes(record.threadId) ? record.threadId : threads[0];
  // Only split when outbound evidence identifies separate threads. Unscoped notes
  // and user-entered metadata stay on the original application.
  return (threads.length > 1 ? threads : [main]).map((thread) => {
    const original = thread === main;
    const applicationId = legacyId(record, original ? '' : thread);
    const row = original ? { ...record, applicationId } : { id: applicationId, applicationId, email: record.email, tags: [], source: 'gmail', status: 'new' };
    row.events = events.filter((e) => threads.length < 2 || (threads.includes(e.threadId) ? e.threadId === thread : original));
    const sent = row.events.filter((e) => e.type === 'sent').sort(compareEvents);
    if (threads.length > 1) {
      for (const key of ['firstContactAt', 'lastInboundAt', 'lastOutboundAt', 'interviewUrl', 'event']) delete row[key];
      Object.assign(row, { threadId: thread, messageId: sent[0].messageId, subject: sent[0].subject, sentAt: sent[0].at });
      if (!row.role) row.role = inferRole(row.subject);
      if (!original) { row.createdAt = sent[0].at; row.updatedAt = row.events.slice().sort(compareEvents).at(-1).at; }
    }
    if (original && STATUSES.includes(row.status) && row.status !== 'new' &&
        !events.some((e) => eventStatuses[e.type] === row.status || e.status === row.status)) {
      row.events.push({ type: 'status', status: row.status, at: row.updatedAt || row.createdAt || '1970-01-01T00:00:00Z', id: 'legacy-status' });
    }
    refreshHistory(row);
    return row;
  });
}
function unique(records) {
  if (records.length > 1) throw new Error('Multiple applications match. Supply the applicationId from list_outreach.');
  return records[0];
}
function findRecord(records, incoming, direction) {
  if (incoming.applicationId) return records.find((r) => r.applicationId === incoming.applicationId);
  if (incoming.id) return records.find((r) => r.id === incoming.id || r.applicationId === incoming.id);
  for (const key of ['messageId', 'threadId']) {
    if (!incoming[key]) continue;
    const match = unique(records.filter((r) => r[key] === incoming[key] || r.events.some((e) => e[key] === incoming[key])));
    if (match) return match;
  }
  if (direction && direction !== 'sent' && (incoming.threadId || incoming.messageId)) return undefined;
  let candidates = records.filter((r) => normEmail(r.email) === addressValue(incoming.email));
  if (incoming.threadId || incoming.messageId) {
    candidates = candidates.filter((r) => !r.threadId && !r.events.some((e) => e.threadId));
  }
  for (const key of ['jobPostId', 'sourceUrl', 'role', 'company']) {
    if (!incoming[key]) continue;
    const value = String(incoming[key]).trim();
    const matches = candidates.filter((r) => key === 'role' || key === 'company'
      ? String(r[key] || '').trim().toLowerCase() === value.toLowerCase() : r[key] === value);
    candidates = matches.length ? matches : candidates.filter((r) => !r[key]);
    if (matches.length && key === 'jobPostId') return unique(matches);
  }
  // Gmail can identify a new thread without assigning it to an ambiguous draft.
  if (direction && candidates.length > 1) return undefined;
  return unique(candidates);
}
function addEvent(record, event) {
  const previous = record.events.find((e) => (event.messageId && e.messageId === event.messageId) || (event.id && e.id === event.id));
  const type = event.type === 'reply' && ['interview', 'rejection'].includes(previous?.type) ? previous.type : (event.type || 'note');
  const at = event.at || previous?.at || now();
  if (!Number.isFinite(Date.parse(at))) throw new Error('Invalid outreach event date');
  const id = previous?.id || event.id || (event.messageId ? 'gmail:' + event.messageId : event.at ? [type, at].join(':') : randomUUID());
  const normalized = { ...Object.fromEntries(Object.entries(event).filter(([, value]) => value != null)), type, at, id };
  if (previous) Object.assign(previous, normalized);
  else if (!record.events.some((e) => e.id === id)) record.events.push(normalized);
}
function mergeOne(records, incoming, existing) {
  const email = addressValue(incoming.email);
  if (!email) throw new Error('outreach record requires email');
  const applicationId = existing?.applicationId || incoming.applicationId || incoming.id || randomUUID();
  const record = existing || { id: applicationId, applicationId, email, status: 'new', tags: [], events: [], createdAt: now() };
  const before = JSON.stringify(record);
  for (const [key, value] of Object.entries(incoming)) {
    if (['id', 'applicationId', 'events', 'event', 'tags', 'email', 'status', 'updatedAt'].includes(key) || value == null || value === '') continue;
    record[key] = value;
  }
  record.email = email;
  record.tags = [...new Set([...(record.tags || []), ...(Array.isArray(incoming.tags) ? incoming.tags : [])])];
  for (const event of incoming.events || []) addEvent(record, event);
  if (incoming.event) addEvent(record, incoming.event);
  refreshHistory(record);
  if (STATUSES.includes(incoming.status) && incoming.status !== record.status) {
    addEvent(record, { type: 'status', status: incoming.status, at: incoming.updatedAt || now() });
    refreshHistory(record);
  }
  if (!existing) records.push(record);
  if (!existing || JSON.stringify(record) !== before) record.updatedAt = now();
  return record;
}
function list(query = {}) {
  const q = String(query.query || '').toLowerCase();
  const due = query.due === 'true' || query.due === true;
  const today = now().slice(0, 10);
  return load().filter((r) => {
    if (query.status && r.status !== query.status) return false;
    if (query.tag && !(r.tags || []).includes(query.tag)) return false;
    if (due && (!r.nextFollowUpAt || r.nextFollowUpAt.slice(0, 10) > today || ['closed', 'rejected'].includes(r.status))) return false;
    if (q && !JSON.stringify(r).toLowerCase().includes(q)) return false;
    return true;
  }).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}
function upsert(records) {
  const listValue = load();
  const items = Array.isArray(records) ? records : [records];
  let added = 0;
  for (const item of items.filter(Boolean)) {
    const previous = findRecord(listValue, item);
    if (!previous) added++;
    mergeOne(listValue, item, previous);
  }
  save(listValue);
  return { added, updated: items.length - added, total: listValue.length };
}
function recordEvent(email, event) {
  const records = load();
  const identity = { email, applicationId: event.applicationId, threadId: event.threadId, messageId: event.messageId };
  const existing = findRecord(records, identity);
  if (event.applicationId && !existing) throw new Error('Unknown applicationId');
  const record = mergeOne(records, { email: existing?.email || email, event, threadId: event.threadId }, existing);
  save(records);
  return record;
}
function setFollowUp(email, nextFollowUpAt, note, applicationId) {
  const listValue = load();
  const record = findRecord(listValue, { email, applicationId });
  if (!record) return null;
  record.nextFollowUpAt = nextFollowUpAt || null;
  if (note) record.notes = note;
  record.updatedAt = now();
  save(listValue);
  return record;
}
function summary() {
  const records = load();
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const record of records) counts[record.status] = (counts[record.status] || 0) + 1;
  const due = list({ due: true }).length;
  return { total: records.length, counts, due, file: FILE };
}
function exportJson(query) { return JSON.stringify(list(query), null, 2); }

function reconcileGmail(messages) {
  const listValue = load();
  let added = 0; let updated = 0; let sent = 0; let replies = 0; let bounces = 0; let corrected = 0;
  const normalized = (Array.isArray(messages) ? messages : []).filter(Boolean).map((message) => ({
    ...message, direction: message.direction || ((message.labelIds || []).includes('SENT') ? 'sent' : 'inbound'),
  }));
  // Establish application identities before attaching any replies in this batch.
  normalized.sort((a, b) => Number(b.direction === 'sent') - Number(a.direction === 'sent') || compareEvents(a, b));
  for (const message of normalized) {
    const outbound = message.direction === 'sent';
    const email = addressValue(message.email || (outbound ? message.to : message.from));
    if (!email) continue;
    const role = message.role || (outbound ? inferRole(message.subject) : undefined);
    const identity = { email, messageId: message.messageId, threadId: message.threadId, applicationId: message.applicationId, role };
    const previous = findRecord(listValue, identity, message.direction);
    if (!previous && !outbound && message.direction !== 'bounce') continue;
    const before = previous && JSON.stringify(previous);
    const previousMetadata = previous && [previous.email, previous.subject, previous.role, previous.messageId, previous.threadId];
    const eventType = outbound ? 'sent' : message.direction === 'bounce' ? 'bounce' :
      ['interview', 'rejection'].includes(message.eventType) ? message.eventType : 'reply';
    const event = { type: eventType, at: message.at, messageId: message.messageId, threadId: message.threadId, subject: message.subject };
    if (message.interviewUrl && eventType === 'interview') event.interviewUrl = message.interviewUrl;
    const fields = { email: previous?.email || email, applicationId: message.applicationId, source: 'gmail', threadId: message.threadId, event };
    if (outbound && (!previous?.sentAt || message.messageId === previous.messageId || Date.parse(message.at) < Date.parse(previous.sentAt))) {
      Object.assign(fields, { email, messageId: message.messageId, subject: message.subject, sentAt: message.at,
        role: message.role || (previous?.role && previous.role !== inferRole(previous.subject) ? previous.role : role), name: message.name });
    }
    const row = mergeOne(listValue, fields, previous);
    if (!previous) added++;
    else if (JSON.stringify(row) !== before) {
      updated++;
      const metadata = [row.email, row.subject, row.role, row.messageId, row.threadId];
      if (metadata.some((v, i) => v !== previousMetadata[i])) corrected++;
    }
    if (outbound) sent++;
    else if (eventType === 'bounce') bounces++;
    else replies++;
  }
  save(listValue);
  return { added, updated, corrected, sent, replies, bounces, total: listValue.length };
}
function inferRole(subject) {
  return String(subject || '').replace(/^(re:|fwd:|application:|interest in)\s*/ig, '').replace(/\s+(at|—)\s+.*$/i, '').replace(/\s+[—-]\s+[^—-]+$/i, '').trim();
}

module.exports = { FILE, STATUSES, list, upsert, recordEvent, setFollowUp, summary, exportJson, reconcileGmail, inferRole };
