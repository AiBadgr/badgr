// Manual browser check: opens the real UI in Chromium against a FAKE Ollama and asserts the three views render.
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
const fake = http.createServer((req, res) => {
  const j = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (req.url === '/api/version') return j({ version: '0.5.1' });
  if (req.url === '/api/tags') return j({ models: [{ name: 'llama3.2:3b', size: 2e9, details: { parameter_size: '3B' } }] });
  if (req.url === '/api/ps') return j({ models: [] });
  if (req.url === '/v1/chat/completions') return j({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 31 } });
  j({}, 404);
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
  await page.goto(base);
  await page.getByText('llama3.2:3b').waitFor();
  await page.click('#tab-settings');
  await page.fill('input[aria-label="Client name"]', 'OpenClaw');
  await page.click('text=Create key');
  const key = await page.locator('#new-key pre').innerText();
  assert.match(key, /^bl_/);
  await page.getByRole('cell', { name: 'OpenClaw' }).waitFor(); // the new client is listed, not 'No keys yet'
  await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ model: 'llama3.2:3b' }) });
  await page.click('#tab-requests');
  await page.getByText('Local gateway').waitFor();
  assert.deepEqual(errors, []);
  console.log('ui-smoke: PASS');
} finally {
  await browser.close();
  await app.close();
  fake.close();
}
