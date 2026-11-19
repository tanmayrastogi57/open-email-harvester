'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const localModel = require('../server/model.js');

test('local model adapter parses JSON fences and normalizes extraction fields', () => {
  const value = localModel.parseJson('```json\n{"isJobPost":true,"role":"Backend Engineer"}\n```');
  const result = localModel.normalize(Object.assign(value, { experience: { minimumYears: 3 }, requiredSkills: ['Python'] }));
  assert.equal(result.isJobPost, true);
  assert.equal(result.role, 'Backend Engineer');
  assert.equal(result.experienceMinYears, 3);
  assert.deepEqual(result.requiredSkills, ['Python']);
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
