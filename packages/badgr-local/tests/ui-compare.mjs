// Manual browser check: "Try another setup" and "Share result" in real Chromium against the real Badgr Local server and a FAKE
// runtime that can load a second model. The first model is slow, the second is faster, so the comparison picks the second.
// Run: node tests/ui-compare.mjs [screenshot.png]
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
const { chromium } = createRequire(import.meta.url)('playwright');

let current = 'qwen:3b'; const pulled = []; const GAP = { 'qwen:3b': 250, 'qwen:7b': 20 };
const CHAT = { 'plus 25': '42', France: 'Paris', stone: 'enots' };
const fake = http.createServer((req, res) => {
  let raw = ''; req.on('data', (c) => (raw += c)); req.on('end', () => {
    const j = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/api/version') return j({ version: '0.5.1' });
    if (req.url === '/api/tags') return j({ models: [{ name: 'qwen:3b', size: 2e9, details: { quantization_level: 'Q4_K_M' } }, { name: 'hf.co/x/Other-7B-GGUF:Q4_K_M', size: 4e9, details: { quantization_level: 'Q4_K_M' } }] });
    if (req.url === '/api/ps') return j({ models: [{ name: current, size: 2e9 }] });
    if (req.url === '/api/pull') { pulled.push(JSON.parse(raw).model); return j({ status: 'success' }); }
    if (req.url === '/api/generate') { const b = JSON.parse(raw); if (b.keep_alive !== 0) current = b.model; return j({ done: true }); }
    if (req.url === '/v1/models') return j({ object: 'list', data: [{ id: current }] });
    if (req.url === '/v1/chat/completions') {
      const b = JSON.parse(raw || '{}'); const p = b.messages?.[0]?.content ?? '';
      const text = Object.entries(CHAT).find(([k]) => p.includes(k))?.[1] ?? 'ok';
      if (b.stream === false) return j({ choices: [{ message: { role: 'assistant', content: text } }], usage: { prompt_tokens: 9, completion_tokens: 3 } });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
      return setTimeout(() => { res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 25 } })}\n\ndata: [DONE]\n\n`); res.end(); }, GAP[current] ?? 50);
    }
    j({}, 404);
  });
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const machine = { hostname: 'secret-host', platform: 'linux', release: '6', arch: 'x64', cpu: { model: 'cpu', cores: 8 }, memory: { totalBytes: 16 * 1024 ** 3, freeBytes: 4e9, availableBytes: 10 * 1024 ** 3 }, gpus: [{ name: 'RTX 3060 Ti', memoryTotalMb: 8192, memoryUsedMb: 1000 }], accelerator: 'cuda' };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-compare-'));
const app = createLocalServer({ configDir: dir, ollama: new OllamaClient(`http://127.0.0.1:${fake.address().port}`), detect: async () => machine,
  registryFetch: async () => Response.json({ siblings: [{ rfilename: 'm-Q4_K_M.gguf', size: 4e9 }] }), recommendCandidates: [{ repo: 'x/Other-7B-GGUF', title: 'Other 7B', params: 7 }] });
const base = `http://127.0.0.1:${(await app.listen(0)).port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 1100, height: 1500 }, acceptDownloads: true });
const page = await ctx.newPage();
const errs = []; page.on('pageerror', (e) => errs.push(e.message)); page.on('console', (m) => m.type() === 'error' && errs.push(m.text()));
await page.goto(base); await page.click('#sec-models > summary'); await page.click('#model-check > summary'); await page.locator('#local-setup').waitFor();
assert.equal(await page.locator('#share-result').count(), 0);                      // nothing to share before a check has passed
assert.equal(await page.locator('#try-another').isDisabled(), true);
await page.click('#run-check');
await page.waitForFunction(() => /3 of 3 small chat tasks passed/.test(document.querySelector('#local-setup')?.innerText ?? ''), null, { timeout: 30000 });
console.log('first setup checked and saved: OK');

// Share result: a real PNG download
const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#share-result')]);
const file = path.join(dir, dl.suggestedFilename()); await dl.saveAs(file);
const head = fs.readFileSync(file).subarray(0, 8);
assert.match(dl.suggestedFilename(), /^badgr-local-chat-setup\.(png|svg)$/);
if (dl.suggestedFilename().endsWith('.png')) assert.deepEqual([...head], [137, 80, 78, 71, 13, 10, 26, 10]);
console.log('share result downloaded:', dl.suggestedFilename(), fs.statSync(file).size, 'bytes');
if (process.argv[2]) fs.copyFileSync(file, process.argv[2]);

// Try another setup: the offer shows the size before anything downloads
await page.click('#try-another'); await page.locator('#compare-panel').waitFor();
await page.waitForFunction(() => /download of about/.test(document.querySelector('#compare-panel')?.innerText ?? ''));
const offer = await page.locator('#compare-panel').innerText();
assert.match(offer, /Other 7B/); assert.match(offer, /3\.7 GB/); assert.match(offer, /not changed unless the new one does better/);
assert.deepEqual(pulled, []);                                                      // nothing downloaded yet
await page.click('#compare-go');
await page.waitForFunction(() => /did better and is now saved/.test(document.querySelector('#compare-panel')?.innerText ?? ''), null, { timeout: 60000 });
const verdict = await page.locator('#compare-panel').innerText();
console.log(verdict.replace(/\n+/g, ' | '));
assert.match(verdict, /Earlier: qwen:3b: 3 of 3 passed/); assert.match(verdict, /New: hf\.co\/x\/Other-7B-GGUF:Q4_K_M: 3 of 3 passed/); assert.match(verdict, /does not show the best possible setup/);
assert.equal(pulled.length, 0);                                                    // it was already on this computer, so no download
const saved = await (await fetch(`${base}/api/local-test?task=chat`, { headers: { 'x-badgr-local': '1' } })).json();
assert.equal(saved.profile.model, 'hf.co/x/Other-7B-GGUF:Q4_K_M');
console.log('faster setup replaced the saved one: OK; page errors:', JSON.stringify(errs));
assert.deepEqual(errs, []);
await browser.close(); await app.close(); fake.close(); fs.rmSync(dir, { recursive: true, force: true });
