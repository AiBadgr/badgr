// Manual browser check: the "Your local AI setup" card in real Chromium against the real Badgr Local server and a FAKE runtime.
// Picks Coding, runs the check (the model's code runs in the real offline sandbox where this computer allows it, else this fails
// with "not run"; where it is not, the isolated Python runtime is downloaded after the button), and asserts the saved setup, the task's recommendations and that a reload keeps the result. Run: node tests/ui-task-check.mjs [screenshot.png]
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
const { chromium } = createRequire(import.meta.url)('playwright');
const CODE = { is_palindrome: "import re\ndef is_palindrome(s):\n    t = re.sub(r'[^a-z0-9]', '', s.lower())\n    return t == t[::-1]", fizzbuzz: "def fizzbuzz(n):\n    return ['FizzBuzz' if i%15==0 else 'Fizz' if i%3==0 else 'Buzz' if i%5==0 else str(i) for i in range(1,n+1)]", second_largest: "def second_largest(nums):\n    u=sorted(set(nums))\n    return u[-2] if len(u)>1 else None" };
const CHAT = { 'plus 25': '42', France: 'Paris', stone: 'enots' };
const fake = http.createServer((req, res) => {
  let raw = ''; req.on('data', (c) => (raw += c)); req.on('end', () => {
    const j = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/api/version') return j({ version: '0.5.1' });
    if (req.url === '/api/tags') return j({ models: [{ name: 'qwen2.5-coder:3b', size: 2e9, details: { quantization_level: 'Q4_K_M' } }] });
    if (req.url === '/api/ps') return j({ models: [{ name: 'qwen2.5-coder:3b', size: 2e9 }] });
    if (req.url === '/v1/chat/completions') {
      const b = JSON.parse(raw || '{}'); const p = b.messages?.[0]?.content ?? '';
      const text = Object.entries({ ...CHAT, ...CODE }).find(([k]) => p.includes(k))?.[1] ?? 'ok';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
      return setTimeout(() => { res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 25 } })}\n\ndata: [DONE]\n\n`); res.end(); }, 60);
    }
    j({}, 404);
  });
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const machine = { hostname: 'h', platform: 'linux', release: '6', arch: 'x64', cpu: { model: 'cpu', cores: 8 }, memory: { totalBytes: 16 * 1024 ** 3, freeBytes: 4e9, availableBytes: 10 * 1024 ** 3 }, gpus: [{ name: 'RTX 3060 Ti', memoryTotalMb: 8192, memoryUsedMb: 6246 }], accelerator: 'nvidia', disk: { freeBytes: 5e11 } };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-card-'));
fs.writeFileSync(path.join(dir, 'capabilities.json'), '{}');
const app = createLocalServer({ configDir: dir, ollama: new OllamaClient(`http://127.0.0.1:${fake.address().port}`), detect: async () => machine, registryFetch: async () => Response.json({ siblings: [{ rfilename: 'm-Q4_K_M.gguf', size: 1e9 }] }) });
const base = `http://127.0.0.1:${(await app.listen(0)).port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1100, height: 1500 }, deviceScaleFactor: 1 });
const errs = []; page.on('pageerror', (e) => errs.push(e.message)); page.on('console', (m) => m.type() === 'error' && errs.push(m.text()));
await page.goto(base);
await page.click('#sec-models > summary'); await page.click('#model-check > summary');
await page.locator('#local-setup').waitFor();
const card = page.locator('#local-setup');
assert.match(await card.innerText(), /Not checked/);
assert.match(await card.innerText(), /Images and video are not supported/);
// Chat is the default task: both buttons are labelled, and its check completes.
assert.deepEqual(await page.locator('#local-setup button[aria-pressed]').allInnerTexts(), ['Chat', 'Coding']);
assert.match(await card.innerText(), /Task\s+Chat/);
await page.click('#run-check');
await page.waitForFunction(() => /3 of 3 small chat tasks passed/.test(document.querySelector('#local-setup')?.innerText ?? ''), null, { timeout: 60000 });
assert.deepEqual(errs, []);
console.log('chat check: OK');
await page.click('#local-setup button:has-text("Coding")');
await page.waitForFunction(() => document.querySelector('#local-setup button[aria-pressed="true"]')?.textContent === 'Coding');
// On a computer without the native sandbox the isolated Python runtime is offered first: the size is shown, the button says so, and
// nothing downloads until it is pressed (this run really downloads it, about 14 MB, from the pinned address).
if (await page.locator('#coding-download').count()) {
  assert.match(await page.locator('#coding-download').innerText(), /one-time download of about 14 MB/);
  assert.match(await page.locator('#coding-download').innerText(), /Nothing downloads until you press the button/);
  assert.equal(await page.locator('#run-check').innerText(), 'Download and run check');
  assert.ok(!fs.existsSync(path.join(dir, 'pyodide')), 'nothing was downloaded before the button was pressed');
  console.log('download offered before any download: OK');
}
await page.click('#run-check');
await page.waitForFunction(() => /3 of 3 small coding tasks passed/.test(document.querySelector('#local-setup')?.innerText ?? ''), null, { timeout: 180000 });
const t = await card.innerText();
console.log(t.replace(/\n+/g, ' | '));
assert.match(t, /Ready/); assert.match(t, /RTX 3060 Ti \(8\.0 GB\)/); assert.match(t, /tokens\/sec/); assert.match(t, /\(GPU, whole computer\)/); assert.match(t, /small sample/);
assert.ok(fs.existsSync(path.join(dir, 'profile.json')));
await page.waitForFunction(() => /Coder/.test(document.querySelector('#recommended-models')?.innerText ?? ''), null, { timeout: 15000 });
assert.doesNotMatch(await page.locator('#recommended-models').innerText(), /Qwen2\.5-7B-Instruct-GGUF/);
console.log('coding recommendations: OK');
await page.screenshot({ path: process.argv[2] || path.join(os.tmpdir(), 'badgr-local-setup-card.png'), clip: undefined, fullPage: false });
await page.reload(); await page.click('#sec-models > summary'); await page.click('#model-check > summary'); await page.locator('#local-setup').waitFor();
await page.waitForFunction(() => /3 of 3 small coding tasks passed/.test(document.querySelector('#local-setup')?.innerText ?? ''));
await page.waitForFunction(() => /Coder/.test(document.querySelector('#recommended-models')?.innerText ?? ''), null, { timeout: 15000 });
await page.click('#local-setup button:has-text("Chat")');
await page.waitForFunction(() => !/Coder/.test(document.querySelector('#recommended-models')?.innerText ?? '') && /Qwen2\.5-7B/.test(document.querySelector('#recommended-models')?.innerText ?? ''), null, { timeout: 15000 });
console.log('switching back to Chat restores the general list: OK');
console.log('reload keeps saved setup: OK; page errors:', JSON.stringify(errs));
assert.deepEqual(errs, []);
await browser.close(); await app.close(); fake.close(); fs.rmSync(dir, { recursive: true, force: true });
