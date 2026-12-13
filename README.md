# toolbox-mcp

[![M8ven Verified](https://m8ven.ai/badge/mcp/acsdd-toolbox-mcp-12f9lc?variant=verified&v=d19a97a36f93ae9d30c3cb51d3bfcf15)](https://m8ven.ai/mcp/acsdd-toolbox-mcp-12f9lc?s=readme)
[![CI](https://github.com/acsdd/toolbox-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/acsdd/toolbox-mcp/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/acsdd/toolbox-mcp?style=flat-square)](https://github.com/acsdd/toolbox-mcp/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-9cf37e?style=flat-square)](LICENSE)

**Status:** `external_UAT` — released for acceptance testing outside the team. ![status](https://img.shields.io/badge/status-external_UAT-9cf37e?style=flat-square)

**Site:** <https://acsdd.github.io/toolbox-mcp/> — The project landing page.

Local-first MCP server: the shared [Toolbox widgets](https://github.com/acsdd/toolbox-widgets) — **crypto watch**, **Gmail announcer**, **resource monitor** — the **Model Farm** (catalog, fit scoring, local runtimes), the module **Marketplace** and remote MCP servers, all behind one tool surface, plus a small ops panel on `http://127.0.0.1:3851`.

![The Model Farm ops panel: the MCP tool surface, live activity and the client configuration](docs/panel-overview.png)

## Quick start

1. Download the Model Farm installer below and run it — no Node.js and no
   administrator rights.
2. Start **Model Farm**. The window is the ops panel: Overview, Model Farm,
   Terminal and Marketplace.
3. To use the same tools inside Claude Desktop, Cursor or another MCP client,
   open **Overview → Connect an MCP client** and copy the configuration shown
   there. It is generated for this installation.

The complete guide is [Install Model Farm on Windows](docs/install.md). Client
setup for Claude Desktop, Cursor and other MCP clients is in
[Use the tools from an MCP client](docs/mcp-clients.md).

## Download the Model Farm app

The Model Farm is that server as a Windows app: the ops panel, the Model Farm,
the Marketplace, the Terminal and the MCP tool catalogue in one window. It needs
no Node.js and no administrator rights.

| Build | What it is | Size |
| --- | --- | --- |
| [`ModelFarm-Setup-0.9.27.exe`](https://github.com/acsdd/toolbox-mcp/releases/download/v0.9.27/ModelFarm-Setup-0.9.27.exe) | Assisted installer — no administrator rights, you pick the folder, optional Desktop and Start-menu shortcuts | 124.8 MB |
| [`ModelFarm-Portable-0.9.27.exe`](https://github.com/acsdd/toolbox-mcp/releases/download/v0.9.27/ModelFarm-Portable-0.9.27.exe) | No installer and no registry writes; its data lives next to the executable | 113.2 MB |

Install, update, roll back and uninstall are described in
[docs/install.md](docs/install.md). Older builds are on the
[releases page](https://github.com/acsdd/toolbox-mcp/releases). The binaries are
not code-signed, so Windows SmartScreen shows an "unverified publisher" warning
on first start. Each release ships
[`SHA256SUMS.txt`](https://github.com/acsdd/toolbox-mcp/releases/download/v0.9.27/SHA256SUMS.txt)
so a download can be checked with `sha256sum -c SHA256SUMS.txt`.

Part of the Toolbox family:

| App | Repo |
| --- | --- |
| Toolbox (desktop) | [`toolbox-desktop`](https://github.com/acsdd/toolbox-desktop) |
| NAS companion | [`toolbox-nas`](https://github.com/acsdd/toolbox-nas) |
| Shared widget core | [`toolbox-widgets`](https://github.com/acsdd/toolbox-widgets) |

## Tools

| Tool | What it does |
| --- | --- |
| `toolbox_status` | Read MCP readiness, version, transport, panel address and registered tool count |
| `crypto_status` / `crypto_refresh` / `crypto_set_watchlist` / `crypto_series` | CoinGecko watchlist and price history |
| `gmail_status` / `gmail_check` / `gmail_connect` / `gmail_disconnect` | Read-only Gmail IMAP checks (App Password, 16 chars) |
| `system_stats` / `system_processes` | CPU / memory / disk and top processes |
| `llamafarm_status` / `llamafarm_catalog` / `llamafarm_score` / `llamafarm_refresh` | Model Farm: HuggingFace catalog fit-scored against this machine; `status` also returns a 0–100 PC scorecard |
| `llamafarm_grade` | Rate this PC 0–100, and grade one model against it (weakest-link weighted) when a repo is given |
| `llamafarm_install` | Pull a catalog model into the local runtime (Ollama by default, or the runtime you picked) |
| `llamafarm_search` / `llamafarm_quants` | Search HuggingFace live beyond the cached catalog, and list every GGUF quantization of a repo — smallest first, with real file sizes — before installing |
| `llamafarm_remove` | Remove an installed Ollama model by repo id or exact local name |
| `llamafarm_run_now` / `llamafarm_progress` | Best green model per task right now; status, percent and bytes of tracked folder downloads |
| `llamafarm_cancel` | Stop an in-progress GGUF download started by the panel or a tool (Ollama-owned pulls cannot be cancelled from the panel and keep running in the background) |
| `llamafarm_notes` / `llamafarm_note` | Read or save the free-form note kept per model repo (why you kept it, which quant fits); the panel shows it in the model detail |
| `llamafarm_inference_status` | Live inference status for the active model: runtime, session duration, RAM/VRAM usage, tokens/sec, and latency; returns null fields when no model is running |
| `llamafarm_inference_actuals` | Persisted inference actuals (peak RAM/VRAM, mean tokens/sec, mean latency) for every model that has run; filter by repo id prefix with the optional `repo` parameter |
| `runtimes_detect` / `runtimes_install` / `runtimes_use` / `runtimes_models` / `runtimes_download` | Local model runtimes: find Ollama, LM Studio, llama.cpp, Jan, GPT4All, KoboldCpp, LocalAI, vLLM, llamafile and text-generation-webui, install Ollama, and choose which one the Model Farm installs into |
| `marketplace_list` / `marketplace_install` / `marketplace_uninstall` | Live module marketplace (public registry, installs via the bundle validator) |
| `remote_status` | Connected remote MCP servers and their tool counts |
| `gateway_status` / `gateway_requests` | Local AstrLink gateway: providers and subscription health, routing posture, capture/privacy settings, alerts, and recent call metadata (read-only, cached 30s) |
| `widgets_export` / `widgets_import` | Portable widget bundles (same format as Toolbox and the NAS app) |

## Ops panel

`http://127.0.0.1:3851` (override with `TOOLBOX_MCP_PORT`), localhost only.

The AstrLink Gateway section requires the AstrLink desktop and its agent tools
for this host. Install AstrLink, add local Ollama as a provider using the
[provider setup guide](https://docs.astrsk.ai/en/How-to-connect-providers),
then install the **AstrLink Gateway** feature from Marketplace. Model Farm
installs can also show the provider settings needed to connect each Ollama
model to AstrLink.

- **Overview** — the server's front page. A hero card states the identity of the
  running server (version, transport, panel URL, repo link), four stat tiles
  count the MCP tools, the recorded tool calls and the failures, and the
  **MCP tool surface** lists every tool the server exposes — grouped by
  feature (Crypto watch, Gmail announcer, Resource monitor, Model Farm,
  Local runtimes, AstrLink gateway, Marketplace, Remote servers, Widget bundles),
  searchable
  by name or purpose and filterable by group, with each tool's parameter
  schema shown as chips. A **Live activity** feed on the right lists the tool
  calls as they land, with outcome and duration, and below it **Connect an MCP
  client** shows the exact `mcpServers` block for this installation — source
  checkout or installed app — with a copy button. The four shared widgets sit
  below as real UI: a price table, a mail list, resource meters and a widget
  bundle summary. The whole page is served by the server itself — nothing is
  fetched from the network. Every section has an address (`#models`,
  `#terminal`, `#marketplace`, `#gateway`, `#settings`): a link opens that
  section directly, and the address bar follows the rail. An address for a
  section that is not available — the gateway before its widget is installed —
  falls back to Overview and is rewritten to match.
- **Model Farm** — top HuggingFace models per skill (Text Generation, Text to Image,
  Text to Speech, …) as columns, color-marked against this machine:
  green = runs now, yellow = runs if you free resources, red = doesn't fit.
  Wave 1 detects the machine (RAM, cores, GPU VRAM, Ollama) and keeps the
  catalog to GGUF repos — every install goes through Ollama, which cannot pull
  safetensors checkpoints (an older mixed-format cache is dropped automatically).
  Wave 2 marks models live as
  you filter; wave 3 (Submit) returns the ordered verdict and keeps only reds
  that have an offload path — click a model for hints like `--n-gpu-layers`.
  A **PC scorecard** header rates this machine 0–100, every model row carries a
  **grade badge** (A+…F, weakest-link weighted), and expanding a model shows a
  digits-only PC-vs-model comparison with signed headroom and the weak-link
  sentence.
  The catalog is cached in `~/.toolbox-mcp/llamafarm-cache.json` for 6 hours.
  Expanding a model shows an **Install in &lt;runtime&gt;** action: it targets the
  active runtime from **Local runtimes** — Ollama by default. When more than one
  runtime is found on this machine, the action grows a runtime dropdown, so the
  model goes into the runtime you mean without leaving the card; picking one
  there retargets every open card. Ollama serves
  any GGUF straight from the Hub, so that install is a single `ollama pull
  hf.co/owner/repo:Q4_K_M` — with a GPU split it writes a Modelfile instead.
  Ollama matches a quantization tag against the file names a repository
  actually publishes, so a tag it cannot use installs the repository default
  (`:latest`) and the panel names the reference that was installed.
  A runtime that takes files instead of pulls gets the GGUF downloaded into its
  own models folder, and one that serves a single model per process (llama.cpp,
  llamafile, vLLM) is started with it. A port that already serves the same
  model is reused; a port that serves another model is left alone and the exact
  command to start the runtime yourself is shown. vLLM's local GGUF path needs
  the `vllm-gguf-plugin` package and receives the Hub repository as its
  `--tokenizer`. If the runtime is missing, the action says so and prints the
  exact command to run.
  Successful installs show **Use in AstrLink** with a **Copy setup** button:
  OpenAI-compatible provider, the address of the runtime that received the
  model (Ollama: `http://127.0.0.1:11434/v1`), the installed model and
  `openai.chat`. Plain pulls use the full quantized `hf.co` reference;
  GPU-split installs use the created local model name. The install line keeps
  the service's explanation — including a quantization fallback note or the
  model folder a file-based runtime received — and appends the command to run
  next. Follow AstrLink's [provider connection guide](https://docs.astrsk.ai/en/How-to-connect-providers)
  for adding the service, or see the [AstrLink project](https://github.com/Calcium-Ion/AstrLink).
  Adjust the address if the server runs elsewhere. These are manual service settings,
  not an import file: no credentials are included and nothing is configured in
  AstrLink automatically. Failed installs offer no setup. The same success-only
  settings are returned in the `astrlink` field of `llamafarm_install`.
  A **Recently installed** strip above the list remembers successful installs
  (model, runtime by name, how long ago); clicking a chip searches that repo
  again. Installs started elsewhere — through an MCP tool while the panel is
  open — show their download progress in the panel and refresh the list and the
  strip when they finish. The progress row names the runtime, shows the current
  rate and the estimated time left, and **cancel** stops a GGUF download; a
  failed or cancelled install offers **Retry install**. An Ollama-owned pull
  has no abort hook, so its row says it cannot be cancelled here instead of
  offering a button that could only fail. Each expanded model also carries a free-form **Note**
  (why you kept it, which quant fits, observed speed), stored locally in
  settings and shared with the `llamafarm_note` / `llamafarm_notes` tools;
  an unsaved draft survives list refreshes until you save it. Size bounds and
  purpose chips narrow the catalog; **Reset filters** returns to the whole
  list in one click, and an empty result offers to search HuggingFace for the
  same words right where you are.
- **Local runtimes** — Ollama is not the only local runtime. This card scans
  the machine for **Ollama, LM Studio, llama.cpp, Jan, GPT4All, KoboldCpp,
  LocalAI, vLLM, llamafile and text-generation-webui**, and reports each one
  as installed, running or missing. A runtime is found three ways: a server
  answering on its well-known port, its command line on `PATH`, and the
  program in its install folder — a leftover data folder alone does not count,
  so an app you uninstalled is not reported as present. When two runtimes share
  a port, the one that names itself in its banner wins and the other says
  which runtime holds the port — the neighbour is not counted as installed
  just because the owner answers there. An install whose server is off is shown
  as **installed · server not running**, and the Ollama chip and the active
  runtime chip read the same scan, so they cannot contradict each other. Pick
  one with **use this** to make it the
  active runtime for grading; the choice is stored in
  `~/.toolbox-mcp/settings.json`, and each model card can still install into
  any runtime that was found. **Install / update Ollama** downloads the
  official installer and runs it silently (per user, no administrator rights)
  so you end up with a fresh version rather than a stale one. Runtimes with
  their own installer get a **get it** link instead.
- **Terminal** — a local PowerShell session streamed to the browser. It runs
  with your user rights; the panel never binds beyond 127.0.0.1. **Clear view**
  drops the on-page scrollback without touching the session or its history,
  and the scrollback is capped so a long-running shell cannot grow the page
  without bound.
- **Marketplace** — VS Code-style storefront for shared Toolbox modules.
  The listing populates live from the public
  [`registry.json`](https://github.com/acsdd/toolbox-widgets/blob/main/registry.json)
  (cached 5 min) and search filters as you type. Installing a widget module
  applies its default settings through the portable bundle validator;
  uninstalling keeps your settings. The registry carries data only — never
  executable code. Overview shows cards for installed widgets only.
  **Remote-server modules** (e.g. LiquidVision crypto derivatives, cve.now
  vulnerability feed) connect over streamable HTTP and their tools appear
  here namespaced (`cve_now_list_feed`, `liquidvision_get_funding_rates`).
  Endpoints must be public HTTPS — local network names are refused, and every
  DNS answer for the host must be a public address.
  Remote modules are opt-in and badged: their tool arguments leave this
  machine. Installed remotes reconnect automatically on startup.
- **Gateway** — read-only observability for the local AstrLink API gateway:
  provider and subscription health, routing strategy and identity enforcement,
  capture/privacy posture, the alerts that follow, and a filterable page of
  recent calls with token and latency totals. It runs the gateway's own observer
  CLI, so it never changes a setting and never reads a prompt or response body.
  The section appears once the `astrlink-gateway` module is installed from the
  Marketplace; if the gateway is stopped, not installed or unreachable, it says
  which instead of failing. For a local development build, the new module will
  not appear in the live Marketplace until `toolbox-widgets/registry.json` is
  published to that repository's default branch; rebuilding this server alone
  does not publish the registry.
- **Settings** — edit the preferences the panel stores in
  `~/.toolbox-mcp/settings.json`: the crypto watchlist, the disk the resource
  monitor reports on, whether the process list is shown, and the local runtime
  the Model Farm installs into. Nothing is
  uploaded. The terminal command history is kept in the browser's local
  storage, so it survives a page reload but never leaves the browser.

![Overview](docs/panel-overview.png)

![Model Farm](docs/panel-model-farm.png)

![Local runtimes](docs/panel-runtimes.png)

## Run

Requires Node.js 22+. The sibling `toolbox-widgets` repo must be checked out next to this one.

For the complete Windows setup—including Ollama, AstrLink and MCP client
configuration—see [Set up Toolbox MCP with AstrLink](docs/astrlink-setup.md).

Just want the app and not the server? The Model Farm installer needs no
Node.js and no administrator rights — see
[Install Model Farm on Windows](docs/install.md).

```bash
git clone https://github.com/acsdd/toolbox-widgets.git
git clone https://github.com/acsdd/toolbox-mcp.git
cd toolbox-widgets
npm ci
cd ../toolbox-mcp
npm ci
npm start          # MCP server on stdio + ops panel on 127.0.0.1:3851
```

Settings live in `~/.toolbox-mcp/settings.json` (override with `TOOLBOX_MCP_HOME`).
The file is owner-readable only (`0600`) and never leaves your machine. The Gmail
App Password is **not** in that file: it is kept in the operating system
credential store (Windows Credential Manager, macOS Keychain, Linux Secret
Service) and the settings file holds only a reference to it. A password left in
an older settings file is moved into the credential store and deleted from the
file on the next start. Nothing else you keep in that file is sent anywhere.

## Development

```bash
npm test           # build + node:test suite
npm run typecheck
```

Acceptance probes run against a packaged app (an install folder or unpacked
portable app) or a built checkout, each with a throwaway settings folder and
panel port:

```bash
npm run verify:install -- <dir>     # MCP handshake, tool surface, panel catalogue
npm run verify:secondary -- <dir>   # runtime detection, switching, removal guards
npm run verify:lmstudio -- <dir>    # real GGUF download into LM Studio, then cleanup
npm run verify:journey -- <dir>     # Ollama search, quants, install, progress, remove
```

Without an argument each probe uses the default install folder
(`%LOCALAPPDATA%\Programs\Model Farm`). Point them at the unpacked build when
you are testing the artifacts before they are installed.

The LM Studio probe downloads one ~55 MB model, refuses to run if that model is
already in the folder, and deletes only the files it created. The Ollama probe
does the same for `gradium/phonon-31m-en`, and fails before touching anything
if that repository is already installed.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the checkout, test and review
conventions.

## Security

- The server binds to `127.0.0.1` only — it is never reachable from the network.
- The ops panel answers only requests that come from this machine: a foreign
  `Host` header (DNS rebinding) or a foreign `Origin` (a web page driving the
  panel) is refused with `403`.
- The panel page loads nothing from the network and runs under a strict content
  security policy; request bodies are capped at 1 MB.
- The Gmail App Password lives in the operating system credential store — never in
  the repository, never in `settings.json`, which keeps only a reference to it. A
  password left in an older settings file is migrated into the credential store
  and removed from the file on the next start; if the store is unavailable, the
  server refuses to connect rather than fall back to plain text.
- Remote marketplace modules are opt-in and badged: their tool arguments leave
  this machine.
- Remote modules connect only over public HTTPS. The endpoint host is resolved
  and every answer must be a public address — loopback, private, link-local,
  CGNAT and reserved ranges, `localhost` and local network names are refused, so
  a registry entry cannot point the server at this machine or the local network.
  DNS can change between that check and the connection, so treat the guard as
  one layer, not as full protection against a hostile public endpoint.

Found a problem in that posture? Report it privately — see
[SECURITY.md](SECURITY.md). Please do not open a public issue for a
vulnerability.

## Release

This repo ships two things: the MCP server itself (used from a checkout) and
the **Model Farm app** — one Windows executable that bundles the ops panel and
the widget core. Every release carries two builds:

| Artifact | What it is |
| --- | --- |
| `dist/ModelFarm-Portable-<version>.exe` | No installer and no registry writes; its data lives in a `ModelFarm-data` folder next to the executable |
| `dist/ModelFarm-Setup-<version>.exe` | An assisted installer: no administrator rights, you pick the folder, and it can add a Desktop and a Start-menu shortcut |

Installing, updating, rolling back and uninstalling are described in
[docs/install.md](docs/install.md).

### Build the app

The build borrows the Electron toolchain and app icon from the sibling
`toolbox-desktop` checkout. Clone `toolbox-widgets`, `toolbox-desktop` and
`toolbox-mcp` into the same parent directory, then install dependencies in all
three repositories. From their common parent directory, run the following.
The widgets install is needed because the packaged app copies its runtime
dependencies from that checkout.

```bash
cd toolbox-widgets && npm ci
cd ../toolbox-desktop && npm ci
cd ../toolbox-mcp && npm ci
npm run portable      # → dist/ModelFarm-Portable-0.9.27.exe + dist/ModelFarm-Setup-0.9.27.exe
```

Smoke-test the packaged app before shipping it — point the script at the
packaged `app.asar`:

```bash
../toolbox-desktop/node_modules/.bin/electron scripts/smoke-portable.cjs \
  <unpacked-app>/resources/app.asar
```

The terminal evidence in `docs/panel-terminal.png` is regenerated the same
way — the script also measures the terminal geometry it claims to fix:

```bash
../toolbox-desktop/node_modules/.bin/electron scripts/capture-terminal.cjs \
  <unpacked-app>/resources/app.asar
```

### Publish order

The widget core is a `file:` dependency and the Marketplace registry lives in
the widget core repo, so **the widget core has to be published first**:

1. **`toolbox-widgets`** — push `main`. That publishes the new registry entry,
   so the module shows up in the live Marketplace, and it gives this repo's CI
   the widget core it builds against. Update the `toolbox-widgets` revision
   pinned in [`.github/workflows/ci.yml`](.github/workflows/ci.yml) to that
   commit, so CI tests the widget core the release will actually ship.
2. **`toolbox-mcp`** — bump `package.json`, the download links in this readme
   and `docs/index.html`, then push `main`, tag and release:

```bash
npm run portable
npm run release:notes -- --to HEAD --out release-notes.md
git tag v0.9.27
git push origin main --tags
gh release create v0.9.27 \
  dist/ModelFarm-Portable-0.9.27.exe dist/ModelFarm-Setup-0.9.27.exe dist/SHA256SUMS.txt \
  --title "Model Farm 0.9.27" --notes-file docs/release-notes-0.9.27.md
```

`npm run portable` writes `dist/SHA256SUMS.txt` itself, so the checksum file in
the release always matches the executables it was built with. The release notes
repeat the hashes, and the checksum file makes verification scriptable with
`sha256sum -c`.

The download links in this readme and in `docs/index.html` point at the current
version — update them to the new tag when you cut the next release.

No credential ever lands in this repository: the Gmail App Password is written to
the operating system credential store on your machine only, and
`~/.toolbox-mcp/settings.json` keeps just a reference to it. The release artifact
contains code, not your settings.

## License

MIT — see [LICENSE](LICENSE).
