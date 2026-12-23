// Manual end-to-end check of the remote chat relay: the REAL backend relay (backend_server.py) over real HTTP, the REAL Badgr
// Local agent and gateway, and a FAKE model runtime. No GPU, no spend, nothing deployed.
//   node tests/relay-e2e/relay-e2e.mjs <python-with-backend-deps>
// Through the production proxy configuration: set REPO_NGINX_CONF=<path to the repo's nginx.conf>. A real nginx is started whose
// `/v1/` location, upstream block and body limit are copied verbatim from that file, and every call (the owner's device AND the
// computer's long poll and chunks) goes through it. NGINX_IGNORE_ACCEL=1 is a negative control: nginx is told to ignore the
// `X-Accel-Buffering` header, which should make the streaming step FAIL (it proves the check can see buffering).
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createLocalServer } from '../../src/server.js';
import { OllamaClient } from '../../src/ollama.js';

const python = process.argv[2] ?? 'python3';
const here = path.dirname(fileURLToPath(import.meta.url));
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const wait = async (f, ms = 8000) => { const t = Date.now(); while (!(await f())) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 50)); } };
const log = (m) => console.log(m);

// fake runtime: 8 words, 150 ms apart, so streaming is visible
let aborted = 0; let words = 8;
const runtime = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
    const json = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/api/version') return json({ version: '0.5.1' });
    if (req.url === '/api/tags') return json({ models: [{ name: 'qwen:3b', size: 2e9, details: {} }] });
    if (req.url === '/api/ps') return json({ models: [] });
    if (req.url === '/v1/models') return json({ object: 'list', data: [{ id: 'qwen:3b' }] });
    if (req.url === '/api/show') return json({ capabilities: [] });
    if (req.url === '/v1/chat/completions') {
      res.on('close', () => { if (!res.writableEnded) aborted++; });
      res.writeHead(200, { 'content-type': 'text/event-stream' }); let i = 0;
      const t = () => { if (res.destroyed) return; if (i < words) { res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `w${i} ` } }] })}\n\n`); i++; setTimeout(t, 150); } else { res.write('data: [DONE]\n\n'); res.end(); } };
      return t();
    }
    res.writeHead(404); res.end();
  });
});
const runtimePort = await listen(runtime);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-e2e-'));
const probe = http.createServer(); const bport = await listen(probe); probe.close();
const backend = spawn(python, ['-I', path.join(here, 'backend_server.py'), String(bport)], { stdio: ['ignore', 'inherit', 'inherit'] });
let B = `http://127.0.0.1:${bport}`;
let nginx = null;
if (process.env.REPO_NGINX_CONF) {
  const conf = fs.readFileSync(process.env.REPO_NGINX_CONF, 'utf8');
  const v1 = /location \/v1\/ \{[\s\S]*?\n        \}/.exec(conf)?.[0]; const upstream = /upstream backend \{[\s\S]*?\n    \}/.exec(conf)?.[0]; const body = /client_max_body_size [^;]+;/.exec(conf)?.[0];
  assert.ok(v1 && upstream && body, 'could not read the /v1/ location, the backend upstream or the body limit from the repo nginx.conf');
  const pp = http.createServer(); const nport = await listen(pp); pp.close();
  const root = path.join(tmp, 'nginx'); fs.mkdirSync(root, { recursive: true });
  const ignore = process.env.NGINX_IGNORE_ACCEL === '1' ? '            proxy_ignore_headers X-Accel-Buffering;\n' : '';
  const test = `worker_processes 1; daemon off; pid ${root}/nginx.pid; error_log ${root}/error.log info;
events { worker_connections 64; }
http {
  access_log off; default_type application/octet-stream;
  client_body_temp_path ${root}/b; proxy_temp_path ${root}/p; fastcgi_temp_path ${root}/f; uwsgi_temp_path ${root}/u; scgi_temp_path ${root}/s;
  ${body}
  ${upstream.replace(/server backend:8000/, `server 127.0.0.1:${bport}`).replace(/server backend_2:8000/, `server 127.0.0.1:${bport}`)}
  server { listen 127.0.0.1:${nport};
    ${v1.replace('proxy_pass http://backend/v1/;', 'proxy_pass http://backend/v1/;\n' + ignore)}
  }
}
`;
  fs.writeFileSync(path.join(root, 'nginx.conf'), test);
  const chk = spawnSync('nginx', ['-t', '-c', path.join(root, 'nginx.conf'), '-p', root], { encoding: 'utf8' }); assert.equal(chk.status, 0, chk.stderr);
  nginx = spawn('nginx', ['-c', path.join(root, 'nginx.conf'), '-p', root], { stdio: 'ignore' });
  B = `http://127.0.0.1:${nport}`;
  log(`(through nginx on :${nport}, using the /v1/ location from ${process.env.REPO_NGINX_CONF}${ignore ? ', X-Accel-Buffering IGNORED (negative control)' : ''})`);
}
const H = (t) => ({ authorization: `Bearer ${t}`, 'content-type': 'application/json' });
let app;
try {
  // The backend is waited for directly first: nginx marks an upstream down for fail_timeout after failed probes, as it does in production.
  await wait(async () => { try { return (await fetch(`http://127.0.0.1:${bport}/v1/nodes`, { headers: H('tok-owner') })).status === 200; } catch { return false; } }, 30000);
  await wait(async () => { try { const st = (await fetch(`${B}/v1/nodes`, { headers: H('tok-owner') })).status; return st === 200; } catch { return false; } });
  app = createLocalServer({ configDir: tmp, ollama: new OllamaClient(`http://127.0.0.1:${runtimePort}`), detect: async () => ({ platform: 'linux', arch: 'x64', cpu: { model: 'T', cores: 4 }, memory: { totalBytes: 8e9, freeBytes: 4e9 }, gpus: [] }) });
  const { port } = await app.listen(0); const L = `http://127.0.0.1:${port}`;
  const mgmt = (p, method, body) => fetch(`${L}${p}`, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body && JSON.stringify(body) });

  log('1. off by default');
  assert.equal((await (await mgmt('/api/relay', 'GET')).json()).status, 'off');
  assert.equal((await (await fetch(`${B}/v1/nodes`, { headers: H('tok-owner') })).json()).length, 0);

  log('2. turn on with the owner account key');
  const bad = await mgmt('/api/relay', 'POST', { enabled: true, token: 'nope', baseUrl: B });
  assert.equal(bad.status, 400);
  const on = await (await mgmt('/api/relay', 'POST', { enabled: true, token: 'tok-owner', baseUrl: B })).json();
  assert.ok(on.nodeId?.startsWith('node_'));
  await wait(async () => (await (await mgmt('/api/relay', 'GET')).json()).status === 'connected');
  const nodes = await (await fetch(`${B}/v1/nodes`, { headers: H('tok-owner') })).json();
  assert.equal(nodes.length, 1);
  const nid = on.nodeId;
  const url = `${B}/v1/nodes/${nid}/relay`;

  log('3. the owner streams a chat from another device; words arrive over time, in order');
  const t0 = Date.now(); const r = await fetch(`${url}/chat/completions`, { method: 'POST', headers: H('tok-owner'), body: JSON.stringify({ model: 'qwen:3b', stream: true, messages: [{ role: 'user', content: 'hi' }] }) });
  assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /text\/event-stream/);
  const reader = r.body.getReader(); const dec = new TextDecoder(); let text = ''; let firstAt = null;
  for (;;) { const { value, done } = await reader.read(); if (done) break; if (firstAt === null) firstAt = Date.now() - t0; text += dec.decode(value, { stream: true }); }
  const got = [...text.matchAll(/w(\d) /g)].map((m) => Number(m[1]));
  assert.deepEqual(got, [0, 1, 2, 3, 4, 5, 6, 7]); assert.match(text, /\[DONE\]/);
  const total = Date.now() - t0; assert.ok(firstAt < total - 400, `first piece at ${firstAt} ms, finished at ${total} ms: not streamed`);
  log(`   first piece after ${firstAt} ms, complete after ${total} ms`);

  log('4. models list through the relay');
  const m = await (await fetch(`${url}/models`, { headers: H('tok-owner') })).json(); assert.ok(m.data.some((x) => x.id === 'qwen:3b'));

  log('5. another account and anonymous callers are refused');
  for (const tok of ['tok-other']) { assert.equal((await fetch(`${url}/chat/completions`, { method: 'POST', headers: H(tok), body: '{"messages":[{"role":"user","content":"x"}]}' })).status, 404); }
  assert.equal((await fetch(`${url}/models`)).status, 401);

  log('6. management paths cannot be relayed (no such route on the backend, no allowed call on the computer)');
  for (const p of ['/api/settings', '/api/clients', '/relay/settings']) { assert.ok([404, 405].includes((await fetch(`${B}/v1/nodes/${nid}${p}`, { method: 'POST', headers: H('tok-owner'), body: '{}' })).status)); }
  const keysBefore = (await (await mgmt('/api/clients', 'GET')).json()).clients.length;
  assert.equal(keysBefore, 1);  // only the dedicated "Badgr relay" key exists

  log('7. the caller leaves mid-answer: the computer stops generating');
  words = 80; aborted = 0;
  const ac = new AbortController(); const r2 = await fetch(`${url}/chat/completions`, { method: 'POST', headers: H('tok-owner'), signal: ac.signal, body: JSON.stringify({ model: 'qwen:3b', stream: true, messages: [{ role: 'user', content: 'long' }] }) });
  const rd = r2.body.getReader(); await rd.read(); ac.abort(); await rd.cancel().catch(() => {});
  await wait(() => aborted === 1, 8000); log('   the model run was cancelled');

  log('8. the computer goes offline: refused at once, nothing billed or queued');
  await mgmt('/api/relay', 'POST', { enabled: false });
  await fetch(`http://127.0.0.1:${bport}/__age/${nid}`);   // a test helper, not part of the proxied API
  const t1 = Date.now(); const off = await fetch(`${url}/chat/completions`, { method: 'POST', headers: H('tok-owner'), body: '{"messages":[{"role":"user","content":"x"}]}' });
  assert.equal(off.status, 503); assert.equal((await off.json()).error.code, 'node_offline'); assert.ok(Date.now() - t1 < 2000);

  log('9. local use is unaffected: the gateway still answers with the relay off');
  const key = (await (await mgmt('/api/clients', 'POST', { label: 'My app' })).json()).key;
  const lr = await fetch(`${L}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'qwen:3b', stream: true, messages: [{ role: 'user', content: 'hi' }] }) });
  assert.equal(lr.status, 200); assert.match(await lr.text(), /w0/);
  log('RELAY E2E: PASS');
} finally {
  await app?.close(); backend.kill(); nginx?.kill(); runtime.close(); fs.rmSync(tmp, { recursive: true, force: true });
  setTimeout(() => process.exit(process.exitCode ?? 0), 200);
}
