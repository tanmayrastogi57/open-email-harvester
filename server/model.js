'use strict';

/* Local-model adapter. Compatible with Ollama/LM Studio OpenAI-style endpoints. */
const DEFAULT_URL = 'http://127.0.0.1:11434/api/chat';
const DEFAULT_MODEL = 'qwen3:0.6b';
const TIMEOUT_MS = Number(process.env.OEH_MODEL_TIMEOUT_MS || 45000);

const SYSTEM_PROMPT = `You extract structured job information from one visible social-media post.
Return exactly one JSON object and nothing else. Do not copy the input object and do not add sourceUrl, postType, postedAt, author, text, or links as output keys.
The JSON object must contain exactly these keys:
isJobPost, company, role, experienceMinYears, experienceMaxYears, requiredSkills, preferredSkills, location, workMode, employmentType, salary, author, authorProfileUrl, contacts, evidence, confidence.
Use this shape:
{"isJobPost":true,"company":null,"role":null,"experienceMinYears":null,"experienceMaxYears":null,"requiredSkills":[],"preferredSkills":[],"location":null,"workMode":null,"employmentType":null,"salary":null,"author":null,"authorProfileUrl":null,"contacts":[],"evidence":[],"confidence":{"overall":0,"company":0,"role":0,"experience":0,"skills":0}}
Use null for an unknown scalar and [] for an unknown list. Numbers in confidence must be between 0 and 1.
Only treat a post as a job opportunity when the text contains hiring or role evidence.
Keep exact wording in evidence snippets. Distinguish required skills from preferred skills.
For contacts, return only email addresses, phone numbers, or public profile URLs present in the input.
For evidence, return objects with field and text keys. For contacts, return objects with value and type keys.`;

function asArray(value) {
  if (Array.isArray(value)) return value.filter((x) => x != null).map(String);
  if (value == null || value === '') return [];
  return [String(value)];
}

function scalar(value) {
  return value == null || value === '' ? null : String(value).trim() || null;
}

function numberValue(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function yearsFrom(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return numberValue(value);
  const match = String(value).match(/(\d+(?:\.\d+)?)/);
  return match ? numberValue(match[1]) : null;
}

function booleanValue(value) {
  if (typeof value === 'string') return !['false', 'no', '0'].includes(value.trim().toLowerCase());
  return Boolean(value);
}

function cleanEvidence(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    if (typeof item === 'string') return { field: 'general', text: item };
    return { field: scalar(item.field) || 'general', text: scalar(item.text || item.evidence) || '' };
  }).filter((item) => item.text);
}

function cleanContacts(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    if (typeof item === 'string') return { value: item };
    return {
      value: scalar(item.value || item.email || item.phone || item.url),
      type: scalar(item.type),
      name: scalar(item.name),
      profileUrl: scalar(item.profileUrl || item.url),
    };
  }).filter((item) => item.value);
}

function normalize(raw) {
  raw = raw && typeof raw === 'object' ? raw : {};
  const exp = raw.experience && typeof raw.experience === 'object' ? raw.experience : {};
  const confidence = raw.confidence && typeof raw.confidence === 'object' ? raw.confidence : {};
  const role = scalar(raw.role || raw.jobTitle || raw.title);
  const company = scalar(raw.company);
  const requiredSkills = asArray(raw.requiredSkills);
  const isJobPost = raw.isJobPost == null
    ? Boolean(role || company || requiredSkills.length || raw.experience || raw.experienceMinYears)
    : booleanValue(raw.isJobPost);
  return {
    isJobPost,
    company,
    role,
    experienceMinYears: yearsFrom(raw.experienceMinYears ?? raw.minimumYears ?? exp.minimumYears ?? exp.minYears ?? raw.experience),
    experienceMaxYears: yearsFrom(raw.experienceMaxYears ?? raw.maximumYears ?? exp.maximumYears ?? exp.maxYears),
    requiredSkills,
    preferredSkills: asArray(raw.preferredSkills),
    location: scalar(raw.location),
    workMode: scalar(raw.workMode),
    employmentType: scalar(raw.employmentType),
    salary: scalar(raw.salary),
    author: scalar(raw.author),
    authorProfileUrl: scalar(raw.authorProfileUrl),
    contacts: cleanContacts(raw.contacts ?? raw.contact),
    evidence: cleanEvidence(raw.evidence),
    confidence: {
      overall: numberValue(raw.confidence?.overall ?? raw.confidence) ?? 0,
      company: numberValue(confidence.company),
      role: numberValue(confidence.role),
      experience: numberValue(confidence.experience),
      skills: numberValue(confidence.skills),
    },
  };
}

function parseJson(text) {
  const source = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(source); } catch { /* Try the first JSON object in a verbose response. */ }
  const start = source.indexOf('{');
  const end = source.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('Local model did not return a JSON object');
  return JSON.parse(source.slice(start, end + 1));
}

function responseText(body) {
  return body?.choices?.[0]?.message?.content || body?.message?.content || body?.response || '';
}

function promptFor(post) {
  return JSON.stringify({
    sourceUrl: post.sourceUrl || post.url || null,
    postType: post.postType || 'unknown',
    postedAt: post.postedAt || null,
    author: post.author || null,
    text: String(post.text || '').slice(0, 30000),
    links: Array.isArray(post.links) ? post.links.slice(0, 100) : [],
  }, null, 2);
}

async function analyze(post) {
  const url = process.env.OEH_MODEL_URL || DEFAULT_URL;
  const model = process.env.OEH_MODEL || DEFAULT_MODEL;
  const nativeOllama = /127\.0\.0\.1:11434\/api\/chat|localhost:11434\/api\/chat/i.test(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (process.env.OEH_MODEL_API_KEY) headers.Authorization = 'Bearer ' + process.env.OEH_MODEL_API_KEY;
    const messages = [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: promptFor(post) }];
    const requestBody = nativeOllama ? {
      model,
      messages,
      stream: false,
      format: 'json',
      think: false,
      options: { temperature: 0, num_predict: 320 },
    } : {
      model,
      messages,
      temperature: 0,
      max_tokens: 500,
      stream: false,
      response_format: { type: 'json_object' },
    };
    let response = await fetch(url, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify(requestBody),
    });
    if (!nativeOllama && !response.ok && [400, 422].includes(response.status)) {
      delete requestBody.response_format;
      response = await fetch(url, { method: 'POST', headers, signal: controller.signal, body: JSON.stringify(requestBody) });
    }
    if (!response.ok) throw new Error(`Local model request failed (${response.status})`);
    const body = await response.json();
    return Object.assign(normalize(parseJson(responseText(body))), { model, endpoint: url });
  } finally {
    clearTimeout(timer);
  }
}

function modelStatus() {
  return { configured: true, model: process.env.OEH_MODEL || DEFAULT_MODEL, endpoint: process.env.OEH_MODEL_URL || DEFAULT_URL };
}

module.exports = { analyze, normalize, parseJson, promptFor, status: modelStatus };
