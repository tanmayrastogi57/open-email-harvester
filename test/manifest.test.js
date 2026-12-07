'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const chromium = require('../extension/manifest.json');
const firefox = require('../scripts/firefox-manifest.json');

test('MV3 targets load the same background scripts using their own startup mechanism', () => {
  assert.equal(chromium.manifest_version, 3);
  assert.deepEqual(Object.keys(chromium.background), ['service_worker']);
  assert.deepEqual(Object.keys(firefox.background), ['scripts']);
  const extension = path.join(__dirname, '../extension');
  const worker = chromium.background.service_worker;
  const scripts = [];
  const event = { addListener() {} };
  vm.runInNewContext(fs.readFileSync(path.join(extension, worker), 'utf8'), {
    importScripts: (...files) => scripts.push(...files),
    chrome: { alarms: { onAlarm: event }, runtime: { onMessage: event, onStartup: event, onInstalled: event }, permissions: { onAdded: event, onRemoved: event }, storage: { onChanged: event }, tabs: { onUpdated: event } },
  });
  assert.deepEqual(firefox.background.scripts, [...scripts, worker]);
  for (const file of scripts) assert.ok(fs.statSync(path.join(extension, file)).isFile(), file);
});
