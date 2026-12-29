// Manual browser check: opens the real four-page UI (Chat, Models, Skills, Settings) in Chromium against the real Badgr Local
// server and a FAKE Ollama, and asserts the flows that matter: streamed chat metrics, the model-aware skills line, manual model
// recovery after a failed setup, skill status and switches, and API key creation. Nothing here talks to a real model or the internet.
// Run: node tests/ui-smoke.mjs   (needs Playwright with a Chromium; set CHROMIUM_PATH if it is not the default)
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';

const { chromium } = createRequire(import.meta.url)('playwright');
const WEAK = 'hf.co/Qwen/Qwen2.5-3B-Instruct-GGUF:Q4_K_M';   // measured as unreliable at choosing tools (src/modelSupport.js)
const OTHER = 'unmeasured-model:3b';                                     // not measured: skills stay automatic
const fake = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const j = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/api/version') return j({ version: '0.5.1' });
    if (req.url === '/api/tags') return j({ models: [{ name: WEAK, size: 2e9, details: { quantization_level: 'Q4_K_M' } }, { name: OTHER, size: 2e9, details: {} }] });
    if (req.url === '/api/ps') return j({ models: [{ name: WEAK, size: 2e9 }] });
    if (req.url === '/v1/chat/completions') {
      const body = raw ? JSON.parse(raw) : {};
      if (!body.stream) return j({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 31 } });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (c, extra = {}) => `data: ${JSON.stringify({ choices: [{ delta: { content: c } }], ...extra })}\n\n`;
      let i = 0;
      const words = ['Hello ', 'from ', 'the ', 'streamed ', 'answer.'];
      const t = setInterval(() => {
        if (i < words.length) return res.write(chunk(words[i++]));
        clearInterval(t);
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 31 } })}\n\n`);
        res.end('data: [DONE]\n\n');
      }, 60);
      return;
    }
    j({}, 404);
  });
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const app = createLocalServer({ configDir: fs.mkdtempSync(path.join(os.tmpdir(), 'bl-ui-')), ollama: new OllamaClient(`http://127.0.0.1:${fake.address().port}`) });
const { port } = await app.listen(0);
const base = `http://127.0.0.1:${port}`;
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.goto(base);

  // Exactly three screens. AI API opens first: chat, the apps to connect, and everything else folded away.
  assert.deepEqual((await page.locator('nav button:visible').allInnerTexts()).map((t) => t.split('\n')[0]), ['AI API', 'Benchmark', 'Compute']);
  assert.equal(await page.locator('#tab-ai-api').getAttribute('aria-selected'), 'true');
  await page.locator('#connect-apps').waitFor();
  assert.deepEqual(await page.locator('#connect-apps button').allTextContents(), ['OpenCode', 'Cline', 'OpenClaw', 'Open WebUI', 'Your own app', 'Other apps']);
  assert.deepEqual(await page.locator('main details.section > summary').allTextContents(), ['Models', 'Tools', 'API keys and usage']);
  assert.equal(await page.locator('main details.section[open]').count(), 0);
  /** Leave AI API and come back, so it is drawn again; then open the named sections. */
  const ai = async (...open) => { await page.click('#tab-compute'); await page.click('#tab-ai-api'); for (const id of open) await page.click(`#sec-${id} > summary`); };
  assert.equal(await page.locator('#connect-guide').count(), 0);
  await page.click('#connect-open-webui');
  await page.locator('#guide-address').waitFor();
  assert.equal(await page.locator('#guide-address').innerText(), `${base}/v1`);
  assert.match(await page.locator('#connect-guide').innerText(), /Open WebUI as your chat interface[\s\S]*container or on another computer[\s\S]*has not tested Open WebUI/);
  assert.equal(await page.locator('#guide-key').count(), 0);                              // no key is shown until one is created
  await page.click('#guide-create-key');
  await page.locator('#guide-key').waitFor();
  const shownKey = await page.locator('#guide-key').innerText();
  assert.match(shownKey, /^bl_/);
  assert.match(await page.locator('#guide-key-warning').innerText(), /shown once and cannot be shown again/);
  assert.doesNotMatch(await page.locator('#connect-guide').innerText(), /null|undefined/);
  await page.click('#guide-done');
  await page.locator('#connect-guide').waitFor({ state: 'detached' });
  assert.equal(await page.locator('#guide-key').count(), 0);                              // gone after Done, never recoverable
  await page.locator('#skills-line').waitFor();
  assert.equal(await page.locator('#play-search, #play-research').count(), 0);
  assert.equal(await page.locator('#skills-line').innerText(), 'Tools: Off for this model');
  await page.selectOption('select[aria-label=Model]', OTHER);
  assert.equal(await page.locator('#skills-line').innerText(), 'Tools: Automatic');
  await page.selectOption('select[aria-label=Model]', WEAK);

  // Streamed answer: latency, first token and speed are shown from measurements.
  await page.fill('textarea[aria-label=Message]', 'Hello');
  await page.click('.send');
  await page.locator('.msg.bot .bubble', { hasText: 'Hello from the streamed answer.' }).waitFor();
  await page.locator('.msg.bot .meta', { hasText: /tok\/s/ }).waitFor();   // the figures arrive just after the last word
  const meta = await page.locator('.msg.bot .meta').innerText();
  assert.match(meta, /\d+\.\ds latency \| \d+\.\ds first token \| [\d.]+ tok\/s/);
  assert.match(await page.locator('#ai-status').innerText(), /Running locally[\s\S]*no API usage charges/);

  // Models: current model, downloaded models with their tool support.
  await page.click('#change-model');
  await page.locator('#current-model').waitFor();
  for (const id of ['#downloaded-models', '#recommended-models']) await page.locator(id).waitFor();
  assert.match(await page.locator('#downloaded-models').innerText(), /Not recommended[\s\S]*Unverified/);
  assert.match(await page.locator('#current-model').innerText(), /Speed: |tok\/s/);

  // Failed automatic setup: the user can still pick a model by hand (the overview is patched in the browser to show that state).
  let failed = true;
  await page.route('**/api/overview', async (route) => {
    const r = await route.fetch(); const o = await r.json();
    if (failed) { o.runtime.setup = { phase: 'failed', error: 'The download could not finish.', step: null, model: null }; o.runtime.apiReady = false; }
    await route.fulfill({ response: r, json: o });
  });
  await ai();
  await page.locator('#setup-manual').waitFor();
  await page.click('#setup-manual');
  await page.locator('#downloaded-models').waitFor();                     // model selection, not the failed screen again
  await page.locator('#setup-failed').waitFor();
  await page.locator('#recommended-models').waitFor();
  failed = false;
  await page.unroute('**/api/overview');

  // Chat when search cannot work: one calm line, Try again and Details; the provider errors and the privacy sentence are behind Details.
  const failing = { tiers: { searxng: { state: 'failed', reason: 'SearXNG could not be reached' }, builtin: { state: 'failed', reason: 'Built-in search could not be reached' }, hosted: { state: 'not_approved', reason: '' } }, health: { active: null }, hostedApproved: false, hostedOffered: true, line: { text: 'Search is not working: your private search engine: SearXNG could not be reached; built-in search: Built-in search could not be reached.', tone: 'warn', active: null, canApproveHosted: true } };
  await page.route('**/api/search/status', (route) => route.fulfill({ json: failing }));
  await ai();
  await page.locator('#skills-line').waitFor();
  assert.equal(await page.locator('#skill-search').count(), 0);                          // nothing about search until an answer needs it
  await page.route('**/api/playground', (route) => route.fulfill({ json: { reply: 'Here is what I know.', skills: [{ name: 'web_search', ok: false, error: 'SearXNG: connection refused' }], sources: [], model: 'x', perf: {} } }));
  await page.fill('textarea[aria-label=Message]', 'latest news'); await page.click('button.send');
  await page.locator('#skill-search').waitFor();
  await page.unroute('**/api/playground');
  assert.match(await page.locator('#skill-search').innerText(), /^Web search is unavailable\./);
  assert.equal(await page.locator('#skill-search-details').isVisible(), false);          // no provider errors or setup text in the conversation view
  assert.doesNotMatch(await page.locator('#skill-status').innerText(), /SearXNG|Jarvoss|Settings/);
  assert.equal(await page.locator('#skill-search-retry').count(), 1);
  assert.equal(await page.locator('#skill-search-online').count(), 0);                    // the fallback is on, so Chat never asks to turn it on
  await page.click('#skill-search-details-btn');
  assert.match(await page.locator('#skill-search-details').innerText(), /SearXNG could not be reached[\s\S]*online provider \(Jarvoss\)[\s\S]*stay on this computer/);
  await page.unroute('**/api/search/status');
  await page.click('#new-chat');

  // One answer whose search failed on every provider: one line, Try again and Details; the provider text stays hidden until Details is clicked.
  await page.route('**/api/playground', (route) => route.fulfill({ json: { reply: 'Here is what I know without searching.', skills: [{ name: 'web_search', ok: false, error: 'SearXNG: connection refused; built-in: timeout; Jarvoss: unreachable' }], sources: [], model: 'x', perf: {} } }));
  await page.fill('textarea[aria-label=Message]', 'latest news on tides'); await page.click('button.send');
  await page.locator('.answer-search-failed').waitFor();
  assert.match(await page.locator('.answer-search-failed').first().innerText(), /I couldn.t search the web right now\./);
  assert.equal(await page.locator('.answer-search-details').first().isVisible(), false);
  assert.doesNotMatch(await page.locator('#chat-log, .msg.bot').first().innerText(), /SearXNG|Jarvoss|connection refused/);
  await page.click('.answer-search-details-btn');
  assert.match(await page.locator('.answer-search-details').first().innerText(), /connection refused[\s\S]*stay on this computer/);
  await page.unroute('**/api/playground');

  // First-run ready screen: shown once after this browser watched setup, with the privacy line and Open Chat.
  // Each case changes what the server reports; the "Skills" line must follow the real state, never a green tick for unchecked or unavailable skills.
  const ready = { level: 'verified', allReady: false, speechOn: true, image: false };
  await page.route('**/api/overview', async (route) => { const r = await route.fetch(); const o = await r.json(); o.runtime.apiReady = true; o.runtime.setup = { ...(o.runtime.setup || {}), phase: 'ready' };
    o.ollama.loaded = [{ name: 'tiny:1b' }]; o.ollama.installed = [{ name: 'other:7b', toolSupport: { level: 'verified' } }, { name: 'tiny:1b', toolSupport: { level: ready.level } }]; await route.fulfill({ response: r, json: o }); });
  await page.route('**/api/capabilities', async (route) => { const r = await route.fetch(); const j = await r.json();
    j.capabilities = j.capabilities.filter((c) => c.id !== 'describe_image' && (ready.speechOn || c.id !== 'speech_to_text')).map((c) => ({ ...c, ready: ready.allReady && c.ready === false ? true : c.ready }));
    if (ready.image) j.capabilities.push({ id: 'describe_image', title: 'Image description', enabled: true, source: 'builtin', permissions: [] });
    await route.fulfill({ response: r, json: j }); });
  async function readyScreen() { await page.evaluate(() => localStorage.setItem('badgr-setup-pending', '1')); await ai(); await page.locator('#setup-ready').waitFor(); return page.locator('#ready-steps').innerText(); }
  let t = await readyScreen();
  assert.match(await page.locator('#ready-privacy').innerText(), /Your AI runs locally\. Web searches use an internet service\. You can change this in Settings\./);
  assert.match(t, /Checked your computer[\s\S]*Started your local model/);
  assert.match(t, /Some tools need setup: [\s\S]*The others are ready/);          // a missing speech engine: never a green "Tools are ready"
  assert.doesNotMatch(t, /\u2713 Tools are ready/);
  ready.level = 'not_recommended'; t = await readyScreen();                         // the LOADED model (found by name) cannot use skills automatically
  assert.match(t, /Tools are off for this model/); assert.doesNotMatch(t, /\u2713 Tools/);
  ready.level = 'unverified'; ready.allReady = true; t = await readyScreen();       // everything checked, model not verified: ready, with the caveat
  assert.match(t, /\u2713 Tools are ready\. This model has not been verified/);
  ready.level = 'verified'; t = await readyScreen();                                // everything checked and verified: plain ready
  assert.match(t, /\u2713 Tools are ready/); assert.doesNotMatch(t, /not been verified|need setup|Not checked/);
  ready.image = true; t = await readyScreen();                                      // an enabled skill the server cannot check yet is said, not ticked
  assert.match(t, /Not checked yet: Image understanding/); assert.doesNotMatch(t, /\u2713 (Core )?Tools are ready/);
  ready.image = false;
  await page.click('#open-chat');
  await page.locator('#setup-ready').waitFor({ state: 'detached' });
  await page.unroute('**/api/overview'); await page.unroute('**/api/capabilities');

  // Skills: switches and statuses are real; no text box until Advanced settings is opened.
  await page.route('**/api/search/status', (route) => route.abort());
  await ai('tools');
  await page.locator('#group-web-search').waitFor();
  assert.match(await page.locator('#group-web-search').innerText(), /Unavailable/);   // the health check could not be read: not "Ready"
  assert.doesNotMatch(await page.locator('#group-web-search').innerText(), /Ready/);
  assert.match(await page.locator('#group-speech').innerText(), /Needs setup/);          // no Whisper or voice here: never "Ready" just because the switch is on
  await page.click('#why-btn-speech');
  assert.match(await page.locator('#why-speech').innerText(), /whisper\.cpp/);          // clicking explains the real limitation
  assert.match(await page.locator('#group-calculator').innerText(), /Ready/);
  assert.equal(await page.locator('#sec-tools input[type=text]:visible').count(), 0);
  await page.click('#skills-advanced summary');
  assert.ok(await page.locator('#sec-tools input[type=text]:visible').count() > 0);
  await page.click('#skill-row-web_search label.sw');
  await page.waitForFunction(() => document.getElementById('skill-web_search').checked === false);
  assert.equal((await (await fetch(`${base}/api/capabilities`, { headers: { 'x-badgr-local': '1' } })).json()).capabilities.find((c) => c.id === 'web_search').enabled, false);   // the switch changed the real setting
  await page.unroute('**/api/search/status');

  // AI API: create an API key, use it, and see the request under Usage.
  await ai('api');
  await page.fill('input[aria-label="Client name"]', 'OpenClaw');
  await page.click('text=Create key');
  const key = await page.locator('#new-key pre').innerText();
  assert.match(key, /^bl_/);
  await page.getByRole('cell', { name: 'OpenClaw' }).first().waitFor();
  const used = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: WEAK, messages: [{ role: 'user', content: 'hi' }] }) });
  assert.equal(used.status, 200);
  await ai('api');
  await page.getByText('Recent requests').waitFor();
  await page.click('#open-settings');
  await page.locator('#runtime-permissions').waitFor();
  await page.locator('#runtime-settings').waitFor();                        // one dialog: no second Settings layer
  assert.deepEqual(errors, []);
  console.log('ui-smoke: PASS');
} finally {
  await browser.close();
  await app.close();
  fake.close();
}
