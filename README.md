# Open Email Harvester

**Privacy-first contact extractor for any website, any browser, and any AI.**

Scan a page to pull out emails (obfuscated ones too), phone numbers, social/profile links, names, the page title, the source URL and the company domain. Your contacts stay in your browser. If you want an AI assistant to work with them, connect it through **MCP** or a localhost **REST/OpenAPI** bridge.

> CI workflow: [`ci/github-actions-ci.yml`](ci/github-actions-ci.yml). Copy it to `.github/workflows/ci.yml` to enable GitHub Actions (lint + tests on Node 18/20/22 + web-ext lint).

## Why it's different

| | |
|---|---|
| 🔒 **Privacy-first, local-only** | Contacts live in `browser.storage.local` or a local JSON file. It has no telemetry, no analytics and no cloud backend, and it needs no API keys. |
| 🌐 **Works on any site** | Nothing is tied to a particular website. It uses `activeTab` when you click Scan. Auto-scan only runs if you turn it on and grant the optional all-sites permission. |
| 🧭 **Browser support** | Chrome, Edge, Brave, Opera and Vivaldi use the Manifest V3 service worker. The Firefox build (128+) loads the same code as background scripts. |
| 🤖 **Works with any AI** | A built-in **MCP server** covers Claude Desktop, Cursor, ChatGPT connectors and other MCP clients. A **REST bridge with an OpenAPI spec** covers everything else: custom GPT actions, LangChain, n8n, scripts. |
| 🕵️ **Catches obfuscated emails** | It finds `name [at] domain [dot] com`, `(at)/(dot)`, `AT/DOT`, `{at}`, HTML entities (`&#64;`, `&#x40;`, `&commat;`), `%40`, and `mailto:`/`tel:` links. |

## Features
- **Scan** the current page with a click or **Alt+Shift+E**, or turn on **auto-scan**.
- **Extracts** emails, phones, social links (GitHub, X/Twitter, Facebook, Instagram, YouTube, Mastodon, Bluesky and more), guessed names, page title, source URL and domain/company.
- **Validity hints that work offline:** each email is checked for syntax, matched against a disposable-domain list and flagged if it's a role account (`info@`, `support@` and so on). These checks make no network calls.
- **Manage your list:** duplicates are merged automatically. You can add tags and notes, search everything (or type `#tag` to filter by tag), filter by type and group by domain.
- **Export/import** as CSV or JSON, or **clear** everything.
- **Optional sync** to the local bridge. It defaults to localhost-only sync for the local job-analysis workflow and can be turned off in Settings.
- **LinkedIn feed mode** scans posts one at a time within a date window, keeps post-level job metadata, and loads additional results in the selected LinkedIn tab.

## Repository layout
```
extension/   MV3 extension (popup, options, background, content, src/ shared logic)
server/      mcp.js (MCP stdio server), bridge.js (REST), host.js (lifecycle), openapi.yaml, db.js, jobs.js, model.js
scripts/     Linux and Windows auto-start installers and packaging helpers
skills/      AI skills for the full extension and the outreach CRM
test/        node:test unit tests
```

## Install the extension

First, download `open-email-harvester-extension-v3.0.0.zip` from [Releases](https://github.com/tanmayrastogi57/open-email-harvester/releases) and unzip it, or clone this repo and use the `extension/` folder.

### Chrome / Brave / Opera / Vivaldi
1. Open `chrome://extensions` (`brave://extensions`, `opera://extensions`).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select the `extension/` folder.

### Microsoft Edge
1. Open `edge://extensions`.
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select `extension/`.

### Firefox (128+)
- From the repository, run `npm run build:firefox` (requires Python 3 on PATH as `python`).
- **To try it temporarily:** open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…** and pick `dist/firefox/manifest.json`.
- **To install it permanently:** sign it with `npx web-ext sign --source-dir dist/firefox` using your own AMO credentials, or install it in Developer Edition/Nightly with `xpinstall.signatures.required=false`.

The Chromium build is the `extension/` directory. Do not load `dist/firefox/manifest.json` in Chrome, Edge, or another Chromium browser; that package uses Firefox's `background.scripts` startup format.

### Release version and single-install rule (Linux bot box)

The official release version is **3.0.0**. Keep `extension/manifest.json` and `package.json` in agreement when publishing a new release. The Firefox manifest inherits the Chromium manifest version; `npm run package` uses that same version for the extension, Firefox and full-project ZIP filenames.

On the `/home/box` machine, run **exactly one** Open Email Harvester/Email Harvester installation in the Chrome profile used by the bots: either one unpacked copy or the policy-installed CRX, never both. Two copies can scan the same page and produce duplicate or conflicting results. Export any contacts and bot data you need before removing an installation; browser-local data may be tied to the extension ID. Note the active profile's **Profile Path** in `chrome://version` before quitting Chrome.

#### Option A — one unpacked installation

1. Prefer a single stable unpacked directory, `/home/box/extensions/email_harvester_v2`, containing the current Chromium build (its root must contain `manifest.json`). Do not also load `/home/box/Downloads/email_harvester` (previous unpacked ID `mckbmhpahioejjelillhijkjmebhoban`). Remove the other harvester copies from `chrome://extensions`.
2. If the old policy-installed copy is present, have the machine administrator remove only the harvester's force-install entry, `dgiknkciijepannpicccaccceejbaild;file:///opt/email-harvester/update.xml`, from the effective `ExtensionInstallForcelist`. Do not remove the entire policy or change entries for `form_autofill` or other extensions. Reload policies at `chrome://policy`, fully quit and reopen Chrome, then remove the old harvester if it is still listed. If the force-install policy cannot be removed, use Option B instead.
3. Load or reload only the selected unpacked directory in `chrome://extensions`. Verify that the displayed version is **3.0.0** and that no policy-installed or second unpacked harvester remains active.

#### Option B — one policy-installed CRX (stable extension ID)

1. Keep the existing harvester force-install entry and extension ID `dgiknkciijepannpicccaccceejbaild`. Remove all unpacked harvester copies from `chrome://extensions`, including any loaded from Downloads or `extensions/email_harvester_v2`.
2. Fully quit Chrome (including background Chrome processes, across affected profiles) before touching profile files. Back up any extension data you need first. In each affected Chrome profile, inspect `Extensions/dgiknkciijepannpicccaccceejbaild/` and remove stale version directories such as `2.0.0_0` and any other versions older than the package being deployed. For example, the old directory in the standard Default profile is `/home/box/.config/google-chrome/Default/Extensions/dgiknkciijepannpicccaccceejbaild/2.0.0_0`. Use the actual profile paths for this machine. Do not delete the whole profile, extension storage, other extension IDs, or current/newer version directories. If you find a newer installed version, do not downgrade it to 3.0.0.
3. Run this box's existing restore script to refresh the policy package in `/opt/email-harvester` from the current Chromium `extension/` build. The script must reuse the original private signing key `email_harvester.pem` that produced the policy ID; do not generate a new PEM or pack without the existing key. Keep the private key and generated CRX outside the repository; never commit either `.pem` or `.crx`. If the original key is missing, stop rather than creating a different extension ID.
4. Verify that the refreshed CRX is signed for the existing policy ID and contains manifest version **3.0.0**. Its `/opt/email-harvester/update.xml` must advertise the same `appid="dgiknkciijepannpicccaccceejbaild"` and `version="3.0.0"`, with the existing `codebase` pointing to the refreshed CRX. For later releases, use the actual packed manifest version in `update.xml`, not a fixed older number. A restart alone may not refresh a stale `file://` policy package.
5. Reopen Chrome, check `chrome://policy` for the expected force-install entry, and check `chrome://extensions` for exactly one harvester: the policy ID above at **3.0.0**, enabled, with neither unpacked copy loaded. If the old version remains or the install fails, recheck the profile paths, stale version folders, restored package, signing key and update XML before starting the bots. Do not load a second copy as a workaround.

The restore script, signing key, CRX and machine policies are deployment-specific and are not part of the public release ZIP. These instructions concern only the harvester; leave `form_autofill` and all unrelated Chrome policies unchanged.

### Using it
1. Open any page and click the toolbar icon, then **Scan this page**.
2. To scan pages as they load, open **Settings**, turn on **Auto-scan** and accept the optional permission.

### Start the local bridge

The extension cannot launch an arbitrary Node process by itself. The bridge is optional: scanning, in-browser storage and bot CSV auto-export do not need it. Contact/job sync, the dashboard, Gmail sync and model analysis use the bridge. Node.js 18+ is required, but neither Ollama nor Gmail OAuth is required for basic bridge operation.

#### Linux (systemd user service)

From the repository root, as your normal login user (do not use `sudo`):

```bash
npm run autostart:install:linux
# Equivalent: bash scripts/install-autostart.sh
curl -s http://127.0.0.1:8765/health
```

The health endpoint should return `{"ok":true}` once the bridge has started. The installer enables and starts `open-email-harvester-bridge.service` in your systemd user manager. It uses the absolute Node executable found on your current PATH (including NVM), runs from the repository, and forces `127.0.0.1:8765` even if an inherited environment or environment file sets another host or port. It restarts on failure and starts at subsequent user logins. It is not a system-wide boot service and normally stops when the user manager exits. A functioning `systemctl --user` session is required; if unavailable, use the manual command below.

```bash
systemctl --user status open-email-harvester-bridge.service
journalctl --user -u open-email-harvester-bridge.service -n 50 --no-pager
systemctl --user restart open-email-harvester-bridge.service
```

If port 8765 is already in use, stop the manually started bridge before installing/restarting the service. Rerun the installer if you move the repository or replace the Node executable (for example, after an NVM version change).

To stop and remove the autostart service:

```bash
npm run autostart:uninstall:linux
# Equivalent: bash scripts/install-autostart.sh --uninstall
```

This keeps the local data and optional environment file. Data is stored by default under `~/.open-email-harvester/`.

#### Optional Linux service configuration

A systemd user service does not automatically read exports from your interactive shell. To configure optional integrations, create a private environment file outside the repository:

```bash
config_dir="${XDG_CONFIG_HOME:-$HOME/.config}/open-email-harvester"
mkdir -p "$config_dir"
chmod 700 "$config_dir"
(umask 077; touch "$config_dir/bridge.env")
chmod 600 "$config_dir/bridge.env"
${EDITOR:-nano} "$config_dir/bridge.env"
```

Use systemd environment-file syntax (`NAME=value`, no `export`). Add only the settings you need; do not commit this file or real credentials:

```dotenv
# Optional bridge API authentication (also enter the token in extension Settings)
# OEH_TOKEN=your-private-token
# Optional Gmail OAuth (redirect: http://127.0.0.1:8765/auth/gmail/callback)
# OEH_GOOGLE_CLIENT_ID=your-client-id
# OEH_GOOGLE_CLIENT_SECRET=your-client-secret
# Optional model configuration (defaults shown)
# OEH_MODEL=qwen3:0.6b
# OEH_MODEL_URL=http://127.0.0.1:11434/api/chat
# OEH_MODEL_API_KEY=your-model-api-key
```

Uncomment only the entries you configure, then run `systemctl --user restart open-email-harvester-bridge.service`. The installer does not create or populate this file. Without Gmail credentials, Gmail is not configured; without a reachable model, analysis is unavailable. Neither prevents `/health` and the basic contact/job APIs from working. Check model readiness using **Check model health** in the dashboard; bridge health alone does not verify the model.

#### Windows (Scheduled Task)

Run this one-time setup from the repository root:

```powershell
npm run autostart:install
```

This registers a per-user Windows Scheduled Task that starts the localhost bridge at sign-in. Remove the task with:

```powershell
npm run autostart:uninstall
```

#### Manual startup and extension status

If you do not use either autostart installer, run from the repository root:

```bash
npm run bridge
# In another terminal:
curl -s http://127.0.0.1:8765/health
```

Keep the terminal running; use Ctrl+C to stop the bridge. Do not run a second instance while the login service owns the port.

In extension **Settings**, save the localhost URL and optional matching token. The bridge and Gmail statuses are separate; model readiness must be checked from the dashboard. When Chrome starts, the extension checks `/health` for a limited time and opens the dashboard only if the bridge responds successfully. If it never becomes healthy, no dashboard tab opens. The **Open the local dashboard when Chrome starts** setting can turn that tab off without stopping the service. If the bridge starts later, open the dashboard from Settings. Contact and job records stored in the browser can be synced later using the popup's **Sync** button.

The MCP entrypoint is independent of Chrome: when an AI client launches `server/mcp.js`, it checks the health endpoint and starts the same local bridge on demand if needed. Set `OEH_AUTO_START_BRIDGE=0` to disable that behavior. The MCP-started process uses the environment of its MCP client. The Linux service uses its own user-manager environment and optional `bridge.env` file; by default both use localhost.

## Connect an AI

You'll need Node 18 or newer. Clone the repo; the server has no runtime dependencies:
```bash
git clone https://github.com/tanmayrastogi57/open-email-harvester && cd open-email-harvester
```
By default, data is stored in `~/.open-email-harvester/contacts.json`, `jobs.json`, and `outreach.json`. Set `OEH_DATA`, `OEH_JOBS_DATA`, or `OEH_OUTREACH_DATA` to change those locations.

### MCP tools
| Tool | What it does |
|---|---|
| `list_contacts` | List contacts. Filter by `query`, `tag`, `type` or `domain`. |
| `search_contacts` | Full-text search |
| `add_contacts` | Add contacts (duplicates are merged) |
| `tag_contact` | Add tags or notes to a contact |
| `remove_contact` | Delete a contact |
| `extract_from_text` | Run the extractor on text or HTML the AI provides, optionally saving the results |
| `validate_email` | Offline validity hint |
| `list_domains` | Number of contacts per domain |
| `export_contacts` | Export as CSV or JSON |
| `list_job_posts` / `search_job_posts` | Search locally analyzed job posts and linked contacts |
| `job_summary` | Counts of analyzed job posts |
| `export_job_posts` | Export analyzed job posts as JSON |

### Claude Desktop
Edit `claude_desktop_config.json`. It's in `~/Library/Application Support/Claude/` on macOS and `%APPDATA%\Claude\` on Windows:
```json
{ "mcpServers": { "open-email-harvester": { "command": "node", "args": ["/ABS/PATH/open-email-harvester/server/mcp.js"] } } }
```
Restart Claude Desktop.

### Cursor
Add the same block to `~/.cursor/mcp.json`, or to `.cursor/mcp.json` in a project.

### VS Code (Copilot), Windsurf, Cline, Continue, Zed and other MCP clients
Use stdio transport with the command `node /ABS/PATH/server/mcp.js`.

### ChatGPT, custom GPTs, Gemini, local LLMs and other non-MCP tools
1. Start the bridge if you are using REST directly and have not installed the Linux or Windows auto-start service:
   ```bash
   node server/bridge.js            # http://127.0.0.1:8765
   OEH_TOKEN=choose-a-secret node server/bridge.js   # optional bearer token
   ```
2. Point your tool at the spec: `http://127.0.0.1:8765/openapi.yaml` (the same file is at [`server/openapi.yaml`](server/openapi.yaml)).
   - **Custom GPT actions:** these need a public HTTPS URL. If you want that, expose the bridge yourself through a tunnel and **set `OEH_TOKEN`**.
   - **Ollama, LM Studio, LangChain, n8n and scripts:** call the REST endpoints directly.

### Syncing the extension to the bridge
Open extension **Settings**, turn on **Sync**, keep the URL as `http://127.0.0.1:8765` and enter the token if you set one. New scans are then sent to the bridge, so your AI sees them. The **Sync** button in the popup pushes everything you've already saved.

### Outreach CRM

The local bridge also includes a privacy-first outreach tracker. It stores data at `~/.open-email-harvester/outreach.json` unless `OEH_OUTREACH_DATA` is set.

Start the bridge and open `http://127.0.0.1:8765/outreach/dashboard` to view harvested contacts, sent contacts, replies, follow-up status, and job metadata. The harvested-contact table is populated when extension **Sync** is enabled; otherwise scans remain in browser storage. The MCP server exposes `list_outreach`, `upsert_outreach`, `record_outreach_event`, `set_outreach_followup`, `outreach_summary`, and `export_outreach`.

The tracker does not send mail or scrape private addresses. Gmail synchronization can be AI-triggered through an AI client's Gmail connector, or can run directly through the bridge after the user completes local Gmail OAuth. Both paths search sent mail and replies, then write metadata using Gmail `messageId` and `threadId`. Sending a message manually in Gmail is reflected after the next sync.

The local tracker stores outreach metadata and event history, not Gmail credentials or full message bodies. The dashboard binds to `127.0.0.1` and is visible only on the machine running the bridge unless you deliberately deploy and secure it. Each person who installs the project must connect their own AI client and Gmail account; the repository contains no user outreach data.

#### Direct Gmail connection

The bridge can sync Gmail without an AI in the loop. Create a Google OAuth 2.0 client for a local/web application, enable the Gmail API, and register the exact redirect URI `http://127.0.0.1:8765/auth/gmail/callback`. See Google's [OAuth web-server flow](https://developers.google.com/identity/protocols/oauth2/web-server) and [Gmail message-list documentation](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list). Start the bridge with:

```bash
OEH_GOOGLE_CLIENT_ID=your-client-id.apps.googleusercontent.com \
OEH_GOOGLE_CLIENT_SECRET=your-client-secret \
node server/bridge.js
```

On Windows PowerShell:

```powershell
$env:OEH_GOOGLE_CLIENT_ID = 'your-client-id.apps.googleusercontent.com'
$env:OEH_GOOGLE_CLIENT_SECRET = 'your-client-secret'
node server/bridge.js
```

For Linux autostart, set the same variables in the private `bridge.env` file described above and restart the user service instead of launching a second bridge. Then click **Connect Gmail** in the dashboard or extension settings. The bridge requests read-only Gmail access, reads message metadata with `format=metadata`, stores the refresh token in `~/.open-email-harvester/gmail-tokens.json`, and syncs periodically. Set `OEH_GMAIL_SYNC_INTERVAL_MS=0` to disable background sync. The token file is local and ignored by Git; protect the machine. **Disconnect** removes the local token; revoke the app separately from the Google Account security page if needed.

The bridge and AI use the same reconciliation function. Direct Gmail sync and the MCP tool `reconcile_outreach_from_gmail` both deduplicate by Gmail message/thread IDs and can correct stale recipient, subject, role, and status metadata without storing message bodies.

Each outreach application has an `applicationId`. Separate Gmail threads for the same recruiter are tracked independently. Use the ID returned by `list_outreach` to add an event or schedule a follow-up for a particular opening. Email-only updates work when the address identifies a single application. For historical records containing sent events from multiple threads, the tracker separates the dated events by thread and keeps unassigned notes and follow-ups on the original record.

#### AI skill

The repository includes `skills/open-email-harvester/SKILL.md` for the full extension workflow and `skills/open-email-harvester-outreach/SKILL.md` for the narrower outreach CRM workflow. Install or link the relevant skill into the AI client’s skill directory. MCP tool descriptions remain the source of truth for available operations; the skills tell the AI to check connection status, sync before answering current outreach questions, preserve Gmail IDs, and avoid storing bodies or credentials.

### REST quick reference
```
GET    /health
GET    /contacts?query=&tag=&type=email|phone|social&domain=
POST   /contacts                 body: contact or [contacts]
PATCH  /contacts/{id}            body: {tags:[], notes:""}
DELETE /contacts/{id}  |  DELETE /contacts
GET    /domains
GET    /export?format=csv|json
POST   /extract                  body: {text, html, url, title, links[], save}
GET    /validate?email=
GET    /jobs?query=&postType=&isJobPost=
POST   /jobs                     store analyzed job posts
POST   /jobs/analyze             analyze one post with the configured local model
GET    /jobs/summary
GET    /jobs/export?query=&postType=
```
Example:
```bash
curl -s -X POST localhost:8765/extract -H 'content-type: application/json' \
  -d '{"text":"jane [at] example [dot] com, +1 555 010 0199","save":true}'
```

### Local job-post analysis

Open LinkedIn in its latest-first view, open the extension popup, choose a date window, and click **Scan feed posts**. Allow LinkedIn site access on the first scan. You can close the popup or switch tabs while the scan continues in the selected LinkedIn tab. The extension uses pagination, load-more buttons, or infinite scrolling to load additional posts on that tab. Reopen the popup to see progress or why the scan stopped. A scan collects up to 200 unique posts and comments and makes up to 60 advances. The extension sends each candidate post's text to the localhost bridge when **Analyze scanned LinkedIn posts with the local model** is enabled in Settings. Sponsored posts, reposts, and relevant comments are retained with a `postType`; sidebar content is not treated as a post.

Open **Model settings** in the dashboard's **Active analysis model** card. Enter the Ollama server address, including its port (for example, `http://192.168.159.1:11434` for a host reached from a VM). Choose **Load available models**, select an installed model, and save. For an OpenAI-compatible server, enter its full chat completions URL. **Check model health** sends a short prompt to the active model and reports its response time. Saved settings apply to the next analysis and survive bridge restarts.

To configure the initial defaults with environment variables, install the model on the machine running Ollama:

```powershell
ollama pull qwen3:0.6b
```

Then start the bridge on the machine running the extension. Use the Ollama host's address when the bridge runs in a VM.

```powershell
$env:OEH_MODEL = 'qwen3:0.6b'
$env:OEH_MODEL_URL = 'http://127.0.0.1:11434/api/chat'
node server/bridge.js
```

For Linux autostart, put `OEH_MODEL`, `OEH_MODEL_URL` and (if needed) `OEH_MODEL_API_KEY` in the private `bridge.env` file and restart the user service instead. The default uses Ollama's native JSON endpoint with Qwen3 thinking disabled; this is substantially faster on CPU-only machines. The extension first applies a cheap job-opportunity heuristic, still extracts contacts from every post, and only sends likely job posts to the model. Previously analyzed posts are reused on later scans.

For a stronger local machine, use a larger model instead:

```powershell
$env:OEH_MODEL = 'qwen3:1.7b'
```

The model must return structured JSON. Unknown fields are stored as `null` or empty arrays, and extracted evidence snippets and confidence values are stored with the job record. The model sees post text transiently; the local database stores normalized job metadata, source identifiers, evidence, and contact metadata rather than the full page.

## Development
```bash
npm ci
npm test          # unit tests (node:test)
npm run lint      # eslint
npm run lint:ext  # web-ext lint
npm run package   # builds dist/*.zip
```

## Responsible use
Only collect contact data you're allowed to process, and follow privacy and anti-spam laws (GDPR, CAN-SPAM, etc.) and each site's terms. The tool doesn't get around logins or paywalls. Feed scans operate in the LinkedIn tab you select.

## License
[MIT](LICENSE)
