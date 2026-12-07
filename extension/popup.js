/* global OEHStore, OEHBotModel */
const api = globalThis.browser || globalThis.chrome;
const $ = (id) => document.getElementById(id);
let contacts = [];
let sourceTab;

function showFeedStatus(status) {
  if (!status) return;
  const active = status.phase === 'reading' || status.phase === 'analyzing';
  $('scanFeed').disabled = active;
  if (active) {
    $('feedStatus').textContent = `Scanning this tab · ${status.scanned} posts found · ${status.analyzed} processed`;
  } else {
    const outcome = status.phase === 'error' ? `Scan interrupted · ${status.reason}` : status.reason;
    $('feedStatus').textContent = `${outcome} · ${status.analyzed} posts processed · ${status.modelAnalyzed} model analyzed${status.modelCached ? ` · ${status.modelCached} cached` : ''} · ${status.jobPosts} jobs · ${status.contactsAdded} new contacts${status.errors ? ` · ${status.errors} model errors` : ''}`;
  }
}

api.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.feedStatus) {
    showFeedStatus(changes.feedStatus.newValue);
    if (['done', 'error'].includes(changes.feedStatus.newValue?.phase)) void load();
  }
});

async function load() { const data = await api.storage.local.get(['contacts', 'jobPosts']); contacts = data.contacts || []; $('jobCount').textContent = ` · ${((data.jobPosts || []).length)} job posts`; render(); }
async function editContacts(edit) {
  await navigator.locks.request('oeh-contacts', async () => {
    const latest = (await api.storage.local.get('contacts')).contacts || [];
    await api.storage.local.set({ contacts: edit(latest) });
  });
  await load();
}

function updateContact(c, field, value) {
  return editContacts((latest) => latest.map((item) => OEHStore.key(item) === OEHStore.key(c) ? { ...item, [field]: value } : item));
}

function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

function itemView(c) {
  const d = el('div', 'item');
  const v = el('div', 'v', c.email || c.phone || c.url);
  if (c.validity) v.appendChild(el('span', 'badge ' + c.validity, c.validity));
  v.appendChild(el('span', 'badge', c.type));
  d.appendChild(v);
  d.appendChild(el('div', 'meta', [c.name, c.domain, c.pageTitle].filter(Boolean).join(' · ')));
  const tags = el('input'); tags.placeholder = 'tags (comma separated)'; tags.value = (c.tags || []).join(', ');
  tags.onchange = () => { void updateContact(c, 'tags', tags.value.split(',').map((t) => t.trim()).filter(Boolean)); };
  const notes = el('input'); notes.placeholder = 'notes'; notes.value = c.notes || '';
  notes.onchange = () => { void updateContact(c, 'notes', notes.value); };
  d.append(tags, notes);
  return d;
}

function render() {
  const q = $('q').value.trim();
  const tagMatch = q.match(/^#(\S+)$/);
  const shown = OEHStore.filter(contacts, tagMatch ? { tag: tagMatch[1], type: $('type').value } : { query: q, type: $('type').value });
  const list = $('list'); list.replaceChildren();
  if ($('group').checked) {
    const g = OEHStore.groupByDomain(shown);
    for (const dom of Object.keys(g).sort()) { list.appendChild(el('h4', null, dom + ' (' + g[dom].length + ')')); g[dom].forEach((c) => list.appendChild(itemView(c))); }
  } else shown.forEach((c) => list.appendChild(itemView(c)));
  $('count').textContent = shown.length + ' / ' + contacts.length;
}

function download(name, data, mime) {
  const a = el('a'); a.href = URL.createObjectURL(new Blob([data], { type: mime })); a.download = name; a.click();
}

$('scan').onclick = async () => {
  $('status').textContent = 'Scanning…';
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  const r = await api.runtime.sendMessage({ type: 'scan', tabId: tab.id });
  $('status').textContent = r && r.error ? r.error : `+${r.added} new (${r.scan.emails} emails, ${r.scan.phones} phones, ${r.scan.socials} links)${r.sync && r.sync.synced ? ' · synced to dashboard' : ' · saved locally; enable bridge sync in Settings'}`;
  load();
};
// Resolve the source tab when the popup opens so a permission prompt cannot change the target.
async function initializeFeedButton() {
  [sourceTab] = await api.tabs.query({ active: true, currentWindow: true });
  const { feedStatus } = await api.storage.session.get('feedStatus');
  $('scanFeed').disabled = false;
  showFeedStatus(feedStatus);
}
$('scanFeed').onclick = async () => {
  $('scanFeed').disabled = true;
  try {
    if (!/^https:\/\/(?:www\.)?linkedin\.com\//i.test(sourceTab?.url || '')) throw new Error('Open a LinkedIn feed or post search before scanning.');
    const granted = await api.permissions.request({ origins: ['https://www.linkedin.com/*', 'https://linkedin.com/*'] });
    if (!granted) throw new Error('LinkedIn site access is needed to scan this tab.');
    const r = await api.runtime.sendMessage({ type: 'scanFeed', tabId: sourceTab.id, options: { days: Number($('feedDays').value) } });
    if (r?.error) throw new Error(r.error);
    showFeedStatus((await api.storage.session.get('feedStatus')).feedStatus);
  } catch (e) {
    $('feedStatus').textContent = String(e.message || e);
    $('scanFeed').disabled = false;
  }
};
$('q').oninput = render; $('type').onchange = render; $('group').onchange = render;
$('csv').onclick = () => download('contacts.csv', OEHStore.toCSV(contacts), 'text/csv');
$('json').onclick = () => download('contacts.json', JSON.stringify(contacts, null, 2), 'application/json');
$('import').onchange = async (e) => {
  const f = e.target.files[0]; if (!f) return;
  try {
    if (f.size > 15_000_000) throw new Error('Import too large (15 MB limit)');
    const text = (await f.text()).replace(/^\ufeff/, '');
    const items = /\.csv$/i.test(f.name) ? OEHStore.parseCSV(text) : JSON.parse(text);
    if (!Array.isArray(items) || items.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) throw new Error('Expected an array of contacts');
    await editContacts((latest) => OEHBotModel.mergeContacts(OEHStore.merge, latest, items, false).list);
    $('status').textContent = 'Import saved locally';
  } catch (error) {
    $('status').textContent = String(error.message || error);
  } finally { e.target.value = ''; }
};
$('sync').onclick = async () => { const r = await api.runtime.sendMessage({ type: 'syncAll' }); $('status').textContent = r && r.synced ? 'Synced to bridge' : 'Sync off or bridge unreachable'; };
$('clear').onclick = () => { if (confirm('Delete all saved contacts?')) void editContacts(() => []); };
load();
void initializeFeedButton();
