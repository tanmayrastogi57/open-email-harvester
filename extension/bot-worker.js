/* global importScripts, OEHStore, OEHBotModel, OEHFilters */
// Load the shared contact policy before background/feed handlers.
if (typeof importScripts === 'function' && typeof OEHStore === 'undefined') {
  importScripts('src/browser-shim.js', 'src/extractor.js', 'src/validate.js', 'src/store.js', 'src/bot-model.js', 'src/filters.js', 'src/auto-scan-core.js', 'src/feed-page.js', 'src/feed-run.js', 'background.js');
}
(function () {
  'use strict';
  // The manifest test uses a stub importScripts that only records file names.
  if (typeof OEHStore === 'undefined' || typeof OEHBotModel === 'undefined') return;
  const api = globalThis.browser || globalThis.chrome;
  const baseMerge = OEHStore.merge;
  // All existing background/feed merge calls are live captures. Popup imports
  // run in a separate context and use mergeContacts(..., false) explicitly.
  OEHStore.merge = (list, items) => OEHBotModel.mergeContacts(baseMerge, list, items, true);
  const CSV = 'email_harvester/emails.csv';
  const JSON_FILE = 'email_harvester/emails.json';

  function dataURL(mime, content) {
    const bytes = new TextEncoder().encode(content);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return `data:${mime};charset=utf-8;base64,${btoa(binary)}`;
  }
  function waitForDownload(id) {
    return new Promise((resolve, reject) => {
      let timer;
      let settled = false;
      function finish(error) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        api.downloads.onChanged.removeListener(changed);
        if (error) reject(error); else resolve();
      }
      function check(state, error) {
        if (state === 'complete') finish();
        if (state === 'interrupted') finish(new Error(error || 'Download interrupted'));
      }
      function changed(delta) {
        if (delta.id === id) check(delta.state?.current, delta.error?.current);
      }
      api.downloads.onChanged.addListener(changed);
      timer = setTimeout(() => {
        void api.downloads.cancel(id).catch(() => {}).finally(() => finish(new Error('Download timed out')));
      }, 20000);
      // A data URL can complete before the listener is registered.
      api.downloads.search({ id }).then(([item]) => {
        if (item) check(item.state, item.error);
        else finish(new Error('Download not found'));
      }, finish);
    });
  }
  async function download(filename, mime, content) {
    const id = await api.downloads.download({ url: dataURL(mime, content), filename, conflictAction: 'overwrite', saveAs: false });
    await waitForDownload(id);
  }
  async function exportLatest() {
    await navigator.locks.request('oeh-bot-export', async () => {
      const items = await navigator.locks.request('oeh-contacts', async () => {
        const { contacts, settings } = await api.storage.local.get(['contacts', 'settings']);
        const ignored = OEHFilters.ignoredEmails(settings || {});
        const old = Array.isArray(contacts) ? contacts : [];
        const clean = OEHFilters.filterContacts(old, ignored);
        if (clean.length !== old.length) await api.storage.local.set({ contacts: clean });
        return OEHFilters.filterContacts(OEHBotModel.records(clean), ignored);
      });
      const json = JSON.stringify(items, null, 2) + '\n';
      // Both files are attempted even if one download fails.
      const errors = [];
      for (const [name, mime, data] of [[CSV, 'text/csv', OEHBotModel.toCSV(items)], [JSON_FILE, 'application/json', json]]) {
        try { await download(name, mime, data); } catch (error) { errors.push(`${name}: ${error.message || error}`); }
      }
      if (errors.length) throw new Error(errors.join('; '));
    });
  }
  function scheduleExport() {
    void exportLatest().catch((error) => console.warn('[OEH] Bot export failed:', error.message || error));
  }
  api.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (Object.prototype.hasOwnProperty.call(changes, 'contacts') || Object.prototype.hasOwnProperty.call(changes, 'settings'))) scheduleExport();
  });
  api.runtime.onInstalled.addListener(scheduleExport);
  api.runtime.onStartup.addListener(scheduleExport);
})();
