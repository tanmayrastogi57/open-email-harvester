'use strict';

/* Local-model adapter. Compatible with Ollama/LM Studio OpenAI-style endpoints. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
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

function isNativeOllamaUrl(value) {
  try {
    const parsed = new URL(value);
    return ['http:', 'https:'].includes(parsed.protocol) && parsed.pathname.replace(/\/+$/, '').endsWith('/api/chat');
  } catch {
    return false;
  }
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

function settingsFile() {
  return process.env.OEH_MODEL_SETTINGS_FILE || path.join(os.homedir(), '.open-email-harvester', 'model-settings.json');
}

function modelStatus() {
  try {
    return JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return { model: process.env.OEH_MODEL || DEFAULT_MODEL, endpoint: process.env.OEH_MODEL_URL || DEFAULT_URL };
  }
}

function dashboardSettings() {
  const { model, endpoint } = modelStatus();
  const url = new URL(endpoint);
  return { model, endpoint: url.origin + url.pathname };
}

function chatEndpoint(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Enter a full server URL including http:// or https:// and the port.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTP or HTTPS server URL without credentials, a query, or a fragment.');
  }
  if (url.pathname === '/') url.pathname = '/api/chat';
  return url.href;
}

function saveSettings(input) {
  const endpoint = chatEndpoint(input.endpoint);
  const model = typeof input.model === 'string' ? input.model.trim() : '';
  if (!model || model.length > 256) throw new Error('Enter a model name of up to 256 characters.');
  const file = settingsFile();
  const temp = file + '.' + randomUUID() + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(temp, JSON.stringify({ model, endpoint }), { mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return { model, endpoint };
}

function requestHeaders(endpoint) {
  const headers = { 'Content-Type': 'application/json' };
  const configured = process.env.OEH_MODEL_URL || DEFAULT_URL;
  if (process.env.OEH_MODEL_API_KEY && new URL(configured).href === new URL(endpoint).href) {
    headers.Authorization = 'Bearer ' + process.env.OEH_MODEL_API_KEY;
  }
  return headers;
}

async function listModels(value) {
  const endpoint = chatEndpoint(value);
  const native = isNativeOllamaUrl(endpoint);
  const base = endpoint.replace(/\/+$/, '');
  const url = new URL(native ? 'tags' : 'models', base.replace(/\/chat\/completions$/, '/completions'));
  const response = await fetch(url, { headers: requestHeaders(endpoint), redirect: 'error', signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`Model list returned HTTP ${response.status}. You can also enter the model name manually.`);
  const data = await response.json();
  const items = native ? data.models : data.data;
  if (!Array.isArray(items)) throw new Error('The server returned an unrecognized model list.');
  return items.map(item => native ? item.name : item.id).filter(name => typeof name === 'string' && name);
}

async function chat({ model, endpoint: url }, messages, maxTokens) {
  const nativeOllama = isNativeOllamaUrl(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const headers = requestHeaders(url);
    const requestBody = nativeOllama ? {
      model,
      messages,
      stream: false,
      format: 'json',
      think: false,
      options: { temperature: 0, num_predict: maxTokens || 320 },
    } : {
      model,
      messages,
      temperature: 0,
      max_tokens: maxTokens || 500,
      stream: false,
      response_format: { type: 'json_object' },
    };
    let response = await fetch(url, {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: controller.signal,
      body: JSON.stringify(requestBody),
    });
    if (!nativeOllama && !response.ok && [400, 422].includes(response.status)) {
      delete requestBody.response_format;
      response = await fetch(url, { method: 'POST', headers, redirect: 'error', signal: controller.signal, body: JSON.stringify(requestBody) });
    }
    if (!response.ok) throw new Error(`The model server returned HTTP ${response.status} for ${model}.`);
    const body = await response.json();
    return responseText(body);
  } catch (err) {
    if (controller.signal.aborted) throw new Error(`Model request timed out after ${TIMEOUT_MS / 1000} seconds.`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function analyze(post) {
  const settings = modelStatus();
  const text = await chat(settings, [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: promptFor(post) }]);
  return Object.assign(normalize(parseJson(text)), settings);
}

async function checkHealth() {
  const settings = modelStatus();
  const start = Date.now();
  const text = await chat(settings, [{ role: 'user', content: 'Reply with the JSON object {"ok":true}.' }], 64);
  if (!text.trim()) throw new Error('The server responded, but the model returned an empty reply.');
  return { model: settings.model, elapsedMs: Date.now() - start };
}

module.exports = { analyze, isNativeOllamaUrl, normalize, parseJson, promptFor, dashboardSettings, saveSettings, listModels, checkHealth, status: () => ({ configured: true, ...modelStatus() }) };
