# Contributing to Badgr Local

Badgr Local is Apache-2.0. Bug fixes, new skills and better skills are welcome.

## Run it from source

```bash
git clone https://github.com/AiBadgr/badgr.git
cd badgr
npm install
cd packages/badgr-local
npm start            # control panel and local API on http://127.0.0.1:11435
npm test             # vitest
```

Needs Node 20.10 or newer. Ollama is optional; without it the built-in llama.cpp is used.

## Two ways to add a skill

### 1. A community extension (one file, no fork needed)

Start from [`examples/word-count.mjs`](examples/word-count.mjs). An extension is one self-contained `.mjs` file that
default-exports:

```js
export default {
  id: 'word_count',                       // unique, snake_case
  description: 'Count the words in a piece of text.',   // what the model reads to decide when to call it
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  permissions: [],                        // only from the list below; anything else is refused
  async execute(args, ctx) {              // ctx holds ONLY the services your permissions name
    return { ok: true, result: { words: 3 } };   // or { ok: false, error: { code, message } }
  },
};
```

Permissions: `network:http`, `hosted:mcp`, `files:read`, `files:write`, `code:run`, `process:local`, `db:read`,
`model:vision`, `system:read`. Declare the fewest you need. The user is shown each one and must grant it. The full
descriptions are in [`src/capabilities.js`](src/capabilities.js).

To try it: copy the file to `~/.badgr-local/extensions/`, turn on "Allow installed extensions" on the Skills page, restart,
then turn the skill on. Each call runs in a separate sandboxed child process.

**Platform note:** extensions are currently refused on macOS and Windows, because the sandbox needs Linux user namespaces
(see `docs/badgr-local.md`, "Community extensions"). Test yours on Linux. Do not add a dependency; an extension is one file.

Share an extension by opening a pull request that adds it under `examples/` with a short comment at the top saying what it
does and which permissions it needs and why.

### 2. A built-in skill, or an improvement to one

Built-in skills live in [`src/builtin/local/skills.js`](src/builtin/local/skills.js) (the `LOCAL_SKILLS` list) with their
helpers beside it (`calc.js`, `records.js`, `workspace.js`, `sandbox.js`, `sqliteQuery.js`). Web search and the page reader
are in `src/builtin/`.

Rules a built-in skill must keep:

- It works on this computer. It opens no network connection itself; reach for services only through `ctx`, which is filled
  from the permissions the user granted.
- Files are confined to the user's chosen folder. Use the workspace helpers; never build paths yourself.
- Return `{ ok: false, error: { code, message } }` with a message a model can act on (say what exists, what to try),
  rather than throwing.
- Add or update a test in `tests/` (see `tests/local-skills.test.js`, which drives skills through the real HTTP gateway).

## Pull requests

- Keep each PR to one change and say how you tested it. Run `npm test` in `packages/badgr-local` first.
- Do not include secrets, API keys or personal paths in code, tests or logs.
- For a security problem, do not post details in a public issue; open an issue asking for a private contact instead.

### How your change reaches the product

This repository is exported from Badgr's private monorepo, and the next export rebuilds these files from that source. A
maintainer therefore ports each accepted pull request into the private repo before merging it here, so it is not
overwritten. This can add a short delay between your PR being accepted and showing up as merged.

## License

By contributing you agree your work is released under the Apache License 2.0, the same as the rest of the package.
