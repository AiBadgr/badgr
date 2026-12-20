# Badgr Local

Public pages: `/local` (overview) and `/docs/local` (setup guide) in `frontend/app`. Keep them in step with this document.

Badgr Local (`packages/badgr-local`) is an optional program that runs on a customer's own computer. It is a local
control panel and a private OpenAI-compatible gateway in front of the Ollama install the customer already has. At start-up it checks for Ollama first (running, or installed and started) and uses it with the models already stored there; only when there is none does it use its built-in llama.cpp (`--runtime` forces one). It is
not a cloud product, a second execution engine, a billing system or an account database.

Run it with `npx badgr-local` from `packages/badgr-local` (or `npm start`). It prints the control panel address and the
local API address. The package has no runtime dependencies and needs Node 20.10 or newer.

## What it does

The dashboard has five pages: **Overview** (the landing page), **Models**, **Skills**, **Playground** and **Settings**. Everything is automatic by default: hardware detection, runtime install, model choice and download, and skill selection. The user can open Badgr and start chatting; the other pages exist for visibility and control. Overview makes connecting an app the main action; the Playground is the built-in test chat. Compute stays built but hidden behind its feature flag. The table below lists what each part shows. Content from the earlier Overview, Requests and Settings pages was moved, not removed: connect-an-app, request history and the performance cards sit under Settings (API and keys, Request history), and runtime, logging, remote access, cloud backup and GPU connect sit under Settings, Advanced settings.

| View | Shows | Source |
|---|---|---|
| Overview (landing page) | "Your local AI is ready" with a Local AI card: the running model, the API address Badgr Local is actually listening on (with Copy) and the skills state (Automatic, Off, or Off for this model). **Connect an app** and **Try Playground** are the two actions. Below it, **Connect an app** tiles for Open WebUI, OpenClaw and Your own app, with other OpenAI-compatible apps under **More apps**. A tile opens a short guide on the same page: the real API address, a key you create there (shown once, never again; the guide says so), the steps for that app, and a note that a container or another computer cannot use `127.0.0.1` and needs "Allow other computers" in Settings. The Open WebUI and OpenClaw guides say Badgr has not tested those apps with Badgr Local; Badgr does not install or start them. **Your own app** shows curl, Python and JavaScript examples with the real address and model. Before a model is running the page shows the runtime status and first-run setup instead. A footer shows RAM, GPU and that local cost is $0 | `GET /api/overview`, `GET /api/settings`, `GET /api/capabilities`, `POST /api/clients` |
| Machine and runtime detail (Settings and Models pages) | Device, OS, CPU, memory (total and available), GPU name, GPU memory total/used, GPU utilisation and temperature, Ollama health, installed and loaded models, model size and an estimated memory figure, start/stop/remove/test, the API endpoint with a copy button, the Badgr Local API keys and each key's request counts, backup inference status, and a Sign up link for becoming a compute provider | OS APIs, `nvidia-smi`, Ollama `/api/version` `/api/tags` `/api/ps` |
| Playground | Chat with an installed model on this computer (multi-turn). Answers are shown as Markdown. A **Connect an app** button opens the Overview connect guides. The page says its purpose: test your local model and skills before connecting an app. Each answer shows its latency, first-token time and tok/s; the skills that ran, the source chips and any unlisted links sit under **Details**. Earlier turns are sent newest first and sized to the loaded model's own context window: a quarter of the window (at least 3,072 tokens) is kept free for the answer and the skills, the rest is history at an estimated 3 characters a token, and an older message is shortened to half that budget before it is dropped. If the runtime does not report the window, the limit is 40 messages and 24,000 characters. There are no Search or Research boxes: with Automatic skill selection on, the model uses the skills you turned on when they help, and the composer says `Skills: Automatic` (or `Skills: Off`). Each answer shows `Ns latency \| Ns first token \| N tok/s` from that answer's own measurements (a figure that was not measured is left out; tok/s is output tokens over the whole answer time), and **Details** holds what ran (`Searched the web`, `Read 3 pages`) and the source chips. The footer shows Local, RAM used and total, the GPU name or N/A, and cost, which is `$0.00` because Chat never uses the paid backup. A note appears only when search needs attention (not working, or the free hosted runs are used up). It needs no account | `POST /api/playground`, the same managed flow as the gateway |
| Models | RAM, GPU and Storage tiles read from this computer; the current model with its quantisation, size, measured decode speed and runtime, and Stop; downloaded models with Start/Stop and Manage (test, remove); and models that fit this computer with Download. Browse models opens the variant lookup. First-run setup and download progress show here | Same sources as the Overview row, plus `GET /api/model-recommendations` |
| Settings (summary) | API status, the API address with Copy, API keys (Manage), the latest three requests with View history, runtime, hardware detection and model selection (both automatic), Skill permissions (Manage), Hosted fallback (the same switch as Hosted tools in Skills), and Paid cloud compute (always off until set up and approved in Cloud backup, shown only as a status when that feature is off) | `GET /api/overview`, `GET /api/requests`, `GET /api/settings` |
| Skills | A top-level page. "Automatic skill selection" switch; Built-in skills (web search, web page reader) each with a real status (Ready, Not working, Checking or Off) and an On/Off switch that asks for the skill's permissions first; Installed skills ("No additional skills installed." when none); Optional capabilities (Hosted tools, Community extensions on Linux). Advanced settings, closed by default, holds the SearXNG address, the sites the page reader may open, the hosted tools address and sign-in, and "Test your skills", which runs a task you type with the skills that are on and reports which skill ran. The test runs on this computer only and never uses the paid backup | Local files in `~/.badgr-local` |
| Local skills | Ten skills that work on this computer from the first launch (a new install has them on; an existing install keeps its own choices): **Ask your files** (`ask_files`) and **Search your notes** (`search_notes`) over one chosen folder; **Run code** (`run_code`, Python or JavaScript in an OS sandbox with no network and no view of your files); **List / Read / Write a file** (inside the folder only); **Read PDFs and scans** (`read_document`: `pdftotext`, and `pdftoppm` + `tesseract` for scans); **Calculator and units** (`calculator`); **Speech to text** (whisper.cpp) and **Text to speech** (Piper, espeak-ng or macOS `say`); **Understand images** (`describe_image`, only if the loaded model accepts images); **Query a database** (`query_database`, read-only SQLite, one SELECT); **Usage and cost monitor** (`usage_monitor`). The folder is Advanced settings, "Files folder" (default: `workspace` inside the Badgr Local folder). A path outside it, or through a link, is refused. Code is refused, never run unsandboxed, where the sandbox cannot be enforced (Linux with user namespaces only). Programs that must be installed separately (pdftotext, Tesseract, whisper.cpp and a model in `models/whisper`, an offline voice) show "Needs setup" with what to install; Badgr does not download them. |
| Badgr hosted tools | Web search and page reading served from a shared Badgr service (Jarvoss), used only as the last-resort backup when local search or page reading fails. It is on by default and needs no approval; the service address is built in and a different address can be set under Advanced. Switch it off under Optional capabilities on the Skills page (or `hosted.enabled: false`) and nothing is ever sent; an explicit off is remembered. When it is used, the search words or page address leave this computer. A guest (no account) gets 5 free hosted runs shared across both tools; the sixth asks you to sign in. "Sign in with Badgr" opens your browser for the standard sign-in (PKCE, one-time state) and returns to this computer, so no token is typed; pasting an access token stays available as an alternative. A hosted outage never affects local inference, and local skills are always preferred. A research task is limited to a few hosted calls (3 by default) | `GET /api/hosted`, `POST /api/hosted/refresh`, `POST /api/hosted/sign-in`, `GET /oauth/callback`, `PUT`/`DELETE /api/hosted/account-token`; `hosted.json` (mode 0600) in `~/.badgr-local` |
| Requests | Performance cards (hardware right now, speed by model), then time, client, model, status, latency, input/output tokens, time to first token and decode tokens per second (both measured at the gateway on streamed replies, otherwise shown as unavailable and never estimated), approximate overall tokens per second, error category, source, with filters by client (by key, so two keys with the same name stay separate), model and status | Gateway traffic only |
| Settings | Ollama endpoint, API base URL, Badgr Local API key create/revoke, request logging on/off and retention, remote access opt-in, backup inference (Badgr Cloud or your own provider), and, only on hardware that qualifies, connecting the GPU to Badgr | Local files in `~/.badgr-local` |

A value that cannot be read is shown as "Unavailable", never as zero. A machine with no NVIDIA GPU shows no GPU.

Memory "available" is what an app could use without swapping, not the operating system's "free" figure. On macOS that is free, inactive, speculative and purgeable pages from `vm_stat` (the plain "free" number is close to zero on a healthy Mac because macOS keeps unused memory as cache); on Linux it is `MemAvailable`. If it cannot be read, the plain free figure is shown.

### Performance

The Requests page (Workloads, Requests) opens with two Performance cards, built from what Badgr Local already measures. Nothing is estimated: a reading that is not available shows as "Unavailable".

| Reading | Source | Shown when |
|---|---|---|
| Decode tokens per second, time to first token | Measured at the gateway | Streamed replies only |
| Total latency | Measured at the gateway | Every finished request |
| GPU use, VRAM, temperature, board power | `nvidia-smi` (`utilization.gpu`, `memory.used`, `temperature.gpu`, `power.draw`, `power.limit`) | NVIDIA GPUs that report them. macOS does not report GPU use, temperature or power, and the card says so |
| Memory in use | Total minus available memory (see below) | Always, when the operating system reports it |
| Quantisation, memory estimate | Ollama `/api/tags` for the installed model | Installed models |
| Context length | Ollama `/api/ps` `context_length` | A loaded model, on Ollama versions that report it |
| Load time | Ollama's `load_duration` from the load Badgr Local started (the Start button) | Until the model is unloaded or Badgr Local restarts |

"Speed by model" shows medians over your own finished requests that the local model answered. Backup (cloud) answers and failures are left out, so cloud speed never passes for local speed. Time to first token and decode speed come only from streamed requests, so a model that was only called without streaming shows them as Unavailable. Prefill (prompt processing) speed, tokens per watt and electricity cost are not shown: Ollama's OpenAI-compatible route does not report prefill time, and power is a live reading, not a per-request one.

### Connecting an application

The Overview shows the API endpoint (with a Copy button) and a connect guide per app, and Settings, API and keys keeps the full key list and how many Badgr Local API keys exist. Keys are created and revoked in Settings, shown once, and stored only as a hash. Applications such as OpenClaw or Open WebUI are launched on their own and connected by giving them the endpoint as their base URL and a Badgr Local API key as their API key. Badgr Local does not install or launch them for you. Requests are counted per key, not per name, so two keys called the same thing keep separate counts. The endpoint shown is the port Badgr Local is actually listening on (`--port`).

The endpoint is `http://127.0.0.1:11435/v1` by default (the port Badgr Local is listening on, set with `--port`). Send the key as `Authorization: Bearer bl_...`. Requests are answered by the local model and are free; the model name is one that Ollama has installed on this computer.

The three examples below (curl, the OpenAI Python SDK and Node `fetch`) were each run against a live Badgr Local gateway with the recommended model, Qwen2.5 7B Q4_K_M, and each returned a reply. Use a model name from your own installed models:

```bash
curl http://127.0.0.1:11435/v1/chat/completions \
  -H "Authorization: Bearer $BADGR_LOCAL_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"hf.co/bartowski/Qwen2.5-7B-Instruct-GGUF:Q4_K_M","messages":[{"role":"user","content":"Hello"}]}'
```

```python
import os
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:11435/v1", api_key=os.environ["BADGR_LOCAL_KEY"])
reply = client.chat.completions.create(
    model="hf.co/bartowski/Qwen2.5-7B-Instruct-GGUF:Q4_K_M",
    messages=[{"role": "user", "content": "Hello"}],
)
print(reply.choices[0].message.content)
```

```javascript
const res = await fetch("http://127.0.0.1:11435/v1/chat/completions", {
  method: "POST",
  headers: { "Authorization": `Bearer ${process.env.BADGR_LOCAL_KEY}`, "Content-Type": "application/json" },
  body: JSON.stringify({ model: "hf.co/bartowski/Qwen2.5-7B-Instruct-GGUF:Q4_K_M", messages: [{ role: "user", content: "Hello" }] }),
});
const data = await res.json();
console.log(data.choices[0].message.content);
```

Web search and page reading are automatic: an ordinary chat request needs no extra header. Set `x-badgr-capabilities: off` to get plain inference, or send your own `tools` to run your own tool calls (Badgr Local then runs none of its skills).

## Privacy and security model

- The control panel and its API answer only to loopback connections with a loopback `Host` header, and every change
  needs an `X-Badgr-Local` header and a same-origin `Origin`. A web page cannot drive it (CSRF, DNS rebinding).
- The gateway (`/v1/chat/completions`, `/v1/completions`, `/v1/embeddings`, `GET /v1/models`) always needs a Badgr
  Local client key. Keys are `bl_...`, shown once, stored only as a SHA-256 hash in a `0600` file.
- It listens on `127.0.0.1` only. Remote access is an explicit setting, applies after a restart, and keys are still
  required. A non-loopback caller is refused while the setting is off.
- Request records are built from an allow-list: timestamp, client name, model, status, HTTP status, latency, token
  counts, speed, error category, source. Prompts, replies and keys are never stored. History is bounded (10 to 10000).
- Only requests that pass through the gateway are recorded. A request sent directly to Ollama is not visible and is
  not claimed.
- It never installs or reconfigures Ollama and never deletes anything except a model the user chose to remove.

## Connection to the Badgr dashboard

The dashboard's Compute, Local tab (and the local halves of Models and Requests) read `GET http://127.0.0.1:11435/api/summary`
from the user's own browser. It is the only cross-origin endpoint: it answers only an allow-listed dashboard origin
(`https://aibadgr.com`, `https://www.aibadgr.com`, `http://localhost:3000`, or `BADGR_LOCAL_DASHBOARD_ORIGINS`), still requires a
loopback connection and Host, and returns machine, Ollama and request metadata only (no keys, prompts or replies). Any other
origin gets 403. If Badgr Local is not running, the dashboard says "not connected" and shows nothing.

## Install, serve, connect

```bash
badgr launch qwen3:8b
```

One command (from the Badgr CLI, with Badgr Local alongside it) that:

1. Finds Ollama and reuses it. If Ollama is installed but not running, it starts it (the Ollama app on a Mac, otherwise
   `ollama serve`) and waits up to 40 seconds. If Ollama is not installed it says how to install it for the computer it is
   on (ollama.com/download, with `brew install ollama` on a Mac or the install script on Linux), or to run
   `badgr launch ollama` in Docker. It never starts a second Ollama and never starts one for a remote `OLLAMA_HOST`.
2. Uses the model if installed. Otherwise it shows the download size and asks first (`--yes` to approve in advance). A model
   known not to fit this computer is refused unless you add `--force`. Downloads use Ollama's own pull.
3. Loads the model and checks Ollama reports it loaded.
4. Starts the Badgr Local gateway, or reuses one already running on the port, then checks the gateway can reach Ollama.
5. Prints the control panel address and the API address, creates the first client key if there is none (shown once), and
   opens the control panel in your browser. With no desktop (SSH, CI) it only prints the address.

Open WebUI, OpenClaw and coding agents are never started by this. Connect them to the printed API address and key: any
OpenAI-compatible app takes a base URL and key, and keeps its own tools and skills. For Open WebUI,
`OPENAI_API_KEY=<key> badgr launch open-webui --model-endpoint http://localhost:11435/v1` runs it in Docker, which reaches
Badgr Local from outside loopback, so turn on "Allow other computers" in Settings and restart (keys are still required).

Without the CLI: `npm start -- serve qwen3:8b` in `packages/badgr-local` does steps 1 to 4 and prints the addresses
(it does not open a browser). `badgr-local` is not published to npm on its own: it stays a separate internal package in this repository
(`private`), and `npm pack`/`npm publish` of `badgr-cli` bundles it (see `scripts/bundle-shared.mjs`), so `npm install -g badgr-cli`
is the only install and the CLI and Badgr Local always share one version.

The control panel shows the machine and hardware, loaded models with fit, requests with the route (this computer or backup
model) and backup cost, and the backup state and spend against your limit. Cloud workloads, deployments and billing stay in
the Badgr dashboard, which the panel links to.

## Local inference versus cloud

Local inference runs on the customer's hardware through Ollama. It does not create a Badgr Job, a deployment, a
receipt or a charge, and it needs no Badgr account. Cloud execution (`/v1/jobs`) and the cloud AI API are unchanged.

## BYO GPU and becoming a compute provider

Compute shows no GPU registration checks on This computer. Your GPU has a short "Become a compute provider" card with a Sign up link to the existing Badgr provider application page (`https://aibadgr.com/supply`). The connect controls live in Settings and appear only on a machine that already meets the hardware requirements below, so a Mac never sees a registration warning.

Local inference is not a BYO node. A machine is offered the existing worker only if all of these hold, checked on the
machine: Linux, an NVIDIA GPU (`nvidia-smi`), a running Docker daemon, an NVIDIA runtime in Docker, and the `badgr`
CLI (found by running `badgr --help`; the CLI has no `--version` flag). "Connect" runs the existing `badgr node connect --name <host>`; "Disconnect" runs `badgr node disconnect
<node_id>` (the id is validated). Registration status and heartbeats live in the cloud account and are shown in
My GPUs, so Badgr Local reports them as unavailable instead of guessing. A Mac or any machine without an NVIDIA GPU
can run local CPU or Apple-silicon inference but is never offered BYO registration.

## Capabilities, web search and backup model

Badgr Local stays local-first and is a model provider, not an agent. `/v1/chat/completions` is the plain pass-through to
Ollama described above, including streaming, `tools`, `tool_choice` and tool-call replies. The calling application owns
its tools: Badgr Local never runs a tool call that an application's model makes.

With Automatic skill selection on (the default, see below) an ordinary request is Badgr-managed with no header. With it off, a request becomes Badgr-managed only if the caller sends the header `x-badgr-capabilities: on` (and has turned a
capability on in the Skills page) or names the model `badgr-backup`. A managed request answers in one piece (a streaming
client receives a single chunk and `[DONE]`). Sending your own `tools` together with the header is refused with
`capabilities_conflict`, and the header with nothing turned on returns `409`.

### Automatic mode

The Skills page has an **Automatic skill selection** switch (setting `automaticCapabilities`). A brand-new install has it on, with the
built-in Web search and Web page reader on, and the hosted web search and page reader on as the backup; switch any off at any time (a switch you turn off is not turned back on). An existing install keeps the capabilities it already enabled, and gets the page reader and hosted backup on by itself unless you switched them off. With it on, an ordinary `/v1/chat/completions` request needs no header: the model is offered the capabilities
you already enabled (each with its granted permissions) and decides whether to use one, within the same bounded tool loop. Chat follows the same policy.

- The model gets a short instruction to answer ordinary questions directly, use a tool only for current or external information, name
  only the sources the tools returned, and say so when a tool fails. Your own messages are not changed.
- A request that sends its own `tools` is passed through untouched (no error, nothing run by Badgr). `x-badgr-capabilities: off`
  opts one request out. With nothing enabled the request stays the plain pass-through, streaming included.
- A hosted tool is left out when its free local equivalent is on (`hosted_web_search` yields to `web_search`). Hosted tools
  discovered through the registry, and newly registered capabilities, are offered automatically once you turn them on.
- Badgr does not read the request to decide whether it needs a tool: the model is offered the tools and chooses. A streaming request keeps streaming: words are forwarded as generated in every round, and only a tool call's arguments are held. Identical repeated tool calls inside one request run once. A failed search on your own SearXNG is retried once on approved hosted search. A web address you type may be read by the page reader.
- **Model compatibility.** Choosing tools well is the model's job, so each model is classified from a real measurement (`src/modelSupport.js`, `scripts/tool-selection-matrix.mjs`): *verified* for the exact repository and quantisation that was tested (automatic tools on), *unverified* (on, labelled unverified) or *not recommended* (measured as searching for ordinary requests or ignoring live ones: ordinary inference is unchanged and no tools are offered, unless the request sends `x-badgr-capabilities: on`). The label shows in the installed-model and variant tables, the launch output, and `badgr.capabilities.modelSupport`. The recommended model for automatic tools is `hf.co/bartowski/Qwen2.5-7B-Instruct-GGUF:Q4_K_M` (about 4.7 GB; roughly 4 tokens per second on 4 CPU cores, so replies take 20 to 40 seconds there). Smaller models stay available for ordinary chat.
- A model that cannot use tools is answered without them, and the `badgr.capabilities.unavailable` field says why. If an
  explicit lookup request arrives while no web capability is on, the model is told retrieval is unavailable.
- The response carries `badgr.capabilities` (`mode`, `offered`, `unavailable`, `modelSupport`), `badgr.tools` and `badgr.sources`. A managed
  response answers in one piece, as above. Hosted allowances, the backup's approval and spending limits apply exactly as before.

### Capabilities (open contract)

A capability is `{ id, description, inputSchema, permissions, execute(args, ctx) }`, where `execute` returns
`{ ok: true, result }` or `{ ok: false, error: { code, message } }` (`src/capabilities.js`, sample in
`examples/word-count.mjs`). `GET /v1/capabilities` lists them; `POST /v1/capabilities/{id}/invoke` with
`{ "arguments": {...} }` runs one; for a managed request, enabled capabilities are offered to the model as tools.

What the runtime enforces, whatever a capability claims:

- Off until you turn it on in the Skills page. Turning it on records the permissions you saw. A capability that declares
  a permission outside `KNOWN_PERMISSIONS` (today only `network:http`) cannot be registered.
- Arguments are checked against the schema first; unknown fields are rejected.
- The handler receives only the services its granted permissions name. `network:http` gives `ctx.http.get`, which
  allows only hosts you listed for that capability, refuses private addresses (checked on the connected address, so DNS
  rebinding fails), follows at most 3 redirects (each re-checked), caps size and time, and returns text only.
- Time (15 s) and result size (32 KB) are bounded. Failures come back as structured errors that do not expose paths.
- A model gets 4 tool steps per request. Two rounds in a row of calls that cannot run (unknown, turned off, bad
  arguments) count as a failure.

Community extensions are off by default. To use one, copy its `.mjs` file (one self-contained file) into
`~/.badgr-local/extensions/`, turn on "Allow installed extensions" in the Skills page and restart, then turn the capability on.
An extension is never imported into the Badgr Local process. Each call runs in a separate child process under Node's
permission model: it can read only its own file, cannot write files, start programs, create workers or load addons, starts
with an empty environment and a 64 MB memory limit, cannot see Badgr Local's keys or memory, and is killed when it takes
too long. Its web access goes through Badgr Local's guarded client, so the host list and private-address rules apply.

Network isolation is enforced by the operating system, because Node 22 cannot deny a process network access. On Linux
each extension call runs in its own user, mount and network namespace (`unshare`, `src/extensionSandbox.sh`): the child
has no network interface (no internet, no localhost, no private network) and sees only read-only system libraries and its
own file, so no local socket (an agent, a container runtime) exists for it to connect to. Its only way out is the parent's
guarded client (the host list and private-address rules). Before extensions can be turned on, Badgr Local runs a probe
extension through this same sandbox and requires its TCP and unix-socket connections to fail. Where that cannot be
enforced (macOS, Windows, or Linux without unprivileged user namespaces or `unshare`) extensions are refused: the
Settings switch cannot be turned on, an extension setting left on is ignored and the reason is shown, and the built-in
capabilities keep working. Install only extensions you trust.

### Web search and page reader (built in)

Search order: SearXNG on this computer, then built-in search, then Jarvoss hosted search as the backup. No approval is needed for any of them.

**SearXNG is installed for you.** On first launch Badgr Local installs a private SearXNG under `<config>/searxng` (a pinned upstream commit
fetched with `git` and checked against its commit hash, its Python dependencies from that commit's pinned requirements, in a private
virtual environment) and starts it on a free loopback port with JSON output on. This takes a few minutes once; search uses built-in
search (then Jarvoss) until it is ready, and the status line says it is still setting up. On every later launch Badgr Local checks
that it is installed and answering, and installs or starts it again if not. It needs `git` and Python 3.10 or newer; without them the
status says what is missing, search keeps working through the next options, and the next launch tries again. Set `BADGR_LOCAL_SEARXNG=off`
to skip it. Setting your own address in the Skills page (Advanced settings; its `settings.yml` must list `json` under `search.formats`)
uses your server instead.

`web_read_page` is on by default and reads one page as text. It may open only sites you list for it plus URLs returned by
a search in the same request, and never a private address. If SearXNG is down, refuses JSON or returns something else,
the model and the caller get `searxng_unavailable`, `searxng_json_disabled` or `searxng_invalid_response`, and the search falls to the next option.

### Backup inference

Backup inference is off by default and is never turned on for you. Settings offers two ways to set it up:

- **Badgr Cloud (preferred).** "Use Badgr Cloud" fills in `https://aibadgr.com/v1`, the `premium` model, Badgr's list prices and a $1 monthly limit. It sends nothing and turns nothing on. You still paste your Badgr API key (from your Badgr account, not a Badgr Local key), approve sending requests to `aibadgr.com`, and switch it on. It uses the existing Badgr AI API, so authentication, routing, billing and receipts are the existing ones, and the call is charged to your Badgr account. Badgr Local's own spend count uses the list prices as a ceiling, so it stops at your limit; your Badgr dashboard shows the exact charge.
- **Your own provider (advanced).** Any OpenAI-compatible provider, set up by hand as below.

Settings holds one OpenAI-compatible provider (address, model, prices per million tokens, monthly limit, most tokens
per reply) and its API key in `~/.badgr-local/backup-key.json` (`0600`, never returned by any API). It is active only
when all of those are set, you turned it on, and you pressed "Approve sending requests here" for that provider's
address (changing the address withdraws the approval). The cloud account's BYO key for Agent Jobs is not reused: it needs
a Badgr account, and local inference must not. Then:

| Situation | Result |
|---|---|
| Local model answers | Local route, no backup call, no cost |
| Ollama unreachable (one retry), 5xx, no answer in time, model not found, and in a managed request an invalid reply or a tool loop that cannot finish | Backup model, once |
| Other client errors (for example a malformed request) | Returned as is, no backup |
| Fallback off, not fully set up, or the request sends `x-badgr-fallback: off` | Structured error with the reason, nothing leaves this computer |
| This call could push the month over your limit | `402 backup_cost_limit`, no provider call |
| Backup fails | `502 backup_failed`, never retried |
| Request uses model `badgr-backup` | Straight to the backup under the same checks |

A plain streaming request keeps real streaming. If Ollama fails before it sends anything, the same request may go to
the backup, and that answer arrives as one chunk. A failure after streaming has started is passed on, never re-sent.

The limit is enforced by holding the worst-case cost (one token per input character plus the reply cap, at the prices
you entered) before each call and recording the provider's reported usage after it. Holds and spend are kept in
`~/.badgr-local/spend-YYYY-MM.jsonl`, an append-only log with no lock file. Every reservation and settlement is one
atomic append and every process replays the log the same way, so separate Badgr Local processes cannot both pass the
limit and no update is lost. A request is recorded as sent immediately before the provider call, and the call is not made
unless that record was written. A reservation that was never sent frees itself after two minutes. A request that was sent
but whose result was never recorded (a crash, or a settlement lost in a restart) is never freed by time: its reserved
worst case keeps counting, and the panel lists it so you can enter what your provider actually charged
(`POST /api/backup/reconcile`). Settlement is idempotent per request (the first one wins) and is counted in the month the
request was reserved in, even when it lands after midnight. Reconciling is refused while the request could still be running: not by the process that is still waiting on it, and not
until the provider call's timeout plus five minutes after it was sent (the panel button stays off until then). If a
reservation or the sent record cannot be written, or the spending file cannot be read or contains any line that is not a
valid entry (a torn line, text, an unknown entry, a settlement or sent record with no reservation, a repeated
reservation), the backup is not used and the panel shows the total as unknown. Nothing is skipped or guessed as zero;
the damaged `spend-YYYY-MM.jsonl` has to be repaired or moved aside by the user, and a new month starts clean. A settlement that cannot be
written is retried before the next reservation. Use a local disk (appends are not atomic on network file systems). An
ambiguous outcome (timeout) is counted at the worst case. The limit is measured with your prices and the provider's
reported token counts, not your provider's invoice, so keep your provider-side limit as well. Spend is per calendar month.
Backup calls are billed by the provider you chose. With Badgr Cloud that provider is Badgr and the charge appears in your Badgr account; with your own provider it is billed by them. Either way a backup call creates no Badgr Job.

### Evidence and modalities

A managed response carries a `badgr` object (and an `x-badgr-route` header): route, model, fallback reason, attempts with
timings, tool names with outcome and timing, source URLs, and for the backup the cost, limit and month-to-date spend.
Prompts, queries and replies are never stored; the Requests log gains only route, tool count and cost.
`GET /v1/models` adds per-model `modalities.imageInput` (from Ollama's `vision` capability) and the enabled
capabilities. Image generation and video are not offered: `/v1/images/*` and `/v1/videos/*` return
`501 capability_unsupported` (so do `/v1/audio/*`).

### Choosing a model for this computer

Workloads, Models shows each installed model's quantisation and whether its estimated memory fits this computer (GPU memory, shared
memory on Apple silicon, or system memory; "Unknown" when it cannot be read). "Choose a model variant" looks up a model
family in Ollama's public library, lists its variants with real download sizes and fit, and downloads through Ollama's own
pull (`POST /api/models/pull`). A download that is known not to fit is refused unless you confirm. Badgr Local never
quantises or converts a model.

**Hugging Face models.** Enter `hf.co/<owner>/<repo>` (or paste the huggingface.co link) in "Choose a model variant" to list a
repository's GGUF quantisations with real download sizes, estimated memory and fit for this computer, from the public
Hugging Face API (no account). The recommended quantisation (Q4_K_M when present) is marked, and if it does not fit, the
largest one that does is named. Download runs Ollama's own pull of `hf.co/<owner>/<repo>:<quant>`, so the model then
appears in Models and works with start, stop, remove, Chat, external apps, skills and performance like any other.
Rules:

- GGUF only. A repository with only safetensors or other formats, split (`-00001-of-0000N`) files, unlabelled
  quantisations, vision add-on (`mmproj`) files, or a private or licence-gated repository is rejected with the reason.
- A Hugging Face download of 2 GB or more, or of unknown size, needs your approval (`approved: true` on the pull request;
  the page asks first). Declining sends nothing. Ollama library downloads are unchanged.
- An interrupted download can be started again: Ollama keeps what it has and continues.
- Local inference only. Nothing is billed and no Badgr account is needed. The GGUF picking rules live once in
  `packages/badgr-local/src/hfModels.js`; `badgr serve org/repo-GGUF` uses the same code.

## Zero-configuration first launch (llama.cpp)

`badgr-local` (no arguments) sets itself up. A person installs it, opens it and waits; they never choose a runtime, model,
quantisation or context size, and need no Ollama, Docker, account or terminal command.

**Old flow:** the dashboard opened with nothing running. The user read a recommendation table, clicked "Download and start" and
approved the download. A model that did not fit, or a cached model that was too big for the memory free at that moment, could still
be started. A failed start left the user to choose a smaller model.

**New flow** (one background job, `createSetup().auto()` in `src/setup.js`, started by `badgr-local` and by "Try again"):

1. **Detect:** operating system, CPU, GPU, installed and *available* RAM, free VRAM and free disk space (`src/machine.js`).
2. **Restore:** a model already on disk that fits what is free right now, the last working one first. This needs no internet.
   Every later launch only restores; it never downloads on its own once a model has worked.
3. **Otherwise choose:** `recommendModels` ranks candidates for the computer (4 GB: 0.5 to 1B, 8 GB: 1 to 3B, 16 GB: 3 to 7B,
   32 GB: 7 to 14B, 64 GB: 14 to 32B, 128 GB and up: 32 to 70B). The table is a preference, never a promise: only models that
   fit the memory free now are offered, with the quantisation (Q4_K_M, or a slightly smaller one if that is what makes it fit)
   and context size chosen per computer.
4. **Install the runtime** if needed (the pinned, checksummed llama.cpp build), **download** the model within the download
   allowance (default 10 GB, setting `autoDownloadLimitGb`; shown on screen) after checking free disk space, **start** it and
   **verify** it by answering a real request. The API reports ready, and the setup screen goes away, only after that succeeds. The download allowance is one total for the whole run, fallback downloads included.
5. **Recover:** an interrupted download resumes (two further tries, then it stops and keeps the partial file). A model that will
   not start is removed if this run downloaded it, and the next smaller one is tried. At most three models are tried in a run.
   A dropped connection, a full disk or a runtime that cannot be installed stops the run with a plain message instead, because a
   smaller model cannot fix them. "Try again" starts the job again.

**Memory model** (`memoryBudget`, `planModel`): the budget is the memory *available* now (free plus reclaimable pages on macOS
and Linux), minus a reserve for the operating system and other apps (1.5 GB, or 10% of the machine up to 6 GB). On Apple silicon it is
also capped at 75% of the machine. On an NVIDIA computer the card counts only if the installed `llama-server` can use it (it is asked: `--list-devices`); then the budget is the larger of free VRAM (less 0.5 GB) and available RAM, otherwise RAM alone, because a CPU build runs in RAM. A model needs its weights, the context cache and runtime overhead to fit. The check runs before
every load, a model downloaded earlier included (`LlamaCppRuntime.load`, `badgr launch`). It is refused with a plain message unless
an advanced user forces it (`{"force": true}` on `POST /api/models/<name>/load`, `--force` on `badgr launch`).

**Never silent:** setup does not turn on the paid backup or any other spending. (The free hosted search and page-reading backup is on by default and used only when local search fails; see Web search and page reader.) Those settings and their limits are
untouched.

**Interfaces:** `POST /api/setup/auto` (starts or joins the job; progress is in `GET /api/overview` under `runtime.setup`:
`phase`, `step`, `model`, `hardware`, `sizeBytes`, `allowanceBytes`, `switchedToSmaller`, `error`), settings `lastWorkingModel`
and `autoDownloadLimitGb`. Manual setup (`POST /api/setup`, Models, `badgr launch <model>`) works as before. Starting `badgr-local`
a second time finds the running one and exits instead of starting another gateway or model process.

**Files:** `src/setup.js` (the job), `src/recommend.js`, `src/modelVariants.js` (budget and plan), `src/machine.js` (free disk),
`src/llamacpp.js` (fit check, context, readiness), `src/launch.js` (cached-model check), `src/server.js` (wiring, `autoStart`),
`src/config.js` (two settings), `bin/badgr-local.js`, `src/ui.html` (first-launch card). Tests: `tests/zero-config-onboarding.test.js`.

## Tests

`npm test` in `packages/badgr-local` runs unit and HTTP integration tests against a fake Ollama server, a fake SearXNG and a fake backup provider. A real Ollama
run and a real NVIDIA BYO registration are separate manual checks (see the PR notes).

## llama.cpp runtime (default for Hugging Face models)

`badgr launch hf.co/owner/repo-GGUF[:QUANT]` (also `owner/repo-GGUF`) runs the model on llama.cpp with no Ollama, Python or Docker.
Plain Ollama names such as `qwen3:8b` keep using Ollama exactly as before; `--runtime ollama|llamacpp` overrides the choice.

- **Runtime:** Badgr Local reuses an installed `llama-server` (`BADGR_LLAMA_SERVER`, a copy it installed earlier, then PATH and
  Homebrew). It downloads one only from a build pinned with its SHA-256 (`src/llamaBinary.js`, llama.cpp b13000: macOS arm64 and x64, Linux x64 and
  arm64, Windows x64 CPU); a mismatch is discarded. NVIDIA CUDA builds are not pinned.
- **Context size:** chosen per computer by `planModel` (`src/modelVariants.js`): the largest of 16384, 8192, 4096 or 2048 tokens whose estimated memory fits comfortably, passed as `-c` with `-np 1` (one request at a time, so no memory goes to idle slots). Without `-c` the model's whole training window is reserved (262144 tokens for Qwen3-2507), which needs tens of GB and gets the process killed. The estimate covers the weights, the context cache and llama.cpp's own buffers.
- **Private server:** llama-server listens on 127.0.0.1 on a random port and needs a random key only Badgr Local knows. llama.cpp's own
  agent tools are never enabled; Badgr's capability engine is the only tool runner.
- **Models:** GGUF files come straight from Hugging Face into `<config>/models`, using the existing variant list, size and memory-fit
  checks, and the existing download approval (`--yes` or a prompt). A partial download resumes, the size (and the published SHA-256 when
  there is one) is checked before the file becomes usable, and a finished model is never downloaded twice. One model runs at a time;
  a request for another downloaded model switches to it. Ollama models are never touched.
- **Search at setup:** nothing is asked. Launch reports which search is active (the private SearXNG, built-in search, or the Jarvoss
  backup) and, while the private engine is still installing, says so. Jarvoss is used only when local search fails; the hosted trial and
  spending limits apply to it.
- **Dashboard:** the overview reports the active runtime (`ollama.runtime`).

### First run and search failures

First-run setup asks no questions. It shows a short progress list (computer checked, local model started, search and skills ready only after they were checked) and an Open Chat button, with the line: Your AI runs locally. Web searches use an internet service. You can change this in Settings. If every search service fails, the answer shows "I couldn't search the web right now." with Try again and Details; Details stay hidden until clicked.
