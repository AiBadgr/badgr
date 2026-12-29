# Badgr Local

A private control panel and OpenAI-compatible gateway for the models on your own computer, run by Ollama if it is installed or by its built-in llama.cpp if not.

```bash
cd packages/badgr-local
npm start            # or: node bin/badgr-local.js --port 11435
```

Open the printed address. The panel has three screens: **AI API** (chat, connect your apps, models, tools, usage), **Benchmark** and **Compute**, with a Settings button. Create a client key on AI API under API address and keys, then point an app at the Local API:

```text
base_url = http://127.0.0.1:11435/v1
api_key  = bl_...   (shown once)
```

Works without a Badgr account. Full reference: `docs/badgr-local.md`.

The **Benchmark** tab finds the best tested model for this computer: it shows the download size, disk and time before anything is downloaded, and **Use** puts the winner into Chat and the local API.

`badgr benchmark` (or `badgr-local benchmark`) evaluates 3 models by default (`--max` or `--select` for more) using GSM8K, MMLU and IFEval benchmark subsets with official scoring methods, plus Badgr's sandboxed coding checks (downloads it offers are found on Hugging Face to suit your hardware), recommends one per task and makes a model-showdown card (hardware, category winners, every compared model). When free memory drops during a run, a model that no longer fits is retried later, earlier completed results are kept, and nothing on your computer is closed. Open `benchmark-card.html` in the Badgr Local folder (`~/.badgr-local`) to save it as a PNG. Nothing is uploaded unless you publish. In a desktop terminal it opens the Benchmark screen and waits: nothing is looked for, downloaded or measured until you press Run benchmark (`--no-open` runs in the terminal instead). The screen shows the download plan, live progress and results, and offers to tune the winners' llama.cpp settings on the same downloaded files.

**Share with the community (optional, no account).** On the Benchmark screen, **Publish results** shows exactly what would be sent (hardware, models, scores, speed and tested settings) and sends it only after you approve. You get a public link on [aibadgr.com/research](https://aibadgr.com/research), and **Delete** removes it from the same computer. Model names are published as shown in the preview, so untick any you want to keep private; names containing a folder or account path are always left out.

## Hardware and memory

| Computer | GPU runtime | If it cannot be used |
| --- | --- | --- |
| Mac | Metal | CPU |
| Windows, NVIDIA (driver 551.61 or newer) | CUDA (large download, asks first) | Vulkan, then CPU |
| Windows, AMD, Intel or other NVIDIA | Vulkan | CPU |
| Linux, any GPU (needs a Vulkan driver) | Vulkan | CPU |

On a computer with little memory, Badgr looks for smaller models, smaller quantisations and a shorter context by itself. If nothing fits safely, it says how much more memory is needed. Very small models give much weaker answers.

When memory runs low, Badgr Local notifies you and lists the apps using the most. Windows and Mac apps can be asked to close from the list, only when you click; on Linux you close them yourself. When memory is critical it also unloads its own built-in llama.cpp model. It watches only while it is running, does not watch graphics card memory, and cannot stop a very sudden surge. The memory features have not been run on a real Windows or Mac computer.

## Web search: which provider answers, and where your search words go

Web search works with no setup and no permission step. Badgr Local tries these in order and moves to the next one when a search fails:

1. **Your own search engine on this computer.** On first launch Badgr Local installs a private SearXNG into its own folder (`<config>/searxng`), pinned to one verified commit, and runs it on a loopback port that only this computer can reach. On every later launch it checks that it is there and healthy, and installs it again if it was deleted or broken. It needs `git` and Python 3.10 or newer on the computer; without them it says what is missing and search uses the next option until you install them and start Badgr Local again. If you set your own SearXNG address in Settings, that address is used instead. Search words go to the engines SearXNG queries, from this computer. Set `BADGR_LOCAL_SEARXNG=off` to skip the install.
2. **Built-in search** (automatic). It reads DuckDuckGo's HTML results page (`https://html.duckduckgo.com/html/`) with no account and no API key, so search words go to DuckDuckGo from this computer.
3. **Jarvoss hosted search**, the last-resort backup. It is on by default and needs no approval: it is used only when local search fails. Search words and page addresses then go to Badgr. Turn it off in Settings (Hosted fallback) or on the Tools page and nothing is ever sent to it. Page reading is on by default too.

**Why this provider, and what is not settled.** DuckDuckGo's HTML page needs no key and is free, which is why it is the built-in tier. It is not an official API. It can change its markup, rate-limit, or refuse automated requests, and Badgr reports that as "built-in search … refused an automated request" instead of showing "ready". **Whether DuckDuckGo's terms permit this kind of automated use has not been verified** (its policy pages could not be read when this was written; other DuckDuckGo services list automated querying as prohibited). Until that is confirmed, treat built-in search as best effort, and prefer your own SearXNG or an approved Jarvoss backup if that matters to you.

To use a different source or turn built-in search off, set `BADGR_LOCAL_BUILTIN_SEARCH_URL` to another results page of the same shape, or to an empty value to disable it. The "Search is ready" line in Chat and the `badgr local` start-up output show which provider is active, or the real reason none is.

## Uncensored models

```bash
badgr local --uncensored
```

The same as `badgr local`, except that the models come from uncensored ("abliterated") GGUF repositories on Hugging Face.
Badgr picks the best fit for this computer, asks before downloading, starts it and opens the control panel. Other
compatible uncensored models are listed under Models. If the search fails, setup says so and no standard model is
substituted. Ordinary `badgr local` remembers its own model. Badgr has not tested these models.

## Do coding work on your own computer

After `badgr bench`, press **Use this model**, then connect a coding tool:

```bash
badgr local connect opencode
```

This writes a separate OpenCode configuration and prints the command to start OpenCode with it. Your own settings are not
changed. `badgr local connect cline` prints the values to enter in Cline. Both get a key that only reaches models on this
computer: no backup provider, hosted tool or cloud model, even when you have set one up. Coding tools need a model loaded
with a context of at least 16,384 tokens.

To check what your model can really do:

```bash
badgr local work
```

It asks the model to write a function, write unit tests and extract data from text, then checks each with tests or a
schema. It reports time and tokens. Add `--opencode` to run the jobs through OpenCode. These unattended runs do not load
your OpenCode settings, plugins, MCP servers or sign-ins, do not get your environment variables, and do not download
packages. This is not a network sandbox. Electricity and paid-model figures
appear only as estimates from numbers you give (`--watts`, `--price-per-kwh`, `--paid-input`, `--paid-output`). Small models
often fail these checks, and some cannot use a coding tool at all. A failed check is the answer, not something to ignore.
