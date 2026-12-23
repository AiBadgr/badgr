// Manual browser check: the "Use this computer from your other devices" card in real Chromium against the real Badgr Local
// server, a FAKE model runtime and a FAKE Badgr. Run: node tests/ui-relay.mjs [screenshot.png]
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
const { chromium } = createRequire(import.meta.url)('playwright');
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));

const runtime = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(req.url === '/api/tags' ? '{"models":[]}' : req.url === '/api/ps' ? '{"models":[]}' : '{"version":"0.5.1"}'); });
const badgrCalls = [];
const badgr = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
    badgrCalls.push(`${req.method} ${req.url.split('?')[0]}`);
    const json = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.headers.authorization !== 'Bearer good-key') return json({ detail: 'no' }, 401);
    if (req.url === '/v1/nodes/connect') return json({ node_id: 'node_ui1' });
    if (req.url.includes('/relay/next')) return setTimeout(() => json({}), 300);
    json({ success: true });
  });
});
const rp = await listen(runtime); const bp = await listen(badgr);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-ui-relay-'));
const app = createLocalServer({ configDir: dir, ollama: new OllamaClient(`http://127.0.0.1:${rp}`), relayFetch: (u, i) => fetch(String(u).replace('https://aibadgr.com', `http://127.0.0.1:${bp}`), i), detect: async () => ({ platform: 'linux', arch: 'x64', cpu: { model: 'T', cores: 4 }, memory: { totalBytes: 8e9, freeBytes: 4e9 }, gpus: [] }) });
const base = `http://127.0.0.1:${(await app.listen(0)).port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1100, height: 1400 } });
const errs = []; page.on('pageerror', (e) => errs.push(e.message)); page.on('console', (m) => m.type() === 'error' && !/401|Failed to load resource/.test(m.text()) && errs.push(m.text()));
await page.goto(base);
await page.click('nav button:has-text("Settings")');
await page.click('#open-advanced');
const card = page.locator('#relay-card'); await card.waitFor();
assert.match(await card.innerText(), /Off by default/); assert.match(await card.innerText(), /Off/);
assert.deepEqual(badgrCalls, []);                                                  // nothing is sent to Badgr while it is off
await page.fill('#relay-key', 'wrong-key'); await page.click('#relay-on');
await page.waitForFunction(() => /did not accept/.test(document.querySelector('#relay-msg')?.innerText ?? ''));
console.log('wrong key is refused with a plain message: OK');
await page.fill('#relay-key', 'good-key'); await page.click('#relay-on');
await page.waitForFunction(() => /Connected/.test(document.querySelector('#relay-card')?.innerText ?? ''), null, { timeout: 15000 });
const t = await card.innerText();
assert.match(t, /node_ui1\/relay/); assert.doesNotMatch(t, /good-key/); assert.doesNotMatch(await page.content(), /good-key/);
assert.equal(await page.locator('#relay-key').count(), 0);                         // the key field is gone once it is on, and the key is never shown
console.log(t.replace(/\n+/g, ' | ').slice(0, 400));
await page.screenshot({ path: process.argv[2] || path.join(os.tmpdir(), 'badgr-local-relay-card.png') });
await page.click('#relay-off');
await page.waitForFunction(() => /Off by default/.test(document.querySelector('#relay-card')?.innerText ?? '') && document.querySelector('#relay-key'));
const calls = badgrCalls.length; await new Promise((r) => setTimeout(r, 800)); assert.equal(badgrCalls.length, calls);
console.log('turning off stops all traffic: OK; page errors:', JSON.stringify(errs));
assert.deepEqual(errs, []);
await browser.close(); await app.close(); runtime.close(); badgr.closeAllConnections?.(); badgr.close(); fs.rmSync(dir, { recursive: true, force: true });
