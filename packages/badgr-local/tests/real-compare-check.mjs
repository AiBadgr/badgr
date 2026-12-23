// Manual real check of "Try another setup" > "Download and test" (not part of `npm test`): a REAL llama.cpp, a REAL model already
// running (set up through the API), then Chromium clicks Try another setup, the offer shows the real download size from Hugging Face,
// and "Download and test" downloads a second REAL model, starts it, runs the same check and shows the verdict. Needs github.com and
// huggingface.co. Behind an HTTP proxy run it with NODE_USE_ENV_PROXY=1.
// Run: node tests/real-compare-check.mjs <config-folder> [first-model] [second-repo] [second-title]
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createLocalServer } from '../src/server.js';
const { chromium } = createRequire(import.meta.url)('playwright');
const home = process.argv[2]; assert.ok(home, 'give a config folder');
const FIRST = process.argv[3] || 'hf.co/Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF:Q4_K_M';
const REPO = process.argv[4] || 'Qwen/Qwen2.5-Coder-0.5B-Instruct-GGUF';
const TITLE = process.argv[5] || 'Qwen2.5-Coder 0.5B';
fs.mkdirSync(home, { recursive: true }); fs.rmSync(path.join(home, 'profile.json'), { force: true });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const app = createLocalServer({ configDir: home, searchHealthOnStart: false, recommendCandidates: [{ repo: REPO, title: TITLE, params: 0.5 }] });
const base = `http://127.0.0.1:${(await app.listen(0)).port}`;
const H = { 'x-badgr-local': '1', 'content-type': 'application/json' };
const call = async (p, o = {}) => { const r = await fetch(base + p, { ...o, headers: H }); return { status: r.status, json: await r.json().catch(() => null) }; };
const modelsDir = () => { try { return fs.readdirSync(path.join(home, 'models')); } catch { return []; } };
assert.equal((await call('/api/settings', { method: 'PUT', body: JSON.stringify({ task: 'chat' }) })).status, 200);   // the saved task choice may be left over from an earlier run
const before = modelsDir(); log('models on disk before:', JSON.stringify(before));
let browser;
try {
  assert.equal((await call('/api/setup', { method: 'POST', body: JSON.stringify({ model: FIRST, approved: true }) })).status, 202);
  for (let i = 0; i < 200; i++) { const s = (await call('/api/overview')).json.runtime.setup; if (s.phase === 'ready') break; if (s.phase === 'failed') throw new Error('first setup failed: ' + s.error); await sleep(3000); }
  const run = (await call('/api/overview')).json.runtime; log('first model running:', run.activeModel);
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1100, height: 1500 } });
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  await page.goto(base); await page.click('nav button:has-text("Models")'); await page.locator('#local-setup').waitFor();
  await page.click('#run-check');
  await page.waitForFunction(() => /small chat tasks passed/.test(document.querySelector('#local-setup')?.innerText ?? ''), null, { timeout: 180000 });
  const first = (await call('/api/local-test?task=chat')).json.profile; log('first setup saved:', first?.model, `${first?.results.passed} of ${first?.results.total}`, first?.measured.decodeTokensPerSecond, 'tok/s');
  assert.ok(first, 'the first check must pass and save for compare to be offered (it did not)');
  await page.click('#try-another'); await page.locator('#compare-panel').waitFor();
  await page.waitForFunction(() => /download of about|No other model|could not be reached/.test(document.querySelector('#compare-panel')?.innerText ?? ''), null, { timeout: 60000 });
  const offer = await page.locator('#compare-panel').innerText(); log('OFFER:', offer.replace(/\n+/g, ' | '));
  assert.match(offer, /download of about \d+(\.\d+)? GB/);
  assert.deepEqual(modelsDir(), before, 'nothing may download before the click');
  const t0 = Date.now(); await page.click('#compare-go'); log('clicked Download and test');
  let last = '';
  for (let i = 0; i < 300; i++) {
    const o = (await call('/api/overview')).json.runtime; const line = `${o.setup.phase} ${o.download ? Math.round((o.download.fraction ?? 0) * 100) + '%' : ''}`;
    if (line !== last) { log(line); last = line; }
    const t = await page.locator('#compare-panel').innerText().catch(() => '');
    if (/Earlier:/.test(t) || /could not be started|did not pass/.test(t)) break;
    await sleep(3000);
  }
  await page.waitForFunction(() => /Earlier:|could not be started|did not pass|nothing was saved/.test(document.querySelector('#compare-panel')?.innerText ?? ''), null, { timeout: 120000 });
  const verdict = await page.locator('#compare-panel').innerText(); log(`VERDICT after ${((Date.now() - t0) / 1000).toFixed(0)} s:`, verdict.replace(/\n+/g, ' | '));
  const after = modelsDir(); log('models on disk after:', JSON.stringify(after)); assert.ok(after.length > before.length, 'the second model was really downloaded');
  assert.match(verdict, /Earlier: /); assert.match(verdict, /New: /);
  const saved = (await call('/api/local-test?task=chat')).json.profile; const remembered = (await call('/api/settings')).json.lastWorkingModel;
  log('saved profile model:', saved.model, '| lastWorkingModel:', remembered);
  assert.equal(remembered, saved.model, 'the remembered model is the saved setup');
  const won = /did better and is now saved/.test(verdict);
  assert.equal(saved.model === first.model, !won, won ? 'the new setup won so it must be the saved one' : 'the earlier setup must stay saved');
  log('page errors:', JSON.stringify(errs)); assert.deepEqual(errs, []);
  log('REAL DOWNLOAD AND TEST: PASS');
} finally { await browser?.close(); await app.close(); }
process.exit(0);
