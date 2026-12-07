'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const unitName = 'open-email-harvester-bridge.service';
const response = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const makeEvent = () => ({ addListener() {} });

function browserHarness(file, fetch, settings = {}) {
  const elements = new Map();
  const tabs = [];
  const checkboxIds = ['autoScan', 'syncEnabled', 'analysisEnabled', 'openDashboardOnStartup', 'allSites'];
  const api = {
    storage: { local: { get: async () => ({ settings }) }, onChanged: makeEvent() },
    runtime: { onStartup: makeEvent(), onInstalled: makeEvent(), onMessage: makeEvent() },
    permissions: { onAdded: makeEvent(), onRemoved: makeEvent() },
    alarms: { onAlarm: makeEvent() },
    tabs: { create: async (tab) => { tabs.push(tab.url); } },
  };
  const context = vm.createContext({
    chrome: api, fetch, AbortSignal, console,
    OEHAutoScan: { DEFAULT_SITES: [] }, OEHFilters: { ignoredEmails: () => [] },
    setTimeout: (callback) => callback(), setInterval() {},
    document: { getElementById(id) {
      if (!elements.has(id)) elements.set(id, { dataset: {}, textContent: '', type: checkboxIds.includes(id) ? 'checkbox' : 'text' });
      return elements.get(id);
    } },
  });
  vm.runInContext(fs.readFileSync(path.join(root, 'extension', file), 'utf8'), context);
  return { elements, tabs, run: (code) => vm.runInContext(code, context) };
}

test('startup never opens the dashboard when health is unreachable', async () => {
  let attempts = 0;
  const h = browserHarness('background.js', async () => { attempts++; throw new Error('offline'); });
  await h.run('openDashboardOnStartup()');
  assert.equal(attempts, 12);
  assert.deepEqual(h.tabs, []);
});

test('startup ignores an unrelated HTTP 200 response and opens only on valid health', async () => {
  let attempts = 0;
  const h = browserHarness('background.js', async () => response(++attempts === 1 ? {} : { ok: true }));
  await h.run('openDashboardOnStartup()');
  assert.equal(attempts, 2);
  assert.deepEqual(h.tabs, ['http://127.0.0.1:8765/outreach/dashboard']);
});

test('startup disabled or disabled during retry never opens a dashboard', async () => {
  const settings = { openDashboardOnStartup: false };
  let attempts = 0;
  const h = browserHarness('background.js', async () => { attempts++; settings.openDashboardOnStartup = false; return response({ ok: true }); }, settings);
  await h.run('openDashboardOnStartup()');
  assert.equal(attempts, 0);
  settings.openDashboardOnStartup = true;
  await h.run('openDashboardOnStartup()');
  assert.equal(attempts, 1);
  assert.deepEqual(h.tabs, []);
});

test('settings distinguish offline bridge, unconfigured Gmail, unauthorized Gmail and unknown model', async () => {
  let mode = 'offline';
  const calls = [];
  const h = browserHarness('options.js', async (url, opts) => {
    calls.push(url);
    if (mode === 'offline') throw new Error('offline');
    if (url.endsWith('/health')) return response({ ok: true });
    assert.equal(opts.headers.Authorization, 'Bearer test-token');
    return mode === 'unauthorized' ? response({}, 401) : response({ configured: false, connected: false });
  }, { bridgeToken: 'test-token' });
  await h.run('gmailStatus()');
  const get = (id) => h.elements.get(id);
  assert.match(get('bridgeStatus').textContent, /Bridge unavailable/);
  assert.equal(get('connectGmail').disabled, true);
  assert.equal(get('openBridgeDashboard').disabled, true);
  mode = 'online';
  await h.run('gmailStatus()');
  assert.match(get('bridgeStatus').textContent, /Bridge online/);
  assert.match(get('gmailStatus').textContent, /not configured/);
  assert.match(get('modelStatus').textContent, /not checked/);
  assert.equal(get('connectGmail').disabled, true);
  assert.equal(get('openBridgeDashboard').disabled, false);
  mode = 'unauthorized';
  await h.run('gmailStatus()');
  assert.match(get('bridgeStatus').textContent, /Bridge online/);
  assert.match(get('gmailStatus').textContent, /unauthorized/);
  assert.ok(calls.every((url) => !url.includes('/model/')));
});

test('Linux installer creates a user unit, pins loopback, reinstalls and uninstalls', { skip: process.platform !== 'linux' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oeh autostart '));
  try {
    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'systemctl'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$OEH_TEST_LOG"\n', { mode: 0o755 });
    const log = path.join(tmp, 'calls');
    const config = path.join(tmp, 'config');
    const env = { ...process.env, PATH: `${bin}:${path.dirname(process.execPath)}:${process.env.PATH}`, XDG_CONFIG_HOME: config, OEH_TEST_LOG: log };
    const run = (...args) => spawnSync('bash', [path.join(root, 'scripts/install-autostart.sh'), ...args], { env, encoding: 'utf8' });
    const install = run();
    assert.equal(install.status, 0, install.stderr);
    const unitPath = path.join(config, 'systemd/user', unitName);
    const unit = fs.readFileSync(unitPath, 'utf8');
    assert.ok(unit.includes(`WorkingDirectory=${root}`));
    assert.ok(unit.includes('OEH_HOST=127.0.0.1 OEH_PORT=8765'));
    assert.ok(unit.includes('Restart=on-failure'));
    assert.ok(unit.includes('WantedBy=default.target'));
    assert.ok(unit.includes(`EnvironmentFile=-${config}/open-email-harvester/bridge.env`));
    const envFile = path.join(config, 'open-email-harvester/bridge.env');
    assert.equal(fs.existsSync(envFile), false);
    fs.mkdirSync(path.dirname(envFile));
    fs.writeFileSync(envFile, '# local configuration\n');
    assert.equal(run().status, 0);
    assert.equal(fs.readFileSync(unitPath, 'utf8'), unit);
    assert.equal(run('--uninstall').status, 0);
    assert.equal(fs.existsSync(unitPath), false);
    assert.equal(fs.readFileSync(envFile, 'utf8'), '# local configuration\n');
    assert.equal(run('--uninstall').status, 0);
    const calls = fs.readFileSync(log, 'utf8');
    assert.match(calls, new RegExp(`--user enable ${unitName}`));
    assert.match(calls, new RegExp(`--user restart ${unitName}`));
    assert.match(calls, new RegExp(`--user disable --now ${unitName}`));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
