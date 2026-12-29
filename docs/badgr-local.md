# Badgr Local

Public pages: `/local` (overview) and `/docs/local` (setup guide) in `frontend/app`. Keep them in step with this document.

Badgr Local (`packages/badgr-local`) is an optional program that runs on a customer's own computer. It is a local
control panel and a private OpenAI-compatible gateway in front of the Ollama install the customer already has. At start-up it checks for Ollama first (running, or installed and started) and uses it with the models already stored there; only when there is none does it use its built-in llama.cpp (`--runtime` forces one). It is
not a cloud product, a second execution engine, a billing system or an account database.

Run it with `npx badgr-local` from `packages/badgr-local` (or `npm start`). It prints the control panel address and the
local API address. The package has no runtime dependencies and needs Node 20.10 or newer.

## What it does

Everything is automatic by default: hardware detection, runtime install, model choice and download, and tool selection. The pages exist for visibility and control.

### Screens

Three screens, one for each thing a person wants to do. This structure is fixed: a new function goes into a section of one of these, never onto a new page or a second navigation bar.

| Screen | Main action | Sections, opened in place |
|---|---|---|
| **AI API** (opens first) | Chat with the model; connect an application | Models, Tools, API keys and usage |
| **Benchmark** | Run benchmark, then use the recommended model | Advanced options (more models, choosing by hand), all measured settings, previous results, Share. Finished results replace the set-up form |
| **Compute** | See this computer: GPU, memory and processor in use | Connected devices, Use your compute, Live model performance, Hardware compatibility; Cloud backup and Your GPU only when their features are on; Earn from spare compute |

**Settings** is the gear button, a dialog over the current screen.

Old addresses keep working and open the matching screen and section: `#overview` and `#ai-api/...` (AI API), `#workloads/models`, `#workloads/requests`, `#benchmark`, `#compute/...`, `#settings`. `badgr local` opens `#ai-api/playground` and `badgr benchmark` opens `#benchmark`.

### Screen conventions

- **Main action first.** Everything supporting it is closed until asked for. Technical settings (quantisation, KV cache, GPU layers) appear only inside a closed section.
- **One home for each thing.** Apps, keys, models, tools and usage: AI API. Testing: Benchmark. Hardware and earning: Compute. Preferences: Settings.
- **Only what works.** A feature that is off is left out; opened by an old address, it says it is turned off. No control that does nothing.
- **Words.** The built-in conversation is **Chat**; what it can use are **Tools**.
- **Buttons.** Solid blue for the main action, outlined (`act quiet`) for the rest, red outline for removal.
- **Connected devices.** Listed from your Badgr account through `badgr node list --json`, only when you press the button; Badgr Local makes no account request on its own. Connecting, running and serving are shown as CLI commands; `--target` carries the node ID, never the display name. Private use (`badgr connect private`) and earning (`badgr connect supply`) are separate.
- **One refresh at a time.** A section finishes loading before its next timed refresh, so a slow reply is still shown.
- **States.** Loading shows "Loading…"; a section that cannot load shows the reason and **Try again**; an unreadable value says "Unavailable".
- **Widths.** No screen scrolls sideways from 360 px up. `node tests/ui-layout.mjs` checks this and the three-screen structure.

### What each part shows

| View | Shows | Source |
|---|---|---|
| AI API | Whether it is running locally (no API usage charges), the active model with **Change**, and Chat. Before a model is running, first-run setup shows here instead | `GET /api/overview`, `GET /api/settings`, `GET /api/capabilities` |
| Connect your applications | Buttons for OpenCode, Cline, OpenClaw, Open WebUI, Your own app and Other apps (the OpenCode and Cline guides show the `badgr local connect` command). A button opens a short guide on the same page: the real API address, a key you create there (shown once, never again; the guide says so), the steps for that app, and a note that a container or another computer cannot use `127.0.0.1` and needs "Allow other computers" in Settings. The Open WebUI and OpenClaw guides say Badgr has not tested those apps with Badgr Local; Badgr does not install or start them. **Your own app** shows curl, Python and JavaScript examples. **API address and keys** holds the address and copy-ready settings, request counts per key, and creating and revoking keys | `GET /api/overview`, `GET /api/clients`, `POST /api/clients` |
| Compute | GPU, memory and processor use. **Hardware and compatibility** adds the monitor, which models fit, device, OS, CPU, memory, GPU details and runtime health. **Earn with your GPU** links to the provider page | OS APIs, `nvidia-smi`, Ollama `/api/version` `/api/tags` `/api/ps` |
| Chat | Chat with an installed model on this computer (multi-turn). Answers are shown as Markdown. The page says its purpose: test your local model and tools before connecting an app. Each answer shows its latency, first-token time and tok/s; the tools that ran, the source chips and any unlisted links sit under **Details**. Earlier turns are sent newest first and sized to the loaded model's own context window: a quarter of the window (at least 3,072 tokens) is kept free for the answer and the tools, the rest is history at an estimated 3 characters a token, and an older message is shortened to half that budget before it is dropped. If the runtime does not report the window, the limit is 40 messages and 24,000 characters. There are no Search or Research boxes: with Automatic tool selection on, the model uses the tools you turned on when they help, and the composer says `Skills: Automatic` (or `Skills: Off`). Each answer shows `Ns latency \| Ns first token \| N tok/s` from that answer's own measurements (a figure that was not measured is left out; tok/s is output tokens over the whole answer time), and **Details** holds what ran (`Searched the web`, `Read 3 pages`) and the source chips. The footer shows Local, RAM used and total, the GPU name or N/A, and cost, which is `$0.00` because Chat never uses the paid backup. A note appears only when search needs attention (not working, or the free hosted runs are used up). It needs no account | `POST /api/playground`, the same managed flow as the gateway |
| Models | The current model with its quantisation, size, measured decode speed and runtime, and Stop; downloaded models with Start/Stop and Manage (test, remove); and models that fit this computer with Download. A **Your local AI setup** card sits under Current model (see "Task check and saved setup"), and the models that fit are listed for the task chosen there. Browse models opens the variant lookup. First-run setup and download progress show here | Same sources as the Overview row, plus `GET /api/model-recommendations` |
| Settings | Tool permissions (Manage, opens Tools), Hosted fallback (the same switch as Hosted tools in Tools), Paid cloud compute (only when cloud backup is on), runtime detail, request logging on/off and retention, remote access, and use from your other devices | `GET /api/overview`, `GET /api/settings`, `GET /api/relay` |
| Tools | A top-level page. "Automatic tool selection" switch; Built-in tools (web search, web page reader) each with a real status (Ready, Not working, Checking or Off) and an On/Off switch that asks for the tool's permissions first; Installed tools ("No additional tools installed." when none); Optional capabilities (Hosted tools, Community extensions on Linux). Advanced settings, closed by default, holds the SearXNG address, the sites the page reader may open, the hosted tools address and sign-in, and "Test your tools", which runs a task you type with the tools that are on and reports which tool ran. The test runs on this computer only and never uses the paid backup | Local files in `~/.badgr-local` |
| Local tools | Ten tools that work on this computer from the first launch (a new install has them on; an existing install keeps its own choices): **Ask your files** (`ask_files`) and **Search your notes** (`search_notes`) over one chosen folder; **Run code** (`run_code`, Python or JavaScript in an OS sandbox with no network and no view of your files); **List / Read / Write a file** (inside the folder only); **Read PDFs and scans** (`read_document`: `pdftotext`, and `pdftoppm` + `tesseract` for scans); **Calculator and units** (`calculator`); **Speech to text** (whisper.cpp) and **Text to speech** (Piper, espeak-ng or macOS `say`); **Understand images** (`describe_image`, only if the loaded model accepts images); **Query a database** (`query_database`, read-only SQLite, one SELECT); **Usage and cost monitor** (`usage_monitor`). The folder is Advanced settings, "Files folder" (default: `workspace` inside the Badgr Local folder). A path outside it, or through a link, is refused. Code is refused, never run unsandboxed, where the sandbox cannot be enforced (Linux with user namespaces only). Programs that must be installed separately (pdftotext, Tesseract, whisper.cpp and a model in `models/whisper`, an offline voice) show "Needs setup" with what to install; Badgr does not download them. |
| Badgr hosted tools | Web search and page reading served from a shared Badgr service (Jarvoss), used only as the last-resort backup when local search or page reading fails. It is on by default and needs no approval; the service address is built in and a different address can be set under Advanced. Switch it off under Optional capabilities on the Tools page (or `hosted.enabled: false`) and nothing is ever sent; an explicit off is remembered. When it is used, the search words or page address leave this computer. A guest (no account) gets 5 free hosted runs shared across both tools; the sixth asks you to sign in. "Sign in with Badgr" opens your browser for the standard sign-in (PKCE, one-time state) and returns to this computer, so no token is typed; pasting an access token stays available as an alternative. A hosted outage never affects local inference, and local tools are always preferred. A research task is limited to a few hosted calls (3 by default) | `GET /api/hosted`, `POST /api/hosted/refresh`, `POST /api/hosted/sign-in`, `GET /oauth/callback`, `PUT`/`DELETE /api/hosted/account-token`; `hosted.json` (mode 0600) in `~/.badgr-local` |
| Usage | Speed by model and totals, then time, client, model, status, latency, input/output tokens, time to first token and decode tokens per second (both measured at the gateway on streamed replies, otherwise shown as unavailable and never estimated), approximate overall tokens per second, error category, source, with filters by client (by key, so two keys with the same name stay separate), model and status | Gateway traffic only |

A value that cannot be read is shown as "Unavailable", never as zero. A machine with no NVIDIA GPU shows no GPU.

Memory "available" is what an app could use without swapping, not the operating system's "free" figure. On macOS that is free, inactive, speculative and purgeable pages from `vm_stat` (the plain "free" number is close to zero on a healthy Mac because macOS keeps unused memory as cache); on Linux it is `MemAvailable`. If it cannot be read, the plain free figure is shown.

**Memory protection.** While Badgr Local runs, memory is read every 2 seconds, on macOS, Windows and Linux. After 3 low readings in a row you get a desktop notification (at most one every 5 minutes; on Linux it needs `notify-send`), and the dashboard lists up to 8 apps using at least 100 MB. Windows apps and Mac apps have a **Close** button: the app is asked to close (never forced), only when you click, and is reported closed only once the processes you were shown have exited. On Linux, and for Mac programs that are not apps, there is no button: close them yourself. No signal is ever sent. System and desktop processes, other users' processes, Badgr Local, what it started and the terminal or editor it runs in are never listed. If memory turns critical, Badgr Local also unloads its own model (built-in llama.cpp runtime only) and refuses to start one for 60 seconds (a forced start is allowed). Low and critical mean: the macOS memory pressure level (warning, critical); on Linux and Windows, available memory below 8% or 4% of RAM (critical is never less than 400 MB or more than 1.5 GB, low is twice that). Graphics card memory is not watched, a surge faster than about 6 seconds can still freeze the computer, and nothing is watched when Badgr Local is not running. Tested on Linux only, with simulated low-memory readings: the app list, Close and notifications have not run on a real Windows or macOS computer.

### Compare setups and share a result

- **One setup per task.** `profile.json` keeps a Chat setup and a Coding setup separately (version 2: `{ version: 2, profiles: { chat, coding } }`). A file from before (a single profile) is read as that task's setup. A passing check replaces only its own task's setup. `GET /api/local-test?task=` returns that task's setup and a short summary of both.
- **Try another setup.** After a check has passed, **Try another setup** offers at most one other model that fits this computer comfortably (`GET /api/local-test/alternative?task=`), with its quantisation and download size. Nothing downloads until you click **Download and test**, which uses the normal setup path. Badgr then runs the same check (`POST /api/local-test` with `compare: true`) and compares it with the saved setup of the same task and check version: more tasks passed wins, equal scores go to the higher measured speed (more than 5% faster), and an unavailable speed never wins. The better setup is saved and remembered; otherwise the earlier setup stays saved and remembered, and the page says which model is running now. It compares two setups on a small check. It does not claim the best possible setup.
- **Share result.** **Share result** saves a PNG of the saved setup (`GET /api/local-test/share?task=` draws the SVG): computer, model, quantisation, runtime, checks passed, speed, first response, memory used (whole computer), date and check version, and the line "A small sample, not a benchmark. Speed alone does not show answer quality." Nothing is uploaded, and the image never holds a hostname, address, path, prompt or reply.
- **Not built for this check:** publishing or comparing a saved setup. Community comparison covers `badgr benchmark` results only (see Community benchmarks below).

### Use this computer from your other devices

Settings has **Use this computer from your other devices**. It is off by default, and while it is off Badgr Local makes no connection to Badgr and needs no account. Turn it on with your Badgr account API key (the same key the CLI uses). The key is kept in `relay.json` (mode 0600) and is never shown again. Badgr Local then connects **outbound only** to Badgr: it registers a relay-only computer on your account (`POST /v1/nodes/connect` with `relay_only`), sends the usual heartbeat, and long-polls `GET /v1/nodes/{id}/relay/next`. No router setting, open port or VPN is needed.

From a phone or laptop, call Badgr with the same account key:

| Call | Passes through to this computer |
|---|---|
| `POST /v1/nodes/{id}/relay/chat/completions` | `POST /v1/chat/completions` (streaming supported) |
| `GET /v1/nodes/{id}/relay/models` | `GET /v1/models` |

Rules: only the account that owns the computer is served (anyone else gets 404, an admin included); nothing else can be relayed, and Badgr Local checks that again itself, so settings (`/api/*`), key creation and every other path are unreachable; each relayed request carries `x-badgr-capabilities: off` and `x-badgr-fallback: off` and the paid backup model is refused, so a remote request never runs local tools and never spends money; it goes through a dedicated local key named "Badgr relay" that you can revoke under API keys. Requests are limited to 256 KB, 4 at a time. If the caller disconnects, generation on this computer is cancelled. If the computer has not sent a heartbeat for 90 seconds the caller gets `503 node_offline` at once; if it does not pick a request up within 15 seconds the caller gets `504`; a stream that goes silent for 30 seconds ends with an error event. None of these ever falls back to a cloud provider. A relay-only computer is never assigned a job (`CustomerNodeAdapter` refuses it). Status shows Connected, Offline or Not working with the reason; turning it off stops all traffic and forgets the account key.

Behind nginx: the relay routes sit under `/v1/`, whose location in `nginx.conf` leaves response buffering at its default. Streaming works there only because the relay sets `X-Accel-Buffering: no`, which nginx honours unless `proxy_ignore_headers X-Accel-Buffering` is added. It was checked against a real nginx using that location block (`tests/relay-e2e`, `REPO_NGINX_CONF`), and the same check fails when the header is ignored. Anything else in front of nginx (a CDN or load balancer) must not buffer responses either; that was not checked.

Not covered: a real internet round trip to a deployed Badgr (nothing is deployed from this change), and a GPU. Streaming granularity is whatever the local gateway emits.

### Task check and saved setup

The Models section asks "What do you want to do?" with two choices, **Chat** and **Coding** (saved as `task` in `settings.json`, default Chat). Images and video are not supported and the page says so. The choice decides which models are recommended: `GET /api/model-recommendations?task=chat|coding` uses the same hardware-fit planning as before, with a Qwen2.5-Coder list for Coding and an already downloaded model that fits listed first. With no `task` the answer is the same as before; an unknown `task` is refused (400).

**Run check** (`POST /api/local-test {task}`) runs a small fixed sample on the model that is running (nothing is downloaded, no backup or cloud call, cost $0, one check at a time, otherwise 409):

| Task | Sample | Passing rule |
|---|---|---|
| Chat | 3 short prompts (arithmetic, a fact, an instruction) | The answer contains the expected value |
| Coding | 3 small Python functions (palindrome, FizzBuzz list, second largest value) | The model's code runs in an offline code sandbox against fixed asserts (native on Linux, an isolated Python runtime on any other system) |

A check passes at 2 of 3. The same runs give first-response time (median), decode tokens per second, total time and memory in use. Decode speed is shown as Unavailable when the runtime reports no token count and is never estimated. Memory is the whole computer's GPU memory in use when the GPU reports it, otherwise RAM in use, and the page says which. If the sandbox cannot be enforced, the Coding check is **not run** (with the reason) and never passes; the model is not asked anything and its code is never run without isolation.

**Coding check on any computer.** On Linux with `unshare` the model's Python runs in the native sandbox (no download). Everywhere else it runs in a portable sandbox: Python compiled to WebAssembly (Pyodide 314.0.8, Python 3.14) in a separate Node process. The runtime is not bundled. `GET /api/local-test` reports `codingCheckAvailable` as `{ ok, reason, needsDownload?, sizeBytes? }`; when `needsDownload` is true the Coding card shows the size (about 14 MB) and a **Download and run check** button. `POST /api/local-test` for Coding without `approved: true` returns 409 `needs_runtime` and downloads nothing. After approval the five files are fetched from the pinned jsDelivr npm address, each checked against a pinned size and SHA-256 and built in a temporary folder that is renamed into `<Badgr Local folder>/pyodide/<version>/` only when all five match (a failed download leaves nothing, and the call returns 502 `runtime_download_failed`). The child process runs with the Node permission model on (no file access beyond the runtime folder, no child process, worker, addon or WASI), with `fetch`, `WebSocket`, `process` and `console` removed from what Python can see, string code generation disabled, the code passed on stdin, 256 MB of JavaScript heap, the runtime's own memory refused growth past 512 MB (Python gets a `MemoryError`), a hard stop if the process's total memory use goes past 1 GB (checked by the parent about every 0.1 s: `/proc` on Linux, `footprint` on macOS, `tasklist` on Windows), a time limit (the code's seconds plus 8 for starting the runtime) and output capped at 64 KB. Memory is bounded two ways: the runtime refuses to grow its own memory past 512 MB (Python gets a `MemoryError`, the check scores that task as failed), and Badgr Local stops the child if its total memory use passes 1 GB (the task is scored as failed with "too much memory"). The runtime's SHA-256 is checked before every use, not only when it is installed, so a file changed to the same size is refused and offered for download again; a runtime that changed is proven again before it is used. Before every use the five files are checked again by SHA-256 (an unchanged file is not re-read; a file that is edited, even to the same size, is refused and the Coding card offers the download again, which repairs it). A battery of escape attempts runs once before the runtime is used, and again whenever it was refused or reinstalled (a TCP connection to a listener on this computer, `js.fetch`, `js.eval`, `js.Function`, `run_js`, `process`, a child process, reading a secret file and mounting the host file system); if any succeeds, or the listener sees a connection, the sandbox is unavailable and the Coding check is not run. The local skills (`run_code`) and JavaScript still use only the native sandbox. The hard memory limit samples the child's memory about every 0.1 s on Linux and Windows and about every 0.1 s on macOS too when `footprint` is available (`ps` hides compressed memory there, so `top` is the slower fallback, about once a second), so a single very large allocation made through `import js` can use that memory briefly before the child is stopped; growth that keeps going is stopped. Windows has not been tested.

A passing check is saved as `profile.json` in the Badgr Local folder (mode 0600, written atomically) and the model is remembered through `lastWorkingModel`, so the next start restores it. It holds the task, model, quantisation, runtime, GPU name and memory, RAM, operating system and architecture, CPU model, the results, a `checkVersion` and the date. It holds no hostname, API key, prompt text, reply text or file path. A failed or not-run check never replaces a saved passing setup. If the GPU or the amount of RAM differs from the saved one, the card asks for a new check instead of showing the old numbers as current. `GET /api/local-test` returns the saved setup, the task and whether the coding check can run.

**What it does not prove.** It is 3 tasks, not a benchmark. It shows a setup works for the task on this computer, not that it is the best setup, and not how good the model is overall. Nothing from this check is uploaded or compared with other people's results. `checkVersion` changes whenever the tasks, prompts or passing rules change, so results from different versions are never to be treated as the same test.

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

### Coding tools and local workloads

`badgr local --uncensored` is `badgr local` with a different candidate list (`src/uncensored.js`): uncensored GGUF
repositories from Hugging Face, ranked by `recommendModels` like the standard ones. Approval, setup, the Models screen and
the API are shared. It restores only uncensored models and remembers them in `lastUncensoredModel`; a failed search shows
the usual setup error. `badgr benchmark` and ordinary recommendations are unchanged.

`badgr local connect <opencode|cline>` and `badgr local work [--opencode]` (`src/codingTools.js`, `src/workloads.js`) talk
to the running gateway with a key created as `localOnly`. The gateway never gives such a key to the backup provider, hosted
tools, Badgr capabilities or an Ollama `-cloud` model. Unattended OpenCode jobs run in their own folder with shell, web and
outside-folder access denied, the folder passed with `--dir` and `PWD`, and parent-folder `opencode.json` files
and Claude Code skills ignored. Python written by a model is checked only inside the offline sandbox. Reports are kept in
`<config folder>/workloads/`. The benchmark task chosen with **Use this model** is remembered across restarts.

### Connecting an application

**AI API** shows, under Connect your applications and API address and keys, the API endpoint (with a Copy button), a connect guide per app and the key list. Keys are created and revoked there, shown once, and stored only as a hash. Applications such as OpenClaw or Open WebUI are launched on their own and connected by giving them the endpoint as their base URL and a Badgr Local API key as their API key. Badgr Local does not install or launch them for you. Requests are counted per key, not per name, so two keys called the same thing keep separate counts. The endpoint shown is the port Badgr Local is actually listening on (`--port`).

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

Web search and page reading are automatic: an ordinary chat request needs no extra header. Set `x-badgr-capabilities: off` to get plain inference, or send your own `tools` to run your own tool calls (Badgr Local then runs none of its tools).

## Benchmark screen

Install, Benchmark, use the recommended model, then chat or code. The tab runs the same engine as `badgr benchmark`, so results and saved answers are shared with the command line.

1. Pick 3, 5, 10 or 20 models and press **Show plan**, or **Choose models myself**.
2. The plan lists the models, total download, disk needed and free, and estimated time. Nothing downloads until **Start benchmark**. The llama.cpp build and the scoring runtime are asked for separately.
3. Progress and results update on the page. **Cancel** keeps finished answers. While it runs, chat and the local API answer 503 so the measurements stay fair.
4. **Use this model** appears for each task a tested model does adequately: 2 of 3 coding checks, or half the reasoning or general questions. It loads the model, which Chat and the local API then use.
5. **Save result image (PNG)** saves the same card the command line writes.

## Community benchmarks

- **Publish results** (Benchmark tab) previews the exact payload and sends it only on **Approve and publish**. Only fully tested models are included; only `hf.co/owner/repo` and library-style tags are accepted, and any model can be unticked before sending. No hostname, path, prompt, answer or error text is sent.
- The service (`backend/community_benchmarks.py`, table `community_benchmarks`) accepts only allowlisted fields, limits publications per address (10 a day, closed if the limiter is down), returns the same result for a retry, and deletes with the token saved in `published.json`. Admins can remove a result with `DELETE /admin/api/benchmarks/{id}`.
- `aibadgr.com/research` lists results; accuracy and speed are ranked only among results that ran the same tests. Each result page (noindex) shows the tested configuration. Results are community-reported.
- Research articles are entries in `frontend/lib/researchArticles.ts`, reviewed by pull request, each with its sample size and method.
- `BADGR_COMMUNITY_URL` (command line only) points publishing at another server for testing.

## `badgr benchmark`

`badgr benchmark` (short form `badgr bench`, or `badgr-local benchmark` / `badgr-local bench`) recommends the best tested model, quantisation and context length on this computer for coding, reasoning and general use.

```bash
badgr benchmark                 # asks before any download
badgr benchmark --no-download   # installed models only
badgr benchmark --fresh         # measure again instead of reusing saved answers
badgr benchmark --max 10        # benchmark up to 10 models (up to 30)
badgr benchmark --select        # choose the models yourself
badgr benchmark --yes           # approve downloads without asking
```

`--max <n>` is the number of models actually benchmarked, installed ones included (default 3). A model has to be downloaded to be measured; everything else is only ranked from metadata. There is no size menu.

1. Detects hardware, free memory and runtimes (llama.cpp, and Ollama when it runs on this computer). Hosted `-cloud` and embedding Ollama models are left out.
2. Screens up to `--max` models: installed ones first, then downloads for the rest. Installed models beyond `--max` are left out and mentioned. Before downloading it shows a benchmark plan (models to test, how many are fully tested, already installed, new downloads, total download, disk needed and free, estimated duration) and asks `Continue? [Y/n]`: Enter approves what the plan lists, and a cancelled or unanswerable question is a no. Without a terminal nothing is downloaded unless `--yes`. Downloads that would not fit on disk together are left out, keeping 2 GB spare; a `--select` choice that does not fit is refused. The llama.cpp build and the isolated Python runtime (about 14 MB, used for scoring and coding checks; no Python install) are asked for separately, default no.
   - Candidates come from the public Hugging Face GGUF listing (trending and most liked, plus coding and reasoning filters). No model names are built in, so a new model needs no release.
   - Left out: gated or private repositories, behaviour-modified (uncensored, abliterated), adapter, embedding and non-chat models, split files, architectures this llama.cpp build does not name, and files that do not fit free memory or disk. Each model also has a time limit worked out from the run size and the hardware: a run aims at about 10 minutes (up to 3 models), 25 (up to 10) or 45 (more), downloads not counted. The limit is at most 22 minutes and never below the time for a 1.3 GB file (about a 2B model), so slow computers run well past the target instead of being offered models too small to use. Models under 1.5B parameters are offered only when nothing larger fits. With `--select` there is no run target. There is no fixed download size ceiling. Quantisations considered: Q4_K_M, Q4_K_S, Q4_0, Q3_K_M.
   - **Very little memory.** When that choice offers fewer than 3 models, a second search adds small text chat models, ranked by downloads and size. Each is tried with the usual quantisations, then smaller ones (Q3_K_S down to IQ2_XS), then at a 2048-token context, where a tight fit is accepted. Ordinary Badgr Local recommendations use the same search when no usual model fits (not in uncensored mode), and `badgr launch <model>` without a quantisation takes the largest file of that model that fits. Nothing downloads without approval.
   - **Shorter context.** An installed or offered llama.cpp model that does not fit at 4096 tokens is evaluated at 2048 and its result says so; its settings are not optimised. Installed models that cannot run at all do not stop the search.
   - **Nothing fits.** The message names the least demanding model found, what it needs and how much more memory that is.
   - A run that completes no model leaves the previous results in place. So does a run without accuracy scoring when the saved results have it.
   - Re-uploads and quantisations of the same model are grouped by name (a fine-tune that is tagged with its parent stays its own model). Of several models with the same architecture and size (retrains or renamed copies) one is offered. At most 2 models of one family are offered while at least 3 candidates remain; a family is the model file's architecture (`qwen3.5` counts as Qwen), or the name where the architecture is `llama`. Groups are ordered out of 100: published benchmark scores 30, hardware fit 25, Hugging Face downloads 20, task fit 15, age and likes 10. These weights are starting points and have not been validated against benchmark outcomes.
   - Published scores are the `evalResults` on the original model's page: self-reported, compared only between shortlisted models on the same dataset and task, higher taken as better. A model with none is scored in the middle. A model from a family not yet offered is preferred when it scores within 10 points.
   - One candidate each for general use, coding, reasoning and lightweight, then a second round. Each is shown with the reason it was picked, and is not called best until measured.
   - Offline, or when the listing cannot be read, only installed models are tested.
   - `badgr local` first-run setup and the dashboard suggestions still use their own short list; only `badgr benchmark` discovers models.
3. Screens every candidate on 3 items each of GSM8K, MMLU and IFEval plus the 3 basic coding checks, then runs the full 10 items each for the best 2 (up to 3 screened), 3 (4 to 10) or 5 (11 or more).
4. For the winner only, when more than 3 models were run and fewer than `--max`: compares one other quantisation (llama.cpp models from Hugging Face, asked first), and for each recommended llama.cpp model checks whether a 16384 or 8192 token context fits and loads.
5. Recommends per task from completed results that do the task adequately (2 of 3 coding checks, half of the reasoning or general questions). Screened-only, skipped, failed and cancelled results are listed unranked. A gap of two items or fewer is reported as too close to separate.
6. Then offers to **optimise the winners** (llama.cpp only), with a rough time, default yes; declining keeps the behaviour above. The same downloaded weights are loaded with one setting changed at a time: context 16384, 32768 and 131072 (those the model was trained for and that fit), KV cache `q8_0` and, only if that was kept, `q4_0`, all layers on the GPU and (mixture-of-experts only) expert weights on the CPU where an NVIDIA GPU cannot hold the model, then batch 1024. **Every setting answers the same short-screen questions** and a prompt filling 60% of its context. A setting is rejected if it answers fewer questions right than the defaults or forgets the long prompt. A longer context must keep 70% of writing speed (one that would take over 90 seconds to read is left untested); a KV cache type must save 10% memory or gain 10% speed; a GPU split must write 10% faster; a batch size must read the prompt 10% faster. Only settings measured exactly as written are saved: coding gets the kept settings, reasoning and general use the settings measured at the largest context up to 32768. No new setting starts after 20 minutes. Every attempt is cached and saved under `configurations`, the choices under `optimised`, and **Use this model** starts the model with them. The Benchmark tab and report show the figures against the defaults, and the monitor shows the settings now running. Multi-GPU splitting and Ollama settings are not optimised.
   A fully tested model also shows **correct answers per minute**: its right GSM8K, MMLU and IFEval answers divided by the time all those answers took, from request to last token. Model loading and the coding checks are not timed. It is reported only; ranking and recommendations still use accuracy first. Each result in `benchmark.json` records `correctPerMinute`, `runtimeVersion` and `modelDigest` (the model file's SHA-256, or Ollama's digest) so a run can be repeated.

   **Memory estimates** use the context cache worked out from the model file's own layer and head counts, and the file size where the header does not give them. A result row records `estimatedBytes` and `estimateFrom` beside the measured peak memory. Only measured figures show that a model ran.

   **Also measured:** prompt reading speed (as llama.cpp reports it) and, for each setting tried, correct answers per minute. In any run, another quantisation of the winner can be offered; it is a separate download that is asked for. With `--yes` it is only taken when `--max` has room for it. Where an NVIDIA GPU cannot hold a model, all, three quarters and half of its layers on the GPU are tried.

   **Comparison and history:** the Benchmark screen shows every model and setting side by side, and marks the best measured setup for each task. Every run is kept in `benchmark-history.json` (the newest 50); runs made with another test version are marked as not comparable. The task a model was chosen for is kept in `benchmark-use.json`, so its tested settings still apply after a restart.

   The GGUF reader is adapted from the [speccy88/badgr](https://github.com/speccy88/badgr) fork (Apache-2.0).

7. Saves `benchmark.json` after every configuration, and `benchmark-card.svg` and `benchmark-card.html` (open it to save a PNG). Sharing is manual; nothing is uploaded.
   The card is a portrait image (1080 wide, at least 1350 tall, taller with more models) showing CPU, GPU, RAM, VRAM, the best model, the coding, reasoning, general and fastest winners, every compared model (fully tested, screened only, not tested) and the run time, with one line pointing NVIDIA-on-Linux owners to aibadgr.com/earn. Anything not measured reads "Unavailable".

**When memory changes during a run.** Free memory is read again before screening, before loading and before each full evaluation; critical memory pressure also holds a model back. A model that does not fit then is tried again after the others. If the memory it needs was free earlier in the same run, Badgr waits for it, at most 3 minutes for the whole run. If nothing could be screened, it looks again for smaller models that fit what is free now and asks before downloading. A finalist that cannot finish stays "screened only" and the next screened model takes its place. Finished answers are read from the cache without loading the model. In `benchmark.json`, earlier completed results (same hardware and test versions) stay for models this run could not finish, marked `earlier`. When a model still did not run, the report names the apps using the most memory. Badgr closes none of them, and `--yes` only approves downloads.

If a model cannot be unloaded, the run stops rather than loading another beside it.

Answers are cached in `benchmark-cache.json` against the hardware, model file SHA-256 (Ollama: model digest), runtime version, context and evaluation version, so a repeated or cancelled run does not redo them. A model the running Badgr Local or Ollama holds is unloaded for the run and loaded again afterwards, also after Ctrl+C. Requests only go to the local runtimes.

Scoring uses the official code of LM Evaluation Harness and IFEval, copied unchanged and checked against the harness (`packages/badgr-local/src/eval/NOTICE.md`).

Limits:
- Ten items per dataset is a small sample (roughly 15 points of noise either way), not an official benchmark score. The IFEval subset leaves out instructions that need NLTK or a language detector. The coding checks are basic capability checks, not HumanEval+.
- llama.cpp models are asked with thinking switched off, so thinking models answer within the budget; their scores are without reasoning. Ollama models are asked as Ollama serves them. A model that never answers is reported as failed, not scored.
- Accuracy is measured at a 4096-token context. A longer context is only checked for fitting and loading.
- Time depends on hardware, and the targets are not guarantees. The CPU rate comes from a 4-core measurement; the GPU and Apple silicon rates are assumptions that have not been measured. Models that reason at length take longer.
- Peak memory is the llama.cpp process (GPU memory on an NVIDIA build), or Ollama's own reported size (on Apple silicon the whole loaded model, because memory is shared); it is unavailable on Windows without a GPU. Ollama uses its own context length, and its prompt cache cannot be turned off.
- A Badgr Local started on a custom `--port` that is not saved in settings is not detected.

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
OpenAI-compatible app takes a base URL and key, and keeps its own tools. For Open WebUI,
`OPENAI_API_KEY=<key> badgr launch open-webui --model-endpoint http://localhost:11435/v1` runs it in Docker, which reaches
Badgr Local from outside loopback, so turn on "Allow other computers" in Settings and restart (keys are still required).

Without the CLI: `npm start -- serve qwen3:8b` in `packages/badgr-local` does steps 1 to 4 and prints the addresses
(it does not open a browser). `badgr-local` is not published to npm on its own: it stays a separate internal package in this repository
(`private`), and `npm pack`/`npm publish` of `badgr-cli` bundles it (see `scripts/bundle-shared.mjs`), so `npm install -g badgr-cli`
is the only install and the CLI and Badgr Local always share one version.

The control panel shows the machine and hardware, loaded models with fit, requests with the route (this computer or backup
model) and backup cost, and the backup state and spend against your limit. Cloud workloads, deployments and billing stay in
the Badgr dashboard, which the panel links to.

## Hardware and GPU runtimes

Badgr Local lists every GPU (NVIDIA, AMD, Intel, Apple, built-in graphics) from `/sys/class/drm` on Linux, the display
registry on Windows, `system_profiler` on macOS and `nvidia-smi`. **Detected is not the same as used:** a GPU counts only
when the installed `llama-server` lists it (`--list-devices`). The panel, `badgr local serve` and `badgr bench` say what a
model runs on and name any GPU that is not used.

| Computer | Runtime Badgr installs | Falls back to |
|---|---|---|
| Apple silicon, Intel Mac | macOS build with Metal | CPU |
| Windows, NVIDIA (driver 551.61 or newer) | CUDA 12.4 (about 770 MB, only when approved) | Vulkan, then CPU |
| Windows, AMD, Intel or other NVIDIA | Vulkan | CPU |
| Linux x64 and arm64, any GPU | Vulkan | CPU |
| No GPU, Windows on Arm without a usable GPU | CPU | |

- The CPU build stays installed. A GPU build sits beside it (`runtime-vulkan/`, `runtime-cuda/`), so an existing CPU-only
  install is upgraded at the next launch and can always fall back. Every download is pinned by SHA-256.
- If a model fails to start on the GPU and then starts on the CPU, the CPU is used and the reason is shown.
- A llama.cpp you installed yourself, or set with `BADGR_LLAMA_SERVER`, is used as it is (CUDA, ROCm, HIP, SYCL or Vulkan).
- With both a graphics card and built-in graphics, only the card is used.

Not supported:

- No pinned CUDA build for Linux, and no pinned ROCm or HIP build. Those computers use Vulkan.
- Linux needs a Vulkan driver (`libvulkan1` with `mesa-vulkan-drivers`, or the NVIDIA driver). Without it models run on the CPU.
- Windows Subsystem for Linux and containers usually expose no Vulkan GPU, so models run on the CPU.
- On the very first run, before any runtime is installed, the suggested model is sized from system memory.
- Published community benchmarks record AMD and Intel GPUs by name, with accelerator `none`.

## Local inference versus cloud

Local inference runs on the customer's hardware through Ollama. It does not create a Badgr Job, a deployment, a
receipt or a charge, and it needs no Badgr account. Cloud execution (`/v1/jobs`) and the cloud AI API are unchanged.

## BYO GPU and becoming a compute provider

Compute shows no GPU registration checks on This computer. Your GPU has a short "Become a compute provider" card with a Sign up link to the existing Badgr provider application page (`https://aibadgr.com/earn`). The connect controls live in Settings and appear only on a machine that already meets the hardware requirements below, so a Mac never sees a registration warning.

Local inference is not a BYO node. A machine is offered the existing worker only if all of these hold, checked on the
machine: Linux, an NVIDIA GPU (`nvidia-smi`), a running Docker daemon, an NVIDIA runtime in Docker, and the `badgr`
CLI (found by running `badgr --help`; the CLI has no `--version` flag). "Connect" runs the existing `badgr node connect --name <host>`; "Disconnect" runs `badgr node disconnect
<node_id>` (the id is validated). Registration status and heartbeats live in the cloud account and are shown in
My GPUs, so Badgr Local reports them as unavailable instead of guessing. A Mac or any machine without an NVIDIA GPU
can run local inference (on its own GPU where supported) but is not offered BYO registration here. A GPU the worker
cannot use is still named, in the panel and by `badgr node connect`.

## Capabilities, web search and backup model

Badgr Local stays local-first and is a model provider, not an agent. `/v1/chat/completions` is the plain pass-through to
Ollama described above, including streaming, `tools`, `tool_choice` and tool-call replies. The calling application owns
its tools: Badgr Local never runs a tool call that an application's model makes.

With Automatic tool selection on (the default, see below) an ordinary request is Badgr-managed with no header. With it off, a request becomes Badgr-managed only if the caller sends the header `x-badgr-capabilities: on` (and has turned a
capability on in the Tools section) or names the model `badgr-backup`. A managed request answers in one piece (a streaming
client receives a single chunk and `[DONE]`). Sending your own `tools` together with the header is refused with
`capabilities_conflict`, and the header with nothing turned on returns `409`.

### Automatic mode

The Tools section has an **Automatic tool selection** switch (setting `automaticCapabilities`). A brand-new install has it on, with the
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

- Off until you turn it on in the Tools section. Turning it on records the permissions you saw. A capability that declares
  a permission outside `KNOWN_PERMISSIONS` (today only `network:http`) cannot be registered.
- Arguments are checked against the schema first; unknown fields are rejected.
- The handler receives only the services its granted permissions name. `network:http` gives `ctx.http.get`, which
  allows only hosts you listed for that capability, refuses private addresses (checked on the connected address, so DNS
  rebinding fails), follows at most 3 redirects (each re-checked), caps size and time, and returns text only.
- Time (15 s) and result size (32 KB) are bounded. Failures come back as structured errors that do not expose paths.
- A model gets 4 tool steps per request. Two rounds in a row of calls that cannot run (unknown, turned off, bad
  arguments) count as a failure.

Community extensions are off by default. To use one, copy its `.mjs` file (one self-contained file) into
`~/.badgr-local/extensions/`, turn on "Allow installed extensions" in the Tools section and restart, then turn the capability on.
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
to skip it. Setting your own address in the Tools section (Advanced settings; its `settings.yml` must list `json` under `search.formats`)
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
appears in Models and works with start, stop, remove, Chat, external apps, tools and performance like any other.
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
and Linux), minus a reserve for the operating system and other apps (10% of the machine, from 1 GB to 6 GB). On Apple silicon it is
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
  arm64, Windows x64 and arm64, plus the GPU builds listed under Hardware support); a mismatch is discarded.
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

First-run setup asks no questions. It shows a short progress list (computer checked, local model started, search and tools ready only after they were checked) and an Open Chat button, with the line: Your AI runs locally. Web searches use an internet service. You can change this in Settings. If every search service fails, the answer shows "I couldn't search the web right now." with Try again and Details; Details stay hidden until clicked.

## First launch, monitor and `badgr benchmark` in the app

- A first launch **downloads nothing by itself**. It names the model it suggests and its size, and waits for **Download and start**; the page also offers to compare models first. A model already on disk still starts by itself.
- **Monitor** (Compute, under Live model performance, refreshed while open; the status at the top right opens Compute): generation and prompt-reading speed, context used, last request latency, CPU, RAM, GPU, VRAM and the most likely bottleneck.
- `badgr benchmark` in a desktop terminal opens the Benchmark screen with its stages (find, approve, test, optimise, results); the terminal can answer the same questions. Pipes, CI, `--yes` and `--no-open` stay in the terminal.
- If a newly chosen model does not start, the one that was running is started again.
