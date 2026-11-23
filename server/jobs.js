'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const nodeCrypto = require('node:crypto');
const X = require('../extension/src/extractor.js');
const db = require('./db.js');
const localModel = require('./model.js');
const { linkedInPermalinkId } = require('../extension/src/feed-page.js');

const FILE = process.env.OEH_JOBS_DATA || path.join(os.homedir(), '.open-email-harvester', 'jobs.json');

function now() { return new Date().toISOString(); }
function load() { try { const value = JSON.parse(fs.readFileSync(FILE, 'utf8')); return Array.isArray(value) ? value : []; } catch { return []; } }
function save(list) { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(list, null, 2)); }
function hash(value) { return nodeCrypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, 24); }
function idFor(post) {
  const explicit = String(post.id || post.postId || '').trim();
  if (explicit) return explicit;
  const url = post.sourceUrl || post.url;
  if (!url && post.text && post.postType !== 'comment') return hash(post.text);
  // A feed/search URL and a comment's parent permalink can each describe many records.
  const permalinkId = linkedInPermalinkId(url, post.postType === 'comment');
  if (permalinkId) return permalinkId;
  if (post.text) return hash(JSON.stringify([post.parentPostId || url || '', post.postType || 'original', post.author || '', post.text]));
  throw new Error('A job needs an ID, a post permalink, or source text to identify it');
}
function cleanArray(value) { return Array.isArray(value) ? [...new Set(value.filter(Boolean).map(String))] : []; }
function indexJob(index, job) {
  index.set(job.id, job);
  const permalink = linkedInPermalinkId(job.id, job.postType === 'comment');
  for (const alias of [permalink, job.captureId, job.postId]) {
    if (alias && !index.has(alias)) index.set(alias, job);
  }
}
function jobIndex(records) {
  const index = new Map();
  for (const job of records) indexJob(index, job);
  return index;
}
function lookup(index, id, postType) {
  return index.get(id) || index.get(linkedInPermalinkId(id, postType === 'comment'));
}
function mergeScalar(oldValue, newValue) { return newValue == null || newValue === '' ? oldValue || null : newValue; }

function normalizeJob(post, analysis, previous) {
  const id = previous?.id || idFor(post);
  const a = analysis || {};
  const base = previous || {};
  return Object.assign({}, base, {
    id,
    postId: mergeScalar(base.postId, post.postId || post.id),
    captureId: mergeScalar(base.captureId, post.captureId),
    parentPostId: mergeScalar(base.parentPostId, post.parentPostId),
    sourceUrl: mergeScalar(base.sourceUrl, post.sourceUrl || post.url),
    source: mergeScalar(base.source, post.source || 'linkedin'),
    postType: mergeScalar(base.postType, post.postType) || 'unknown',
    author: mergeScalar(base.author, a.author || post.author),
    authorProfileUrl: mergeScalar(base.authorProfileUrl, a.authorProfileUrl || post.authorProfileUrl),
    postedAt: mergeScalar(base.postedAt, post.postedAt),
    postedAtText: mergeScalar(base.postedAtText, post.postedAtText),
    company: mergeScalar(base.company, a.company),
    role: mergeScalar(base.role, a.role),
    experienceMinYears: a.experienceMinYears ?? base.experienceMinYears ?? null,
    experienceMaxYears: a.experienceMaxYears ?? base.experienceMaxYears ?? null,
    requiredSkills: cleanArray([...(base.requiredSkills || []), ...(a.requiredSkills || [])]),
    preferredSkills: cleanArray([...(base.preferredSkills || []), ...(a.preferredSkills || [])]),
    location: mergeScalar(base.location, a.location),
    workMode: mergeScalar(base.workMode, a.workMode),
    employmentType: mergeScalar(base.employmentType, a.employmentType),
    salary: mergeScalar(base.salary, a.salary),
    isJobPost: a.isJobPost == null ? Boolean(base.isJobPost) : Boolean(a.isJobPost),
    evidence: Array.isArray(a.evidence) && a.evidence.length ? a.evidence : (base.evidence || []),
    confidence: a.confidence || base.confidence || { overall: 0 },
    contacts: Array.isArray(a.contacts) && (post.captureHash || a.contacts.length) ? a.contacts : (base.contacts || []),
    model: a.model || base.model || null,
    analysisStatus: a.analysisStatus || base.analysisStatus || 'analyzed',
    captureHash: post.captureHash || base.captureHash || null,
    textHash: post.text ? hash(post.text) : (post.textHash || base.textHash || null),
    updatedAt: now(),
    createdAt: base.createdAt || now(),
  });
}

function upsert(items) {
  const list = load();
  const incoming = Array.isArray(items) ? items : [items];
  let added = 0;
  const snapshots = [];
  const index = jobIndex(list);
  const aliases = new Map();
  for (const item of incoming.filter(Boolean)) {
    const id = idFor(item);
    const current = lookup(index, id, item.postType);
    const job = normalizeJob(item, item.analysis || item, current);
    if (current) Object.assign(current, job);
    else { list.push(job); added++; }
    indexJob(index, current || job);
    if (id !== job.id) aliases.set(id, job.id);
    if (item.captureHash && Array.isArray((item.analysis || item).contacts)) snapshots.push(job);
  }
  for (const job of list) {
    if (job.parentPostId) job.parentPostId = lookup(index, job.parentPostId)?.id || job.parentPostId;
  }
  save(list);
  if (snapshots.length || aliases.size) db.reconcileJobLinks(snapshots, aliases);
  return { added, updated: incoming.length - added, total: list.length };
}

function list(query = {}) {
  const q = String(query.query || '').toLowerCase();
  const type = String(query.postType || '').toLowerCase();
  const jobs = load().filter((job) => {
    if (type && String(job.postType || '').toLowerCase() !== type) return false;
    if (query.isJobPost !== undefined && String(Boolean(job.isJobPost)) !== String(query.isJobPost === true || query.isJobPost === 'true')) return false;
    if (q && !JSON.stringify(job).toLowerCase().includes(q)) return false;
    return true;
  });
  return jobs.sort((a, b) => String(b.postedAt || b.updatedAt).localeCompare(String(a.postedAt || a.updatedAt)));
}

function summary() {
  const jobs = load();
  return {
    total: jobs.length,
    jobPosts: jobs.filter((x) => x.isJobPost).length,
    withContacts: jobs.filter((x) => (x.contacts || []).length).length,
    byType: jobs.reduce((out, x) => { const key = x.postType || 'unknown'; out[key] = (out[key] || 0) + 1; return out; }, {}),
  };
}

function contactItems(post, analysis, job) {
  const scan = X.extractAll({ url: post.sourceUrl || post.url, title: post.title || '', text: post.text || '', links: post.links || [] });
  const values = [
    ...scan.emails.map((e) => ({ type: 'email', email: e.email, name: e.name, domain: e.domain })),
    ...scan.phones.map((phone) => ({ type: 'phone', phone, domain: X.hostOf(post.sourceUrl || post.url) })),
    ...scan.socials.map((url) => ({ type: 'social', url, domain: X.hostOf(url) })),
  ];
  for (const c of analysis?.contacts || []) {
    if (!c.value) continue;
    if (/@/.test(c.value)) values.push({ type: 'email', email: c.value, name: c.name || '' });
    else if (/^(?:\+|00)?[\d\s().-]{7,}$/.test(c.value)) values.push({ type: 'phone', phone: c.value, name: c.name || '' });
    else if (/^https?:\/\//i.test(c.value)) values.push({ type: 'social', url: c.value, name: c.name || '' });
  }
  const seen = new Set();
  return values.filter((c) => {
    const key = String(c.email || c.phone || c.url || '').toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map((c) => Object.assign(c, {
    company: job.company,
    role: job.role,
    pageTitle: post.title || '',
    sources: post.sourceUrl ? [post.sourceUrl] : [],
    sourcePostId: job.id,
    jobPostIds: [job.id],
  }));
}

async function analyze(post) {
  if (!post || !String(post.text || '').trim()) throw new Error('A post with visible text is required');
  const analysis = await localModel.analyze(post);
  const index = jobIndex(load());
  const current = lookup(index, idFor(post), post.postType);
  const job = normalizeJob(post, analysis, current);
  if (job.parentPostId) job.parentPostId = lookup(index, job.parentPostId)?.id || job.parentPostId;
  const contacts = contactItems(post, analysis, job);
  job.contacts = contacts.map((contact) => ({ type: contact.type, email: contact.email, phone: contact.phone, url: contact.url, name: contact.name }));
  save([...load().filter((x) => x.id !== job.id), job]);
  if (contacts.length) db.add(contacts);
  if (post.captureHash) db.reconcileJobLinks([job]);
  return { job, contacts, model: { name: analysis.model, endpoint: analysis.endpoint } };
}

function exportJson(query) { return JSON.stringify(list(query), null, 2); }

module.exports = { FILE, analyze, exportJson, idFor, list, load, summary, upsert };
