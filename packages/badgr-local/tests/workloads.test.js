/**
 * `connect` and `work`: a coding tool gets a key that can only reach models on this computer, and a job counts as done only
 * when tests or a schema say so. Real HTTP through Badgr Local in front of a FAKE Ollama; OpenCode is a fake script.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
import { toolsCli, parseToolArgs, MIN_TOOL_CONTEXT } from '../src/codingTools.js';
import { WORKLOADS, verifyOutput, invoiceProblem, runWorkloads, totals } from '../src/workloads.js';
import { LlamaCppRuntime } from '../src/llamacpp.js';
import { fileURLToPath } from 'node:url';
import { spawnFake } from './helpers/platform.js';
import { createSandbox } from '../src/builtin/local/sandbox.js';
import { emptyGrantsDir } from './helpers/configDir.js';

const [IMPLEMENT, TESTS, EXTRACT] = WORKLOADS;
const GOOD = {
  [IMPLEMENT.file]: "```python\nimport re\ndef word_count(text):\n    out = {}\n    for w in re.findall(r'[a-z0-9]+', text.lower()):\n        out[w] = out.get(w, 0) + 1\n    return out\n```",
  [TESTS.file]: 'from leap import is_leap_year\ndef test_years():\n    assert is_leap_year(2024)\n    assert not is_leap_year(2023)\n    assert not is_leap_year(1900)\n    assert is_leap_year(2000)\n',
  [EXTRACT.file]: JSON.stringify({ invoice_number: 'INV-2041', currency: 'USD', total: 117.5, items: [{ name: 'paper', quantity: 3, unit_price: 12.5 }, { name: 'toner', quantity: 2, unit_price: 40 }] }),
};
const answerFor = (prompt) => GOOD[prompt.includes('word_count') ? IMPLEMENT.file : prompt.includes('is_leap_year') ? TESTS.file : EXTRACT.file];
const machine = { hostname: 'box', platform: 'linux', release: '6', arch: 'x64', cpu: { model: 'cpu', cores: 4 }, memory: { totalBytes: 16e9, freeBytes: 8e9 }, gpus: [], accelerator: 'none' };
const sandbox = createSandbox();
const python = (await sandbox.available('python')).ok;

let ollama; let backup; let app; let base; let dir; let loaded; let context; let chats; let backupCalls; let reply;

const serve = (handler) => new Promise((resolve) => {
  const server = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { const [status, json] = handler(req.url, b ? JSON.parse(b) : null); res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); }); });
  server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
});
const mgmt = (p, { method = 'GET', body } = {}) => fetch(base + p, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }).then((r) => r.json());
const ask = (key, body, headers = {}) => fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify({ model: 'coder:1b', messages: [{ role: 'user', content: 'hi' }], ...body }) });
const newKey = async (localOnly) => (await mgmt('/api/clients', { method: 'POST', body: { label: 'App', localOnly } })).key;
const cli = async (command, args = [], extra = {}) => {
  const lines = [];
  const code = await toolsCli(command, [...args, '--port', new URL(base).port], { say: (l) => lines.push(l), sandbox, env: { BADGR_LOCAL_HOME: dir, ...extra.env } });
  return { code, out: lines.join('\n') };
};

beforeEach(async () => {
  loaded = 'coder:1b'; context = 32768; chats = []; backupCalls = 0;
  reply = (prompt) => answerFor(prompt);
  ollama = await serve((url, body) => {
    if (url === '/api/version') return [200, { version: '0.12' }];
    if (url === '/api/tags') return [200, { models: [{ name: 'coder:1b', size: 9e8, details: { quantization_level: 'Q4_K_M' } }] }];
    if (url === '/api/ps') return [200, { models: loaded ? [{ name: loaded, size: 1e9, context_length: context }] : [] }];
    if (url === '/v1/chat/completions') {
      chats.push(body);
      const content = reply(body.messages.at(-1).content);
      return content === null ? [500, { error: 'crash' }] : [200, { choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 40, completion_tokens: 60 } }];
    }
    return [200, {}];
  });
  backup = await serve(() => { backupCalls += 1; return [200, { choices: [{ message: { role: 'assistant', content: 'paid' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }]; });
  dir = emptyGrantsDir('badgr-local-work-');
  app = createLocalServer({ configDir: dir, ollama: new OllamaClient(ollama.url), detect: async () => machine });
  base = `http://127.0.0.1:${(await app.listen(0)).port}`;
});
afterEach(async () => { await app.close(); ollama.server.close(); backup.server.close(); });

describe('a local-only key never reaches anything paid or remote', () => {
  it('is not handed to an approved backup when the local model fails, and is refused backup, cloud and hosted routes', async () => {
    await mgmt('/api/settings', { method: 'PUT', body: { features: { cloudBackup: true }, fallback: { enabled: true, baseUrl: `${backup.url}/v1`, model: 'big', inputUsdPerMTok: 1, outputUsdPerMTok: 1, monthlyCapUsd: 5, maxOutputTokens: 100 } } });
    await mgmt('/api/backup-key', { method: 'PUT', body: { key: 'sk-test-backup-key' } });
    await mgmt('/api/fallback/approve', { method: 'POST' });
    const local = await newKey(true);
    reply = () => null;   // the local model fails
    expect((await ask(local)).status).toBe(500);
    for (const res of [await ask(local, { model: 'badgr-backup' }), await ask(local, { model: 'gpt-oss:120b-cloud' }), await ask(local, {}, { 'x-badgr-capabilities': 'on' }), await fetch(`${base}/v1/capabilities`, { headers: { authorization: `Bearer ${local}` } })]) {
      expect(res.status).toBe(403);
      expect((await res.json()).error.code).toBe('local_only');
    }
    expect(backupCalls).toBe(0);
    await ask(await newKey(false));   // an ordinary key keeps the backup the person approved
    expect(backupCalls).toBe(1);
  });
});

describe('connect', () => {
  it('writes an OpenCode configuration that can only use this computer, and replaces the earlier key', async () => {
    expect((await cli('connect', ['opencode'])).code).toBe(0);
    const file = path.join(dir, 'badgr-opencode.json');
    const first = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(first).toMatchObject({ share: 'disabled', enabled_providers: ['badgr'], model: 'badgr/coder:1b', small_model: 'badgr/coder:1b' });
    expect(first.provider.badgr.options.baseURL).toBe(`${base}/v1`);
    expect(first.provider.badgr.models['coder:1b'].limit.context).toBe(32768);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const again = await cli('connect', ['opencode']);
    expect(again.out).toContain("opencode --model 'badgr/coder:1b'".replaceAll("'", process.platform === 'win32' ? '"' : "'"));
    expect(again.out).toContain('has not been benchmarked');
    expect((await ask(first.provider.badgr.options.apiKey)).status).toBe(401);
    expect((await mgmt('/api/clients')).clients.filter((c) => c.localOnly)).toHaveLength(1);
  });

  it('says what the benchmark on this computer recommends for coding, and when nothing met the bar', async () => {
    const row = (model, passed) => ({ model, runtime: 'Ollama', status: 'complete', coding: { passed, total: 3 } });
    const save = (rows) => fs.writeFileSync(path.join(dir, 'benchmark.json'), JSON.stringify({ results: rows }));
    save([row('coder:1b', 1), row('better:2b', 3)]);
    expect((await cli('connect', ['cline'])).out).toContain('recommends better:2b for coding (3 of 3)');
    save([row('coder:1b', 0)]);
    expect((await cli('connect', ['cline'])).out).toContain('No model in your benchmark met the bar for coding');
    save([row('coder:1b', 3)]);
    expect((await cli('connect', ['cline'])).out).not.toContain('Note:');
  });

  it('prints the values Cline needs', async () => {
    const r = await cli('connect', ['cline']);
    expect(r.out).toMatch(/OpenAI Compatible[\s\S]*Base URL: +http:\/\/127\.0\.0\.1:\d+\/v1[\s\S]*API key: +bl_[\s\S]*Model ID: +coder:1b/);
  });

  it('explains instead of connecting when no model runs, the context is too small or the tool is unknown', async () => {
    context = 4096;
    const small = await cli('connect', ['opencode']);
    expect(small.code).toBe(1);
    expect(small.out).toContain(`at least ${MIN_TOOL_CONTEXT}`);
    loaded = null;
    expect((await cli('connect', ['opencode'])).out).toContain('No model is running');
    expect((await cli('connect', ['aider'])).out).toContain('not supported');
    expect(fs.existsSync(path.join(dir, 'badgr-opencode.json'))).toBe(false);
    expect(parseToolArgs('work', ['--watts'])).toEqual({ error: '--watts needs a number.' });
    await app.close();
    expect((await cli('connect', ['opencode'])).out).toContain('is not running');
  });
});

describe('the running model\'s own configuration', () => {
  it('refuses to set up a coding tool when the runtime does not report a context size, and never assumes one', async () => {
    context = undefined;
    const r = await cli('connect', ['opencode']);
    expect(r.code).toBe(1);
    expect(r.out).toContain('does not report the context size');
    expect(fs.existsSync(path.join(dir, 'badgr-opencode.json'))).toBe(false);
  });

  const onLlama = async (name, run) => {
    const at = path.join(dir, 'models', 'm'); fs.mkdirSync(at, { recursive: true });
    fs.writeFileSync(path.join(at, `${name}.gguf`), Buffer.alloc(1000));
    fs.writeFileSync(path.join(at, `${name}.json`), JSON.stringify({ name, file: `${name}.gguf`, quant: 'Q5_K_M', sizeBytes: 1000 }));
    const llama = new LlamaCppRuntime({ dir, binary: () => fileURLToPath(new URL('./helpers/fake-llama-server.mjs', import.meta.url)), spawnImpl: spawnFake, startTimeoutMs: 8000 });
    await app.close();
    app = createLocalServer({ configDir: dir, ollama: llama, detect: async () => machine, installRuntime: null });
    base = `http://127.0.0.1:${(await app.listen(0)).port}`;
    try { await llama.load(name); await run(llama); } finally { await llama.stop(); }
  };

  it('uses the context size and quantisation of the running llama.cpp model', () => onLlama('small-coder', async (llama) => {
    const started = (await llama.loadedModels())[0].contextLength;
    expect((await cli('connect', ['opencode'])).code).toBe(0);
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'badgr-opencode.json'), 'utf8'));
    expect(config.provider.badgr.models['small-coder'].limit.context).toBe(started);
    const overview = await mgmt('/api/overview');
    expect(overview.ollama.installed.find((m) => m.name === 'small-coder').quantization).toBe('Q5_K_M');
  }), 30000);

  it('trusts what llama-server says it is running over what it was started with', () => onLlama('clamped-coder', async () => {
    const r = await cli('connect', ['opencode']);
    expect(r.code).toBe(1);
    expect(r.out).toContain('context of 2048 tokens');
  }), 30000);
});

describe('verification', () => {
  it('checks extracted data against the schema and the source', () => {
    const good = JSON.parse(GOOD[EXTRACT.file]);
    expect(invoiceProblem(good)).toBeNull();
    expect(invoiceProblem({ ...good, total: '117.5' })).toContain('wrong type');
    expect(invoiceProblem({ ...good, note: 'x' })).toContain('keys');
    expect(invoiceProblem({ ...good, total: 100 })).toContain('do not match');
    expect(invoiceProblem(null)).toContain('not a JSON object');
    const items = (...list) => ({ ...good, items: list });
    const [paper, toner] = good.items;
    expect(invoiceProblem(items({ ...toner, name: ' Toner  Cartridges ' }, { ...paper, name: 'boxes of paper' }))).toBeNull();
    for (const wrong of [items({ ...paper, name: 'staples' }, toner), items({ ...paper, name: 'toner' }, { ...toner, name: 'paper' }), items(paper, paper), items(paper, toner, toner), items(paper), items({ ...paper, name: '' }, toner)]) {
      expect(invoiceProblem(wrong)).toContain('do not match');
    }
  });

  it.runIf(python)('passes working code and useful tests, and fails wrong code and tests that catch nothing', async () => {
    for (const w of WORKLOADS) expect((await verifyOutput(w, GOOD[w.file], sandbox)).status).toBe('passed');
    expect((await verifyOutput(IMPLEMENT, 'def word_count(t):\n    return {}', sandbox)).status).toBe('failed');
    expect((await verifyOutput(IMPLEMENT, 'I have written the function. All done!', sandbox)).status).toBe('failed');
    expect((await verifyOutput(TESTS, 'def test_one():\n    assert is_leap_year(2024)', sandbox)).detail).toContain('Only caught');
    expect((await verifyOutput(TESTS, 'print("tests pass")', sandbox)).status).toBe('failed');
  });

  it('never marks code as passed when it cannot be run safely', async () => {
    const none = { available: async () => ({ ok: false, reason: 'No isolation here.' }) };
    expect((await verifyOutput(IMPLEMENT, GOOD[IMPLEMENT.file], none)).status).toBe('not_verified');
  });

  it('reports unknown figures as unknown', () => {
    const rows = [{ status: 'passed', seconds: 3600, inputTokens: 1e6, outputTokens: null }];
    expect(totals(rows)).toMatchObject({ electricityEstimate: null, paidEquivalentUsdEstimate: null, outputTokens: null });
    expect(totals([{ ...rows[0], outputTokens: 1e6 }], { watts: 100, pricePerKwh: 0.3, paidInputUsdPerMTok: 3, paidOutputUsdPerMTok: 15 })).toMatchObject({ electricityEstimate: 0.03, paidEquivalentUsdEstimate: 18 });
  });
});

describe('work', () => {
  it.runIf(python)('runs and verifies the three jobs, reports usage and revokes its key', async () => {
    const r = await cli('work', ['--paid-input', '3', '--paid-output', '15']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('3 of 3 jobs verified');
    expect(r.out).toContain('120 input tokens, 180 output tokens');
    expect(r.out).toContain('Electricity (estimate from your figures): unknown');
    expect(r.out).toContain('$0.00306');
    expect((await mgmt('/api/clients')).clients).toHaveLength(0);
    const out = path.join(dir, 'workloads', fs.readdirSync(path.join(dir, 'workloads'))[0]);
    expect(JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'))).toMatchObject({ via: 'api', model: 'coder:1b', quantization: 'Q4_K_M', contextTokens: 32768 });
  });

  it.runIf(python && process.platform !== 'win32')('runs the jobs through OpenCode, restricted to the job folder, and checks the files it writes', async () => {
    const fake = path.join(dir, 'opencode-fake.cjs');
    fs.writeFileSync(fake, `#!/usr/bin/env node
const fs = require('fs'); const prompt = fs.readFileSync(0, 'utf8');
const c = JSON.parse(fs.readFileSync(process.env.OPENCODE_CONFIG, 'utf8'));
if (c.permission.bash !== 'deny' || c.permission.external_directory !== 'deny') process.exit(3);
if (process.env.PWD !== process.cwd() && fs.realpathSync(process.env.PWD) !== process.cwd()) process.exit(4);   // OpenCode works in PWD
// Isolation: none of the person's keys, settings, plugins or MCP servers may reach an unattended job.
if (!process.argv.includes('--pure') || process.env.OPENAI_API_KEY || process.env.GITHUB_TOKEN || process.env.OPENCODE_CONFIG_DIR) process.exit(5);
if (!process.env.HOME.includes('opencode-home') || !process.env.XDG_CONFIG_HOME.startsWith(process.env.HOME) || !process.env.XDG_DATA_HOME.startsWith(process.env.HOME)) process.exit(6);
if (process.env.HTTPS_PROXY !== 'http://127.0.0.1:9' || Object.keys(c.mcp).length || c.plugin.length) process.exit(7);
const good = ${JSON.stringify(GOOD)};
const file = /Save the result to the file (\\S+) /.exec(prompt)[1];
if (file !== 'invoice.json') fs.writeFileSync(file, good[file].replace(/\`\`\`(python)?/g, ''));
`, { mode: 0o755 });
    const r = await cli('work', ['--opencode'], { env: { BADGR_OPENCODE: fake, PATH: process.env.PATH, OPENAI_API_KEY: 'sk-personal', GITHUB_TOKEN: 'ghp-personal', OPENCODE_CONFIG_DIR: '/home/me/plugins' } });
    expect(r.out).toContain('2 of 3 jobs verified');
    expect(r.out).toContain('did not create invoice.json');
    expect(r.code).toBe(1);
    const run = path.join(dir, 'workloads', fs.readdirSync(path.join(dir, 'workloads'))[0]);
    expect(fs.existsSync(path.join(run, 'job-settings.json'))).toBe(false);   // the key does not stay on disk
    expect(fs.existsSync(path.join(run, 'opencode-home'))).toBe(false);
  });

  it('says how to install OpenCode when it is missing', async () => {
    const r = await cli('work', ['--opencode'], { env: { BADGR_OPENCODE: path.join(os.tmpdir(), 'no-such-opencode') } });
    expect(r.code).toBe(1);
    if (process.platform !== 'win32') expect(r.out).toContain('npm install -g opencode-ai');
  });

  it('keeps finished results when cancelled', async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-cancel-'));
    const abort = new AbortController();
    const report = await runWorkloads({
      dir: out, sandbox, signal: abort.signal, usage: async () => ({ inputTokens: 1, outputTokens: 1 }),
      generate: async (w) => { if (w.id === 'tests') abort.abort(); return answerFor(w.prompt); },
      items: [EXTRACT, TESTS, IMPLEMENT],
    });
    expect(report.cancelled).toBe(true);
    expect(report.results.map((x) => x.id)).toEqual(['extract']);
    expect(JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8')).results).toHaveLength(1);
  });
});

describe('the chosen task survives a restart', () => {
  it('is saved with the model that was loaded', async () => {
    await mgmt('/api/models/coder%3A1b/load', { method: 'POST', body: { task: 'coding' } });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'))).toMatchObject({ lastWorkingModel: 'coder:1b', lastWorkingTask: 'coding' });
  });
});
