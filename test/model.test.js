'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oeh-model-'));
process.env.OEH_MODEL_SETTINGS_FILE = path.join(dir, 'settings.json');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const localModel = require('../server/model.js');

test('local model adapter parses JSON fences and normalizes extraction fields', () => {
  const value = localModel.parseJson('```json\n{"isJobPost":true,"role":"Backend Engineer"}\n```');
  const result = localModel.normalize(Object.assign(value, { experience: { minimumYears: 3 }, requiredSkills: ['Python'] }));
  assert.equal(result.isJobPost, true);
  assert.equal(result.role, 'Backend Engineer');
  assert.equal(result.experienceMinYears, 3);
  assert.deepEqual(result.requiredSkills, ['Python']);
});

test('local model adapter keeps native Ollama mode for a host machine URL', async () => {
  const previousFetch = global.fetch;
  const previousUrl = process.env.OEH_MODEL_URL;
  process.env.OEH_MODEL_URL = 'http://192.168.56.1:11434/api/chat';
  global.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.format, 'json');
    assert.equal(body.think, false);
    assert.equal(body.options.num_predict, 320);
    return new Response(JSON.stringify({ message: { content: '{"isJobPost":false}' } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const result = await localModel.analyze({ sourceUrl: 'https://www.linkedin.com/posts/example', text: 'Visible post' });
    assert.equal(result.isJobPost, false);
  } finally {
    global.fetch = previousFetch;
    if (previousUrl == null) delete process.env.OEH_MODEL_URL; else process.env.OEH_MODEL_URL = previousUrl;
  }
});

test('local model adapter sends only the bounded post payload', async () => {
  const previousFetch = global.fetch;
  const previousUrl = process.env.OEH_MODEL_URL;
  process.env.OEH_MODEL_URL = 'http://127.0.0.1:11434/v1/chat/completions';
  global.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.messages[1].content.includes('Visible hiring post'), true);
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"isJobPost":true,"company":"Example","role":"Backend Engineer"}' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const result = await localModel.analyze({ sourceUrl: 'https://www.linkedin.com/posts/example', text: 'Visible hiring post' });
    assert.equal(result.company, 'Example');
    assert.equal(result.role, 'Backend Engineer');
  } finally {
    global.fetch = previousFetch;
    if (previousUrl == null) delete process.env.OEH_MODEL_URL; else process.env.OEH_MODEL_URL = previousUrl;
  }
});
