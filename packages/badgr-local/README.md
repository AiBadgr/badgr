# Badgr Local

A private control panel and OpenAI-compatible gateway for the models on your own computer, run by Ollama if it is installed or by its built-in llama.cpp if not.

```bash
cd packages/badgr-local
npm start            # or: node bin/badgr-local.js --port 11435
```

Open the printed address. Create a client key in Settings, then point an app at the Local API:

```text
base_url = http://127.0.0.1:11435/v1
api_key  = bl_...   (shown once)
```

Works without a Badgr account. Full reference: `docs/badgr-local.md`.

`badgr benchmark` (or `badgr-local benchmark`) evaluates 3 models by default (`--max` or `--select` for more) using GSM8K, MMLU and IFEval benchmark subsets with official scoring methods, plus Badgr's sandboxed coding checks (downloads it offers are found on Hugging Face to suit your hardware), recommends one per task and makes a model-showdown card (hardware, category winners, every compared model). Open `benchmark-card.html` in the Badgr Local folder (`~/.badgr-local`) to save it as a PNG; nothing is uploaded.

## Web search: which provider answers, and where your search words go

Web search works with no setup and no permission step. Badgr Local tries these in order and moves to the next one when a search fails:

1. **Your own search engine on this computer.** On first launch Badgr Local installs a private SearXNG into its own folder (`<config>/searxng`), pinned to one verified commit, and runs it on a loopback port that only this computer can reach. On every later launch it checks that it is there and healthy, and installs it again if it was deleted or broken. It needs `git` and Python 3.10 or newer on the computer; without them it says what is missing and search uses the next option until you install them and start Badgr Local again. If you set your own SearXNG address in Settings, that address is used instead. Search words go to the engines SearXNG queries, from this computer. Set `BADGR_LOCAL_SEARXNG=off` to skip the install.
2. **Built-in search** (automatic). It reads DuckDuckGo's HTML results page (`https://html.duckduckgo.com/html/`) with no account and no API key, so search words go to DuckDuckGo from this computer.
3. **Jarvoss hosted search**, the last-resort backup. It is on by default and needs no approval: it is used only when local search fails. Search words and page addresses then go to Badgr. Turn it off in Settings (Hosted fallback) or on the Tools page and nothing is ever sent to it. Page reading is on by default too.

**Why this provider, and what is not settled.** DuckDuckGo's HTML page needs no key and is free, which is why it is the built-in tier. It is not an official API. It can change its markup, rate-limit, or refuse automated requests, and Badgr reports that as "built-in search … refused an automated request" instead of showing "ready". **Whether DuckDuckGo's terms permit this kind of automated use has not been verified** (its policy pages could not be read when this was written; other DuckDuckGo services list automated querying as prohibited). Until that is confirmed, treat built-in search as best effort, and prefer your own SearXNG or an approved Jarvoss backup if that matters to you.

To use a different source or turn built-in search off, set `BADGR_LOCAL_BUILTIN_SEARCH_URL` to another results page of the same shape, or to an empty value to disable it. The "Search is ready" line in the Playground and the `badgr local` start-up output show which provider is active, or the real reason none is.
