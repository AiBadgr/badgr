# Badgr Local

A private control panel and OpenAI-compatible gateway for the Ollama models on your own computer.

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
