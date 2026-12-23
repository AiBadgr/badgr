// Manual real-model check for the task check (not part of `npm test`): Badgr Local installs llama.cpp itself, downloads a small real
// model from Hugging Face (about 1 GB), loads it, then runs the Chat and Coding checks through the real HTTP API and the real offline
// sandbox, and prints the results and the saved profile. Needs network access to github.com and huggingface.co. Behind an HTTP proxy
// run it with NODE_USE_ENV_PROXY=1 (Node's built-in fetch ignores the proxy otherwise).
// Run: node tests/real-model-check.mjs [config-folder] [model]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalServer } from '../src/server.js';
const home = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-real-'));
const MODEL = process.argv[3] || 'hf.co/Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF:Q4_K_M';
fs.mkdirSync(home, { recursive: true });
const app = createLocalServer({ configDir: home, searchHealthOnStart: false });
const base = `http://127.0.0.1:${(await app.listen(0)).port}`;
const H = { 'x-badgr-local': '1', 'content-type': 'application/json' };
const call = async (p, o = {}) => { const r = await fetch(base + p, { ...o, headers: H }); return { status: r.status, json: await r.json().catch(() => null) }; };
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.on('SIGTERM', () => app.close().finally(() => process.exit(0)));
let o = (await call('/api/overview')).json;
log('machine', JSON.stringify({ cpu: o.machine.cpu, gpus: o.machine.gpus, accel: o.machine.accelerator, ramGB: +(o.machine.memory.totalBytes / 2 ** 30).toFixed(1) }), 'runtime installed:', o.runtime.installed);
log('check before any model ->', JSON.stringify((await call('/api/local-test', { method: 'POST', body: JSON.stringify({ task: 'chat' }) })).json));
if (!o.runtime.binary && o.runtime.canInstall) { log('installing llama.cpp...'); const r = await call('/api/runtime/install', { method: 'POST', body: '{}' }); log('install ->', r.status, JSON.stringify(r.json)); }
log('setup ->', (await call('/api/setup', { method: 'POST', body: JSON.stringify({ model: MODEL, approved: true }) })).status);
let last = '';
for (let i = 0; i < 400; i++) {
  o = (await call('/api/overview')).json; const s = o.runtime.setup;
  const line = `${s.phase} | ${s.step ?? ''} | stage ${o.runtime.stage} | ${o.runtime.download ? Math.round((o.runtime.download.fraction ?? 0) * 100) + '%' : ''}`;
  if (line !== last) { log(line); last = line; }
  if (s.phase === 'ready' || s.phase === 'failed') { if (s.phase === 'failed') { log('SETUP FAILED', s.error); await app.close(); process.exit(2); } break; }
  await sleep(3000);
}
log('running model:', o.runtime.activeModel, '| modelRunning', o.runtime.modelRunning);
for (const task of ['chat', 'coding']) {
  log(`--- RUN CHECK: ${task}`);
  const t0 = Date.now(); const r = await call('/api/local-test', { method: 'POST', body: JSON.stringify({ task }) });
  log('status', r.status, `${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log(JSON.stringify(r.json, null, 1));
}
const g = await call('/api/local-test'); log('GET /api/local-test ->', JSON.stringify({ task: g.json.task, profile: g.json.profile && { task: g.json.profile.task, model: g.json.profile.model, q: g.json.profile.quantization, runtime: g.json.profile.runtime, passed: g.json.profile.results.passed, changed: g.json.profile.hardwareChanged } }));
log('profile.json mode', (fs.statSync(`${home}/profile.json`).mode & 0o777).toString(8), '| bytes', fs.statSync(`${home}/profile.json`).size);
log('lastWorkingModel:', (await call('/api/settings')).json.lastWorkingModel);
await app.close(); log('done'); process.exit(0);
