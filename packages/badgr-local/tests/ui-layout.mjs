// Manual browser check: every Badgr Local page and main state at phone, tablet and desktop widths, against the real server
// and a FAKE runtime. Fails on a page that scrolls sideways, a control cut off at the edge, or a page error.
// Run: node tests/ui-layout.mjs [screenshot-directory]
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createLocalServer } from '../src/server.js';
import { fileURLToPath } from 'node:url';
import { OllamaClient } from '../src/ollama.js';
import { LlamaCppRuntime } from '../src/llamacpp.js';
import { SUBSET } from '../src/eval/evals.js';
import { spawnFake } from './helpers/platform.js';
import { fakeHub, entry } from './helpers/fake-hub.js';
const { chromium } = createRequire(import.meta.url)('playwright');

const shots = process.argv[2];
if (shots) fs.mkdirSync(shots, { recursive: true });
const WIDTHS = { phone: 360, tablet: 768, desktop: 1280 };
// Real Hugging Face names are long and have no spaces: the case that pushes a table off a phone.
const LONG = 'hf.co/bartowski/Qwen2.5-Coder-14B-Instruct-abliterated-GGUF:Q4_K_M';
let models = [LONG, 'qwen2.5:7b'], running = true;
const fake = http.createServer((req, res) => {
  const j = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (req.url === '/api/version') return j({ version: '0.5.1' });
  if (req.url === '/api/tags') return j({ models: models.map((name) => ({ name, size: 4.7e9, details: { quantization_level: 'Q4_K_M' } })) });
  if (req.url === '/api/ps') return j({ models: running && models.length ? [{ name: models[0], size: 4.7e9 }] : [] });
  if (req.url === '/v1/chat/completions') return j({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 3 } });
  j({}, 404);
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const machine = { hostname: 'workstation-with-a-long-name', platform: 'linux', release: '6.8.0-generic', arch: 'x64', cpu: { model: 'AMD Ryzen 9 7950X 16-Core Processor', cores: 32 }, memory: { totalBytes: 64e9, freeBytes: 20e9, availableBytes: 40e9 }, gpus: [{ name: 'NVIDIA GeForce RTX 4090', memoryTotalMb: 24564, memoryUsedMb: 6246, utilizationPercent: 30, temperatureC: 55 }], accelerator: 'nvidia', disk: { freeBytes: 5e11 } };

let deviceCalls = 0;
async function start(features) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-layout-'));
  fs.writeFileSync(path.join(dir, 'capabilities.json'), '{}');
  const app = createLocalServer({ configDir: dir, ollama: new OllamaClient(`http://127.0.0.1:${fake.address().port}`), detect: async () => machine, registryFetch: async () => Response.json({ siblings: [] }),
    devices: async () => { deviceCalls += 1; const d = (nodeId, name, online) => ({ nodeId, name, gpu: 'NVIDIA GeForce RTX 4090', gpuCount: 1, online, visibility: 'private' });
      return { ok: true, devices: [d('node_aaa', 'GPU server with a rather long name', true), d('node_bbb', 'my gpu; rm -rf ~ $(whoami) `id`', true), d('node_ccc', 'twin', true), d('node_ddd', 'twin', false), d('node_x; reboot', 'bad id', true)] }; } });
  const base = `http://127.0.0.1:${(await app.listen(0)).port}`;
  const call = (p, method, body) => fetch(base + p, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const key = (await (await call('/api/clients', 'POST', { label: 'A client with a rather long descriptive name' })).json()).key;
  await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: LONG, messages: [{ role: 'user', content: 'hi' }] }) });
  if (features) assert.equal((await call('/api/settings', 'PUT', { features })).status, 200);
  return { app, base };
}

const result = (model, score) => ({ model, runtime: 'llama.cpp', status: 'complete', quantization: 'Q4_K_M', contextTokens: 8192, estimatedBytes: 6e9, peakRamBytes: 2e9, peakVramBytes: 7e9, tokensPerSecond: 41.2, promptTokensPerSecond: 900, firstResponseMs: 310, correctPerMinute: 12.5, coding: { passed: 3, total: 3 }, reasoning: { passed: score, total: 10 }, general: { passed: score, total: 10 }, configurations: [{ contextTokens: 32768, kvCache: 'q8_0', gpuLayers: null, status: 'measured', tokensPerSecond: 39, ttftMs: 400, correct: 3, of: 3, recalled: true }] });
const plan = { models: [{ model: LONG, fit: 'fits', quantization: 'Q4_K_M', estimatedBytes: 6e9, installed: false, sizeBytes: 4.7e9 }], downloadBytes: 4.7e9, neededBytes: 5e9, freeBytes: 5e11, minutes: 12, downloads: 1, installed: 0, fullyTested: 1 };
const BENCH = {
  'benchmark-plan': { status: 'running', stage: 'approve', plan, question: { id: 1, text: 'Continue?' }, results: [], machine },
  'benchmark-running': { status: 'running', stage: 'test', plan, progress: { percent: 40, eta: '6 min', current: { model: LONG, runtime: 'llama.cpp', doing: 'Testing' } }, results: [], log: ['loading ' + LONG], machine },
  'benchmark-results': { status: 'done', stage: 'results', plan, results: [result(LONG, 8), result('qwen2.5:7b', 6)], winners: { coding: { model: LONG, runtime: 'llama.cpp', correct: 3, of: 3 }, reasoning: { model: LONG, runtime: 'llama.cpp', correct: 8, of: 10 } }, runtime: 'llama.cpp', machine },
  'benchmark-error': { status: 'error', error: 'The model could not be started: ' + LONG, results: [], machine },
};

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const problems = [];
async function check(page, errors, name, width) {
  await page.waitForTimeout(500);
  const found = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth, out = [];
    const extra = document.documentElement.scrollWidth - vw;
    if (extra > 1) out.push(`page scrolls sideways by ${extra}px`);
    for (const el of document.querySelectorAll('button, a[href], input, select, textarea')) {
      const r = el.getBoundingClientRect(); if (!r.width) continue;
      let box = el.parentElement, scrolls = false;
      while (box && box !== document.body) { if (/auto|scroll/.test(getComputedStyle(box).overflowX)) scrolls = true; box = box.parentElement; }
      if (!scrolls && (r.right > vw + 1 || r.left < -1)) out.push(`control off screen: ${el.id || el.textContent.trim().slice(0, 30) || el.tagName}`);
      if (el.tagName === 'BUTTON' && !el.textContent.trim() && !el.getAttribute('aria-label') && !el.title) out.push(`button with no label: ${el.outerHTML.slice(0, 80)}`);
    }
    return out;
  });
  for (const f of [...found, ...errors.splice(0)]) problems.push(`${name} @${width}: ${f}`);
  if (shots) await page.screenshot({ path: path.join(shots, `${name}-${width}.png`), fullPage: true });
}
async function open(width) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('page error: ' + e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push('console: ' + m.text()));
  return { page, errors };
}
const go = async (page, base, hash) => { await page.goto(`${base}/#${hash}`); await page.reload(); await page.waitForSelector('main .slot > *'); };
/** Open the API keys and hardware sections, which have no address of their own. */
const expand = async (page, name) => { const id = { performance: '#sec-performance', compute: '#sec-hardware' }[name]; if (id && await page.locator(id).count()) await page.click(id + ' > summary'); };

/** Three screens, no secondary navigation, every old address opens the right screen and section, and failures recover. */
async function actions(page, base, errors, width) {
  const state = () => page.evaluate(() => [[...document.querySelectorAll('nav button[aria-selected="true"]')].map((b) => b.id.slice(4)).join(), [...document.querySelectorAll('main details.section[open]')].map((d) => d.id.slice(4)).join(), document.getElementById('settings-dialog').open ? 'settings' : ''].filter(Boolean).join(' '));
  const at = async (expected, what) => { await page.waitForSelector('main .slot > *'); await page.waitForTimeout(150); const got = await state(); if (got !== expected) problems.push(`${what} @${width}: shows "${got}", expected "${expected}"`); };
  for (const [hash, expected] of [['', 'ai-api'], ['overview', 'ai-api'], ['ai-api/playground', 'ai-api'], ['ai-api/connect', 'ai-api'], ['ai-api/capabilities', 'ai-api tools'], ['workloads/models', 'ai-api models'], ['workloads/requests', 'ai-api api'],
    ['benchmark', 'benchmark'], ['compute/computer', 'compute'], ['settings', 'ai-api settings'], ['settings/advanced', 'ai-api settings']]) { await go(page, base, hash); await at(expected, '#' + hash); }
  await go(page, base, '');
  if (await page.locator('nav button:visible').count() !== 3 || await page.locator('#subnav').count()) problems.push(`navigation @${width}: not exactly three screens`);
  await page.click('#tab-compute'); await at('compute', 'Compute tab');
  await page.click('#open-settings'); await at('compute settings', 'settings icon'); await page.click('#settings-close'); await at('compute', 'settings close');
  await page.click('#home'); await at('ai-api', 'Badgr name');
  await page.click('#hdr-status'); await at('compute', 'header status');
  await go(page, base, '');
  for (const app of ['open-webui', 'openclaw', 'opencode', 'cline', 'api', 'other']) {
    await page.click('#connect-' + app); await page.waitForSelector('#connect-guide'); await page.click('#guide-done'); await page.waitForSelector('#connect-guide', { state: 'detached' });
  }
  await page.click('#change-model'); await at('ai-api models', 'Change model');
  await page.route('**/api/overview', (r) => r.fulfill({ status: 500, json: { error: 'unavailable' } }));
  await go(page, base, ''); await page.waitForSelector('#sec-chat .load-retry');
  if (await page.locator('nav button:visible').count() !== 3) problems.push(`failed load @${width}: a screen is hidden`);
  if (await page.locator('.load-retry').count() !== 1) problems.push(`failed load @${width}: the failure is not shown exactly once`);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.click('#sec-chat .load-retry'); await page.waitForSelector('#sec-chat textarea');
  errors.length = 0;
}

/** The reviewed defects: a slow reply, live readings, and addresses of sections that are switched off. */
async function regressions(page, base, errors, width) {
  // A benchmark reply slower than the 1.5s poll must still be shown.
  await page.route('**/api/benchmark', async (r) => { await new Promise((ok) => setTimeout(ok, 2200)); await r.continue().catch(() => {}); });
  await page.goto(`${base}/#benchmark`); await page.reload();
  await page.waitForSelector('#bench-start', { timeout: 8000 }).catch(() => problems.push(`slow benchmark reply @${width}: never shown`));
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  // Detailed readings refresh while open.
  let speed = 10;
  await page.route('**/api/monitor', (r) => r.fulfill({ json: { model: 'qwen2.5:7b', bottleneck: 'No bottleneck seen.', generationTokensPerSecond: speed++, gpu: 'GPU', gpuPercent: 30 } }));
  await go(page, base, 'compute'); await page.click('#sec-performance > summary'); await page.waitForSelector('#monitor');
  const first = await page.locator('#monitor').innerText();
  await page.waitForTimeout(4600);
  if (await page.locator('#monitor').innerText() === first) problems.push(`live performance @${width}: not refreshed`);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  // First launch: the download starts only after the button.
  let asked = 0;
  await page.route('**/api/overview', async (route) => { const r = await route.fetch(); const o = await r.json(); o.runtime.setup = { phase: 'approval', model: 'qwen2.5:7b', sizeBytes: 4.7e9 }; o.runtime.apiReady = false; await route.fulfill({ response: r, json: o }); });
  await page.route('**/api/setup/auto', (r) => { asked += 1; return r.fulfill({ status: 202, json: { ok: true } }); });
  await go(page, base, ''); await page.waitForSelector('#setup-download');
  if (asked) problems.push(`first launch @${width}: downloaded without asking`);
  await page.click('#setup-download'); await page.waitForTimeout(300);
  if (asked !== 1) problems.push(`first launch @${width}: approval not sent`);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  errors.length = 0;
}
/** Private compute: listed only when asked, commands keep --target, and connecting never leads to the earning page. */
async function devicesJourney(page, base, width) {
  const before = deviceCalls;
  await go(page, base, 'compute'); await page.waitForSelector('#show-devices');
  if (deviceCalls !== before) problems.push(`devices @${width}: asked before the button was pressed`);
  await page.click('#connect-device > summary');
  const connect = await page.locator('#connect-device').innerText();
  if (!/badgr connect private/.test(connect) || await page.locator('#connect-device a').count()) problems.push(`devices @${width}: private connect is wrong`);
  await page.click('#use-run > summary'); await page.click('#use-serve > summary');
  const commands = () => page.locator('#use-compute .cmd code').allTextContents();
  const exactly = (id) => [`badgr run . --cmd "python train.py" --target ${id} --max-cost 5`, `badgr serve Qwen/Qwen2.5-7B-Instruct --target ${id} --max-cost 5`];
  if (String(await commands()) !== String(exactly('node_YOUR_NODE_ID'))) problems.push(`devices @${width}: wrong commands before listing: ${await commands()}`);
  await page.click('#show-devices'); await page.waitForSelector('#use-device');
  if (await page.locator('#use-device option').count() !== 4) problems.push(`devices @${width}: a device with an unsafe ID is offered`);
  // Names with spaces, shell characters or a twin: the command carries only the chosen node ID.
  for (const id of ['node_aaa', 'node_bbb', 'node_ddd', 'node_ccc']) {
    await page.selectOption('#use-device', id);
    await page.waitForFunction((want) => document.querySelector('#use-run code')?.textContent.includes(`--target ${want} `), id, { timeout: 4000 }).catch(() => {});
    if (String(await commands()) !== String(exactly(id))) problems.push(`devices @${width}: ${id} gives ${await commands()}`);
  }
  await check(page, [], 'devices-listed', width);
  await page.click('#use-connect-app');
  await page.waitForSelector('#tab-ai-api[aria-selected="true"]', { timeout: 4000 }).catch(() => problems.push(`devices @${width}: Connect an app did not open AI API`));
}
/** Compute switched off: its old addresses say so and raise no error. */
async function computeOff() {
  const { app, base } = await start({ hardwareInfo: false, cloudBackup: true, byoGpu: true });
  const { page, errors } = await open(1280);
  for (const hash of ['compute', 'compute/gpu', 'compute/backup']) {
    await go(page, base, hash);
    await page.waitForSelector('#feature-off', { timeout: 4000 }).catch(() => problems.push(`#${hash} with Compute off: no explanation`));
    for (const e of errors.splice(0)) problems.push(`#${hash} with Compute off: ${e}`);
  }
  await page.close(); await app.close();
}
/** Benchmark from start to finish with the real engine, a fake llama-server and a fake Hugging Face. */
async function journey() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-journey-'));
  fs.writeFileSync(path.join(dir, 'capabilities.json'), '{}');
  const d = path.join(dir, 'models', 'm'); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'mine.gguf'), Buffer.alloc(1000));
  fs.writeFileSync(path.join(d, 'mine.json'), JSON.stringify({ name: 'mine', file: 'mine.gguf', quant: 'Q4_K_M', sizeBytes: 1000 }));
  const bin = fileURLToPath(new URL('./helpers/fake-llama-server.mjs', import.meta.url));
  const small = { platform: 'linux', arch: 'x64', cpu: { model: 'cpu', cores: 16 }, memory: { totalBytes: 32e9, freeBytes: 20e9, availableBytes: 20e9 }, gpus: [], accelerator: 'none' };
  const llama = () => new LlamaCppRuntime({ dir, binary: () => bin, spawnImpl: spawnFake, startTimeoutMs: 8000 });
  let release, hold = new Promise((ok) => { release = ok; });
  const app = createLocalServer({ configDir: dir, detect: async () => small, ollama: llama(), benchmarkRunDeps: async ({ configDir, signal, port }) => ({
    configDir, ollama: null, signal, llama: llama(), detect: async () => small, gatewayBase: `http://127.0.0.1:${port}`,
    fetchImpl: fakeHub([entry('lab/a-2B-GGUF', 2), entry('other/b-3B-GGUF', 3)]), sandbox: { available: async () => ({ ok: true }) },
    runCheck: async () => ({ status: 'passed', passed: 3, total: 3 }),
    scorer: { available: async () => ({ ok: true }), score: async (answers) => Object.fromEntries(Object.entries(answers).map(([id, t]) => [id, t === 'right'])) },
    askImpl: async ({ body }) => {
      await hold;
      const item = SUBSET.items.find((i) => i.request.messages === body.messages);
      if (!item && body.messages[0].content.includes('access code')) return { text: '7319', ttftMs: 100, outputTokens: 4, decodeMs: 100 };
      return { text: item && Number(item.id.split('-')[1]) < 8 ? 'right' : 'wrong', ttftMs: 100, outputTokens: 11, decodeMs: 1000 };
    } }) });
  const base = `http://127.0.0.1:${(await app.listen(0)).port}`;
  const { page, errors } = await open(1280);
  const step = async (what, fn) => { try { await fn(); } catch (e) { throw new Error(`benchmark journey, ${what}: ${e.message.split('\n')[0]}`); } };
  const run = async () => { await page.click('#bench-max-3'); await page.click('#bench-run'); await page.waitForSelector('#bench-plan, #bench-question, #bench-live, #bench-progress', { timeout: 20000 }); };
  const approve = async () => { for (let i = 0; i < 6; i += 1) { if (await page.locator('#bench-cancel').count() && !(await page.locator('#bench-yes, #bench-question').count())) return; const yes = page.locator('#bench-yes, #bench-question button.act:not(.quiet)').first(); if (await yes.count()) await yes.click(); await page.waitForTimeout(1800); } };
  try {
    await page.goto(`${base}/#benchmark`); await page.waitForSelector('#bench-start');
    await step('plan shown before anything runs', async () => { await run(); await page.waitForSelector('#bench-yes'); if (!/Nothing has been downloaded yet/.test(await page.locator('#bench-plan').innerText())) throw new Error('no download approval'); });
    await step('approval and progress', async () => { await approve(); await page.waitForSelector('#bench-cancel', { timeout: 20000 }); });
    await check(page, errors, 'journey-progress', 1280);
    await step('cancellation', async () => { await page.click('#bench-cancel'); release(); await page.waitForSelector('#bench-cancelled, #bench-results', { timeout: 30000 }); });
    hold = Promise.resolve();
    await step('a full run', async () => {
      if (await page.locator('#bench-again').count()) await page.click('#bench-again');
      await run();
      for (let i = 0; i < 60 && !(await page.locator('#bench-winners').count()); i += 1) { const yes = page.locator('#bench-yes, #bench-question button.act:not(.quiet)').first(); if (await yes.count()) await yes.click().catch(() => {}); await page.waitForTimeout(1000); }
      await page.waitForSelector('#bench-winners', { timeout: 30000 });
    });
    if (await page.locator('#bench-start').count()) problems.push('benchmark journey: the set-up form is still there after finishing');
    await page.click('#bench-share-menu > summary'); await check(page, errors, 'journey-results', 1280);
    await step('run another and back', async () => { await page.click('#bench-again'); await page.waitForSelector('#bench-start'); await page.click('#bench-back'); await page.waitForSelector('#bench-winners'); });
    await step('applying the winner', async () => { await page.locator('[id^="bench-use-"]').first().click(); await page.waitForSelector('#tab-ai-api[aria-selected="true"]', { timeout: 30000 }); await page.waitForSelector('#sec-chat textarea', { timeout: 20000 }); });
  } catch (e) { problems.push(e.message); if (shots) await page.screenshot({ path: path.join(shots, 'journey-failed.png'), fullPage: true }); }
  release();
  await page.close(); await app.close();
}

const PAGES = { 'ai-api': '', models: 'workloads/models', tools: 'ai-api/capabilities', api: 'workloads/requests', benchmark: 'benchmark', performance: 'compute', compute: 'compute', settings: 'settings' };
const ALL_ON = { cloudBackup: true, byoGpu: true };
const OFF = { aiApi: false, skills: false, requestMonitoring: false, playground: false, hfDiscovery: false };
for (const [variant, features, pages] of [['default', null, PAGES], ['cloud-on', ALL_ON, { 'cloud-backup': 'compute/backup', gpu: 'compute/gpu', settings: 'settings' }], ['features-off', OFF, PAGES]]) {
  const { app, base } = await start(features);
  for (const width of Object.values(WIDTHS)) {
    const { page, errors } = await open(width);
    for (const [name, hash] of Object.entries(pages)) { await go(page, base, hash); await expand(page, name); await check(page, errors, `${variant}-${name}`, width); }
    if (variant === 'default') {
      await go(page, base, '');
      await page.click('#connect-open-webui'); await page.waitForSelector('#connect-guide'); await check(page, errors, 'connect-guide', width);
      await go(page, base, 'workloads/models');
      await page.click('#browse-models'); await page.click('#downloaded-models button:has-text("Manage")'); await check(page, errors, 'models-expanded', width);
      await go(page, base, 'ai-api/capabilities');
      await page.click('#skills-advanced summary'); await check(page, errors, 'tools-advanced', width);
      models = []; running = false;
      await go(page, base, ''); await check(page, errors, 'no-model', width);
      models = [LONG, 'qwen2.5:7b'];
      await go(page, base, ''); await check(page, errors, 'model-stopped', width);
      running = true;
      for (const [state, body] of Object.entries(BENCH)) {
        await page.route('**/api/benchmark', (r) => r.fulfill({ json: body }));
        await go(page, base, 'benchmark'); await check(page, errors, state, width);
        await page.unroute('**/api/benchmark');
      }
      for (const [state, setup] of [['setup-approval', { phase: 'approval', model: LONG, sizeBytes: 4.7e9 }], ['setup-downloading', { phase: 'downloading', model: LONG, sizeBytes: 4.7e9, allowanceBytes: 1e10 }], ['setup-failed', { phase: 'failed', error: 'The download of ' + LONG + ' could not finish.' }]]) {
        await page.route('**/api/overview', async (route) => { const r = await route.fetch(); const o = await r.json(); o.runtime.setup = setup; o.runtime.apiReady = false; await route.fulfill({ response: r, json: o }); });
        await go(page, base, ''); await check(page, errors, state, width);
        await page.unrouteAll({ behavior: 'ignoreErrors' });
      }
      await page.route('**/api/overview', (r) => r.fulfill({ status: 500, json: { error: 'Badgr Local could not read this computer.' } }));
      await go(page, base, ''); await page.waitForSelector('.load-retry'); errors.length = 0; await check(page, errors, 'load-error', width);
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    }
    if (variant === 'default') { await actions(page, base, errors, width); await devicesJourney(page, base, width); await regressions(page, base, errors, width); }
    await page.close();
  }
  await app.close();
}
await computeOff();
await journey();
await browser.close(); fake.close();
console.log(problems.length ? [...new Set(problems)].join('\n') : 'ui-layout: PASS');
process.exit(problems.length ? 1 : 0);
