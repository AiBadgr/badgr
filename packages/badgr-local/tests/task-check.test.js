/**
 * The task check and the saved working setup. The runtime is a FAKE Ollama-compatible server (a local http server), so these
 * tests prove Badgr Local's behaviour (timing, scoring, saving, refusing), not a real model's. Coding answers are run by a
 * stand-in sandbox that executes python3 directly (the real sandbox is a separate, already tested boundary) and, where this
 * computer allows it, by the real offline sandbox in the last test.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
import { runTaskCheck, extractCode, ProfileStore, compareSetups, hardwareChanged, CheckError, CHECK_VERSION } from '../src/taskCheck.js';
import { shareSvg } from '../src/shareImage.js';
import { recommendModels, CODING_CANDIDATE_REPOS } from '../src/recommend.js';
import { createSandbox } from '../src/builtin/local/sandbox.js';
import { emptyGrantsDir } from './helpers/configDir.js';

const GOOD_CHAT = { 'plus 25': '42', 'France': 'Paris', 'stone': 'enots' };
const GOOD_CODE = {
  is_palindrome: "```python\nimport re\ndef is_palindrome(s):\n    t = re.sub(r'[^a-z0-9]', '', s.lower())\n    return t == t[::-1]\n```",
  fizzbuzz: "def fizzbuzz(n):\n    return ['FizzBuzz' if i % 15 == 0 else 'Fizz' if i % 3 == 0 else 'Buzz' if i % 5 == 0 else str(i) for i in range(1, n + 1)]",
  second_largest: "def second_largest(nums):\n    u = sorted(set(nums))\n    return u[-2] if len(u) > 1 else None",
};
const machine = { hostname: 'secret-hostname', platform: 'linux', release: '6.1-private', arch: 'x64', cpu: { model: 'Test CPU', cores: 8 }, memory: { totalBytes: 16 * 1024 ** 3, freeBytes: 4e9, availableBytes: 10 * 1024 ** 3 }, gpus: [{ name: 'RTX 3060 Ti', memoryTotalMb: 8192, memoryUsedMb: 6246 }], accelerator: 'nvidia' };

let fake, requests, answers, loaded, usage, gapMs, status, dirs, modelName;

function startFake() {
  requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const json = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.url === '/api/version') return json({ version: '0.5.1' });
      if (req.url === '/api/tags') return json({ models: [{ name: modelName, size: 2e9, details: { parameter_size: '3B', quantization_level: 'Q4_K_M' } }] });
      if (req.url === '/api/ps') return json({ models: loaded ? [{ name: modelName, size: 2e9, size_vram: 2e9 }] : [] });
      if (req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(body);
        requests.push(parsed);
        if (status !== 200) return json({ error: { message: 'x' } }, status);
        const prompt = parsed.messages[0].content;
        const key = Object.keys(answers).find((k) => prompt.includes(k));
        const text = key ? answers[key] : '';
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (text) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
        return setTimeout(() => {
          if (usage && parsed.stream_options?.include_usage) res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 20 } })}\n\n`);
          res.write('data: [DONE]\n\n'); res.end();
        }, gapMs);
      }
      json({ error: 'nope' }, 404);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` })));
}

// A stand-in for the offline sandbox: runs python3 directly. Used only to score code in the unit tests.
const pythonSandbox = (ok = true) => ({
  available: async () => (ok ? { ok: true, reason: '' } : { ok: false, reason: 'This computer does not allow the isolation code needs.' }),
  run: async ({ code }) => { const r = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-c', code], { encoding: 'utf8', timeout: 10000 }); return { ok: true, stdout: r.stdout, stderr: r.stderr, exitCode: r.status, timedOut: false }; },
});

beforeEach(async () => {
  answers = { ...GOOD_CHAT }; modelName = 'qwen:3b'; loaded = true; usage = true; gapMs = 30; status = 200; dirs = [];
  fake = await startFake();
});
afterEach(async () => { await new Promise((r) => fake.server.close(r)); for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

const client = () => new OllamaClient(fake.url);
const detect = async () => machine;
const tmp = () => { const d = emptyGrantsDir('bl-check-'); dirs.push(d); return d; };

describe('R3 chat check', () => {
  it('passes when the answers are right and reports measured first response, speed and memory', async () => {
    const r = await runTaskCheck({ task: 'chat', model: 'qwen:3b', ollama: client(), detect, sandbox: pythonSandbox() });
    expect(r).toMatchObject({ status: 'passed', passed: 3, total: 3, checkVersion: CHECK_VERSION });
    expect(r.measured.firstResponseMs).toBeGreaterThanOrEqual(0);
    expect(r.measured.decodeTokensPerSecond).toBeGreaterThan(0);
    expect(r.measured).toMatchObject({ memoryInUseBytes: Math.round(6246 * 1024 ** 2), memorySource: 'gpu' });
    expect(requests).toHaveLength(3);
    expect(requests[0]).toMatchObject({ stream: true, temperature: 0, max_tokens: 48 });
  });
  it('never estimates speed: no token count from the runtime means unavailable', async () => {
    usage = false;
    const r = await runTaskCheck({ task: 'chat', model: 'qwen:3b', ollama: client(), detect, sandbox: pythonSandbox() });
    expect(r.status).toBe('passed');
    expect(r.measured.decodeTokensPerSecond).toBeNull();
  });
  it('uses RAM in use when there is no GPU reading, and says so', async () => {
    const r = await runTaskCheck({ task: 'chat', model: 'qwen:3b', ollama: client(), detect: async () => ({ ...machine, gpus: [] }), sandbox: pythonSandbox() });
    expect(r.measured).toMatchObject({ memoryInUseBytes: 6 * 1024 ** 3, memorySource: 'ram' });
  });
  it('fails below 2 of 3 and lists which tasks failed', async () => {
    answers = { 'plus 25': '42', 'France': 'London', 'stone': 'rock' };
    const r = await runTaskCheck({ task: 'chat', model: 'qwen:3b', ollama: client(), detect, sandbox: pythonSandbox() });
    expect(r).toMatchObject({ status: 'failed', passed: 1 });
    expect(r.items.filter((i) => !i.passed)).toHaveLength(2);
  });
  it('counts an empty reply as a failed task, not a pass', async () => {
    answers = {};
    const r = await runTaskCheck({ task: 'chat', model: 'qwen:3b', ollama: client(), detect, sandbox: pythonSandbox() });
    expect(r).toMatchObject({ status: 'failed', passed: 0 });
    expect(r.items[0].detail).toMatch(/no answer/);
  });
  it('reports a missing model and an unreachable runtime as plain failures, not passes', async () => {
    status = 404;
    await expect(runTaskCheck({ task: 'chat', model: 'x', ollama: client(), detect, sandbox: pythonSandbox() })).rejects.toMatchObject({ code: 'model_not_found' });
    await expect(runTaskCheck({ task: 'chat', model: 'x', ollama: new OllamaClient('http://127.0.0.1:1'), detect, sandbox: pythonSandbox() })).rejects.toBeInstanceOf(CheckError);
    await expect(runTaskCheck({ task: 'video', model: 'x', ollama: client(), detect, sandbox: pythonSandbox() })).rejects.toMatchObject({ code: 'bad_task' });
  });
});

describe('R3 coding check', () => {
  it('extracts code from a fenced block and drops reasoning tags', () => {
    expect(extractCode('Sure:\n```python\nx = 1\n```\nDone')).toBe('x = 1');
    expect(extractCode('<think>hmm ```python\nbad\n```</think>y = 2')).toBe('y = 2');
  });
  it('passes when the model\u2019s code passes the fixed asserts', async () => {
    answers = GOOD_CODE;
    const r = await runTaskCheck({ task: 'coding', model: 'qwen:3b', ollama: client(), detect, sandbox: pythonSandbox() });
    expect(r).toMatchObject({ status: 'passed', passed: 3, total: 3 });
    expect(requests[0].max_tokens).toBe(400);
  });
  it('fails code that is wrong or does not run', async () => {
    answers = { ...GOOD_CODE, is_palindrome: 'def is_palindrome(s):\n    return True', fizzbuzz: 'def fizzbuzz(n) syntax error' };
    const r = await runTaskCheck({ task: 'coding', model: 'qwen:3b', ollama: client(), detect, sandbox: pythonSandbox() });
    expect(r).toMatchObject({ status: 'failed', passed: 1 });
    expect(r.items.map((i) => i.passed)).toEqual([false, false, true]);
  });
  it('is NOT RUN, never a pass, and asks the model nothing when the sandbox cannot be enforced', async () => {
    answers = GOOD_CODE;
    const r = await runTaskCheck({ task: 'coding', model: 'qwen:3b', ollama: client(), detect, sandbox: pythonSandbox(false) });
    expect(r).toMatchObject({ status: 'not_run', passed: 0 });
    expect(r.reason).toMatch(/never run without that isolation/);
    expect(requests).toHaveLength(0);
  });
});

describe('R4 saved profile', () => {
  it('saves only a passing check, with mode 0600, and holds no hostname, release, prompt or reply text', async () => {
    const dir = tmp(); const store = new ProfileStore(dir);
    const pass = await runTaskCheck({ task: 'chat', model: 'qwen:3b', ollama: client(), detect, sandbox: pythonSandbox() });
    const p = store.save({ result: pass, runtime: 'Ollama', quantization: 'Q4_K_M' });
    if (process.platform !== 'win32') expect(fs.statSync(path.join(dir, 'profile.json')).mode & 0o777).toBe(0o600);   // Windows has ACLs, not mode bits
    const text = fs.readFileSync(path.join(dir, 'profile.json'), 'utf8');
    for (const secret of ['secret-hostname', '6.1-private', 'What is 17', 'Paris']) expect(text).not.toContain(secret);
    expect(p).toMatchObject({ task: 'chat', model: 'qwen:3b', quantization: 'Q4_K_M', runtime: 'Ollama', checkVersion: CHECK_VERSION, hardware: { gpu: 'RTX 3060 Ti', gpuMemoryMb: 8192 } });
    expect(store.read().profile.model).toBe('qwen:3b');
    answers = {};
    const fail = await runTaskCheck({ task: 'chat', model: 'qwen:3b', ollama: client(), detect, sandbox: pythonSandbox() });
    expect(() => store.save({ result: fail, runtime: 'Ollama' })).toThrow(/Only a passing check/);
    expect(store.read().profile.results.passed).toBe(3);   // the earlier passing profile is intact
  });
  it('treats a damaged file as "not saved" with a reason, and a new passing check replaces it', async () => {
    const dir = tmp(); fs.writeFileSync(path.join(dir, 'profile.json'), '{not json');
    const store = new ProfileStore(dir);
    expect(store.read()).toMatchObject({ profile: null, error: expect.stringMatching(/Run the check again/) });
    const pass = await runTaskCheck({ task: 'chat', model: 'qwen:3b', ollama: client(), detect, sandbox: pythonSandbox() });
    store.save({ result: pass, runtime: 'Ollama' });
    expect(store.read()).toMatchObject({ error: null, profile: { model: 'qwen:3b' } });
  });
  it('flags changed hardware (different GPU or amount of RAM) and not an identical machine', async () => {
    const dir = tmp(); const store = new ProfileStore(dir);
    store.save({ result: await runTaskCheck({ task: 'chat', model: 'qwen:3b', ollama: client(), detect, sandbox: pythonSandbox() }), runtime: 'Ollama' });
    const p = store.read().profile;
    expect(hardwareChanged(p, machine)).toBe(false);
    expect(hardwareChanged(p, { ...machine, gpus: [{ ...machine.gpus[0], name: 'RTX 4090', memoryTotalMb: 24576 }] })).toBe(true);
    expect(hardwareChanged(p, { ...machine, memory: { ...machine.memory, totalBytes: 32 * 1024 ** 3 } })).toBe(true);
  });
});

describe('R1/R3/R4 through the real server', () => {
  let app, base, dir;
  async function boot(over = {}) {
    dir = over.dir ?? tmp();
    app = createLocalServer({ configDir: dir, ollama: client(), detect: over.detect ?? detect, ...over.server });
    base = `http://127.0.0.1:${(await app.listen(0)).port}`;
  }
  afterEach(async () => { await app?.close(); });
  const call = (p, { method = 'GET', body, headers } = {}) => fetch(`${base}${p}`, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });

  it('refuses a check that the Badgr page did not make, a bad task, and a check with no running model', async () => {
    await boot();
    expect((await fetch(`${base}/api/local-test`, { method: 'POST', body: '{"task":"chat"}' })).status).toBe(403);
    expect((await call('/api/local-test', { method: 'POST', body: { task: 'video' } })).status).toBe(400);
    loaded = false;
    const r = await call('/api/local-test', { method: 'POST', body: { task: 'chat' } });
    expect(r.status).toBe(409);
    expect((await r.json()).code).toBe('no_model');
    expect(fs.existsSync(path.join(dir, 'profile.json'))).toBe(false);
  });
  it('a passing check saves the profile, remembers the model, and the setup survives a restart', async () => {
    await boot();
    const r = await (await call('/api/local-test', { method: 'POST', body: { task: 'chat' } })).json();
    expect(r).toMatchObject({ saved: true, result: { status: 'passed', passed: 3, model: 'qwen:3b' }, profile: { runtime: 'Ollama', quantization: 'Q4_K_M', hardwareChanged: false } });
    expect(JSON.stringify(r)).not.toContain('secret-hostname');
    expect((await (await call('/api/settings')).json()).lastWorkingModel).toBe('qwen:3b');
    const keep = dir; await app.close();
    await boot({ dir: keep });
    const g = await (await call('/api/local-test')).json();
    expect(g).toMatchObject({ task: 'chat', runningModel: 'qwen:3b', profile: { model: 'qwen:3b', hardwareChanged: false } });
    expect((await (await call('/api/settings')).json()).lastWorkingModel).toBe('qwen:3b');
  });
  it('asks for a new check when the computer\u2019s hardware is different from the saved one', async () => {
    await boot();
    await call('/api/local-test', { method: 'POST', body: { task: 'chat' } });
    const keep = dir; await app.close();
    await boot({ dir: keep, detect: async () => ({ ...machine, gpus: [] }) });
    expect((await (await call('/api/local-test')).json()).profile.hardwareChanged).toBe(true);
  });
  it('a failed check saves nothing and keeps the earlier passing setup', async () => {
    await boot();
    await call('/api/local-test', { method: 'POST', body: { task: 'chat' } });
    answers = {};
    const r = await (await call('/api/local-test', { method: 'POST', body: { task: 'chat' } })).json();
    expect(r).toMatchObject({ saved: false, result: { status: 'failed' } });
    expect((await (await call('/api/local-test')).json()).profile.results.passed).toBe(3);
  });
  it('recovers: after a runtime failure the next check runs and saves normally', async () => {
    await boot();
    status = 500;
    const bad = await call('/api/local-test', { method: 'POST', body: { task: 'chat' } });
    expect(bad.status).toBe(502);
    status = 200;
    expect((await (await call('/api/local-test', { method: 'POST', body: { task: 'chat' } })).json()).saved).toBe(true);
  });
  it('runs one check at a time', async () => {
    gapMs = 150; await boot();
    const first = call('/api/local-test', { method: 'POST', body: { task: 'chat' } });
    await new Promise((r) => setTimeout(r, 60));
    expect((await call('/api/local-test', { method: 'POST', body: { task: 'chat' } })).status).toBe(409);
    expect((await first).status).toBe(200);
  });
  it('two checks started at the same moment: exactly one runs, the other is refused', async () => {
    gapMs = 100; await boot();
    const rs = await Promise.all([call('/api/local-test', { method: 'POST', body: { task: 'chat' } }), call('/api/local-test', { method: 'POST', body: { task: 'chat' } })]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(requests).toHaveLength(3);   // one check's three prompts, not six
    expect((await call('/api/local-test', { method: 'POST', body: { task: 'chat' } })).status).toBe(200);   // and the guard is released afterwards
  });
  it('remembers the task choice and rejects anything but chat or coding', async () => {
    await boot();
    expect((await call('/api/settings', { method: 'PUT', body: { task: 'coding' } })).status).toBe(200);
    expect((await (await call('/api/local-test')).json()).task).toBe('coding');
    expect((await call('/api/settings', { method: 'PUT', body: { task: 'video' } })).status).toBe(400);
  });
  it('recommendations: coding offers the Coder list, an unknown task is refused, no task is unchanged', async () => {
    const seen = [];
    const registryFetch = async (u) => { seen.push(String(u)); return Response.json({ siblings: [{ rfilename: 'm-Q4_K_M.gguf', size: 1e9 }] }); };
    await boot({ server: { registryFetch } });
    expect((await call('/api/model-recommendations?task=video')).status).toBe(400);
    const coding = await (await call('/api/model-recommendations?task=coding')).json();
    expect(coding.task).toBe('coding');
    expect(coding.models.length).toBeGreaterThan(0);
    expect(coding.models.every((m) => /Coder/i.test(m.title))).toBe(true);
    seen.length = 0;
    const plain = await (await call('/api/model-recommendations')).json();
    expect(plain.models.some((m) => /Coder/i.test(m.title))).toBe(false);
    expect(plain.task).toBeNull();
  });
});

describe('R2 recommendation order', () => {
  const hub = async (u) => Response.json({ siblings: [{ rfilename: 'm-Q4_K_M.gguf', size: String(u).includes('7B') ? 4e9 : 1e9 }] });
  it('offers an already installed model that fits before others when a task is chosen, and not otherwise', async () => {
    const cands = [{ repo: 'x/Big-7B-GGUF', title: 'Big', params: 7 }, { repo: 'x/Small-1B-GGUF', title: 'Small', params: 1 }];
    const installed = [{ name: 'hf.co/x/Small-1B-GGUF:Q4_K_M' }];
    const withTask = await recommendModels({ machine, installed, fetchImpl: hub, candidates: cands, preferInstalled: true });
    expect(withTask.models[0]).toMatchObject({ title: 'Small', installed: true });
    const without = await recommendModels({ machine, installed, fetchImpl: hub, candidates: cands });
    expect(without.models[0].title).toBe('Big');
  });
  it('the coding list is Coder models only', () => {
    expect(CODING_CANDIDATE_REPOS.every((c) => /Coder/.test(c.repo))).toBe(true);
  });
});

describe('real offline sandbox (runs only where this computer allows it)', () => {
  it('scores real model code inside the sandbox, or reports not run', async () => {
    const sandbox = createSandbox();
    const a = await sandbox.available();
    answers = GOOD_CODE;
    const r = await runTaskCheck({ task: 'coding', model: 'qwen:3b', ollama: client(), detect, sandbox });
    if (a.ok) expect(r).toMatchObject({ status: 'passed', passed: 3 });
    else expect(r.status).toBe('not_run');
  });
});


describe('R14 one profile per task', () => {
  let app, base, dir;
  async function boot(over = {}) {
    dir = over.dir ?? tmp();
    app = createLocalServer({ configDir: dir, ollama: client(), detect, ...over.server });
    base = `http://127.0.0.1:${(await app.listen(0)).port}`;
  }
  afterEach(async () => { await app?.close(); });
  const call = (p, { method = 'GET', body } = {}) => fetch(`${base}${p}`, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const check = async (task, extra = {}) => (await call('/api/local-test', { method: 'POST', body: { task, ...extra } })).json();

  it('a Coding check does not replace the saved Chat setup, and each task reads its own', async () => {
    const sb = await createSandbox().available();
    if (!sb.ok) return;                                                    // the real sandbox is needed for the Coding check on this computer
    answers = { ...GOOD_CHAT, ...GOOD_CODE };
    await boot();
    expect((await check('chat')).saved).toBe(true);
    modelName = 'qwen:3b';
    expect((await check('coding')).saved).toBe(true);
    const chat = await (await call('/api/local-test?task=chat')).json();
    const coding = await (await call('/api/local-test?task=coding')).json();
    expect(chat.profile).toMatchObject({ task: 'chat', results: { passed: 3 } });
    expect(coding.profile).toMatchObject({ task: 'coding', results: { passed: 3 } });
    expect(Object.keys(chat.profiles).sort()).toEqual(['chat', 'coding']);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8'))).toMatchObject({ version: 2, profiles: { chat: { task: 'chat' }, coding: { task: 'coding' } } });
  });

  it('reads an old single-profile file as that task\u2019s setup and keeps it when the other task is saved', async () => {
    dir = tmp();
    const r = await runTaskCheck({ task: 'chat', model: 'qwen:3b', ollama: client(), detect, sandbox: pythonSandbox() });
    const old = new ProfileStore(tmp()).save({ result: { ...r, machine }, runtime: 'Ollama', quantization: 'Q4_K_M' });
    fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify(old));      // the version 1 shape: one profile at the top level
    const store = new ProfileStore(dir);
    expect(store.read('chat').profile).toMatchObject({ model: 'qwen:3b', task: 'chat' });
    expect(store.read('coding').profile).toBeNull();
    const coding = { ...old, task: 'coding', testedAt: new Date(Date.now() + 1000).toISOString() };
    store.save({ result: { ...r, task: 'coding', machine }, runtime: 'Ollama', quantization: 'Q4_K_M', at: new Date(Date.now() + 5000) });
    expect(store.read('chat').profile.model).toBe('qwen:3b');                     // the migrated Chat setup survived
    expect(store.read('coding').profile).toMatchObject({ task: 'coding' });
    expect(store.read().profile.task).toBe('coding');                                 // no task given: the most recent
    expect(coding.task).toBe('coding');
  });

  it('a damaged file reads as nothing saved, with a reason, and the next passing check replaces it', async () => {
    dir = tmp(); fs.writeFileSync(path.join(dir, 'profile.json'), '{"version":2,"profiles":{"chat":{"nope":1}}}');
    const store = new ProfileStore(dir);
    expect(store.readAll()).toMatchObject({ profiles: {}, error: expect.stringMatching(/Run the check again/) });
    const r = await runTaskCheck({ task: 'chat', model: 'qwen:3b', ollama: client(), detect, sandbox: pythonSandbox() });
    store.save({ result: { ...r, machine }, runtime: 'Ollama', quantization: null });
    expect(store.read('chat')).toMatchObject({ error: null, profile: { model: 'qwen:3b' } });
  });
});

describe('R15 try another setup', () => {
  let app, base, dir;
  async function boot(over = {}) {
    dir = over.dir ?? tmp();
    app = createLocalServer({ configDir: dir, ollama: client(), detect, ...over.server });
    base = `http://127.0.0.1:${(await app.listen(0)).port}`;
  }
  afterEach(async () => { await app?.close(); });
  const call = (p, { method = 'GET', body } = {}) => fetch(`${base}${p}`, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const check = async (extra = {}) => (await call('/api/local-test', { method: 'POST', body: { task: 'chat', ...extra } })).json();
  const last = async () => (await (await call('/api/settings')).json()).lastWorkingModel;

  it('a faster setup with the same score replaces the saved one and is remembered', async () => {
    await boot(); gapMs = 250;
    expect((await check()).saved).toBe(true);                                         // slow model saved
    modelName = 'qwen:7b'; gapMs = 20;
    const r = await check({ compare: true });
    expect(r.comparison).toMatchObject({ winner: 'new', tie: false, previous: { model: 'qwen:3b', passed: 3 }, current: { model: 'qwen:7b', passed: 3 } });
    expect(r.saved).toBe(true);
    expect((await (await call('/api/local-test?task=chat')).json()).profile.model).toBe('qwen:7b');
    expect(await last()).toBe('qwen:7b');
  });

  it('a slower or worse setup keeps the saved one and the remembered model, and says so', async () => {
    await boot(); gapMs = 20;
    await check();
    modelName = 'qwen:7b'; gapMs = 250;
    const slower = await check({ compare: true });
    expect(slower.comparison).toMatchObject({ winner: 'previous' });
    expect(slower.saved).toBe(false); expect(slower.profile).toBeNull();
    answers = {};                                                                      // now it answers badly
    const worse = await check({ compare: true });
    expect(worse.result.status).toBe('failed'); expect(worse.comparison.winner).toBe('previous');
    expect((await (await call('/api/local-test?task=chat')).json()).profile.model).toBe('qwen:3b');
    expect(await last()).toBe('qwen:3b');
  });

  it('more checks passed beats speed, an unavailable speed never wins a tie, and the same model is just a re-run', async () => {
    expect(compareSetups({ passed: 2, tokensPerSecond: 99 }, { passed: 3, tokensPerSecond: 1 })).toBe('new');
    expect(compareSetups({ passed: 3, tokensPerSecond: 10 }, { passed: 2, tokensPerSecond: 99 })).toBe('previous');
    expect(compareSetups({ passed: 3, tokensPerSecond: 10 }, { passed: 3, tokensPerSecond: null })).toBe('previous');
    expect(compareSetups({ passed: 3, tokensPerSecond: null }, { passed: 3, tokensPerSecond: null })).toBe('tie');
    expect(compareSetups({ passed: 3, tokensPerSecond: 20 }, { passed: 3, tokensPerSecond: 20.5 })).toBe('tie');          // inside the 5% margin
    expect(compareSetups(null, { passed: 1, tokensPerSecond: null })).toBe('new');
    await boot(); await check();
    const again = await check({ compare: true });
    expect(again.comparison).toBeNull(); expect(again.saved).toBe(true);
  });

  it('only the same check version is compared', async () => {
    await boot(); await check();
    const f = path.join(dir, 'profile.json'); const j = JSON.parse(fs.readFileSync(f, 'utf8')); j.profiles.chat.checkVersion = CHECK_VERSION + 1; fs.writeFileSync(f, JSON.stringify(j));
    modelName = 'qwen:7b';
    const r = await check({ compare: true });
    expect(r.comparison).toBeNull(); expect(r.saved).toBe(true);                       // no fair comparison, so the new passing result is saved as before
  });

  it('offers at most one other model that fits, with its size, and nothing is downloaded', async () => {
    const calls = [];
    const registryFetch = async (u) => { calls.push(String(u)); return Response.json({ siblings: [{ rfilename: 'm-Q4_K_M.gguf', size: 2e9 }] }); };
    await boot({ server: { registryFetch, recommendCandidates: [{ repo: 'x/Same-3B-GGUF', title: 'Same', params: 3 }, { repo: 'x/Other-3B-GGUF', title: 'Other', params: 3 }] } });
    expect((await call('/api/local-test/alternative?task=video')).status).toBe(400);
    const a = await (await call('/api/local-test/alternative?task=chat')).json();
    expect(a.alternative).toMatchObject({ quantization: 'Q4_K_M', sizeBytes: 2e9, fit: 'fits' });
    expect(a.alternative.name).toMatch(/^hf\.co\/x\//);
    expect(calls.every((u) => !/resolve|\.gguf$/.test(u) || /api\/models/.test(u))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'models'))).toBe(false);
  });

  it('says why when there is no other model to offer', async () => {
    const registryFetch = async () => { throw new Error('offline'); };
    await boot({ server: { registryFetch, recommendCandidates: [{ repo: 'x/Only-3B-GGUF', title: 'Only', params: 3 }] } });
    const a = await (await call('/api/local-test/alternative?task=chat')).json();
    expect(a.alternative).toBeNull(); expect(a.reason).toMatch(/could not be reached|No other model/);
  });
});

describe('R16 share result image', () => {
  let app, base, dir;
  afterEach(async () => { await app?.close(); });
  const call = (p, init = {}) => fetch(`${base}${p}`, { ...init, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' } });
  it('draws the saved setup honestly, with no hostname or text of any prompt, and refuses when nothing is saved', async () => {
    dir = tmp(); app = createLocalServer({ configDir: dir, ollama: client(), detect }); base = `http://127.0.0.1:${(await app.listen(0)).port}`;
    expect((await call('/api/local-test/share?task=chat')).status).toBe(404);
    expect((await call('/api/local-test/share?task=video')).status).toBe(400);
    await call('/api/local-test', { method: 'POST', body: JSON.stringify({ task: 'chat' }) });
    const r = await call('/api/local-test/share?task=chat');
    expect(r.status).toBe(200); expect(r.headers.get('content-type')).toMatch(/image\/svg\+xml/);
    const svg = await r.text();
    expect(svg).toMatch(/^<svg /); expect(svg).toContain('RTX 3060 Ti'); expect(svg).toContain('qwen:3b'); expect(svg).toContain('Q4_K_M');
    expect(svg).toContain('3 of 3 small tasks passed'); expect(svg).toContain('tokens/sec'); expect(svg).toContain('whole computer');
    expect(svg).toContain('A small sample, not a benchmark'); expect(svg).not.toMatch(/\u2014/);
    for (const leak of ['secret-hostname', '6.1-private', 'Paris', 'enots', 'localhost', '127.0.0.1', dir]) expect(svg).not.toContain(leak);
  });
  it('escapes everything it prints and shows "Unavailable" for what was not measured', () => {
    const svg = shareSvg({ task: 'coding', model: '<img onerror=1>"&', quantization: null, runtime: 'llama.cpp', hardware: { gpu: null, ramBytes: 8 * 1024 ** 3 }, results: { passed: 2, total: 3 }, measured: {}, testedAt: '2026-12-22T01:00:00Z', checkVersion: 1 });
    expect(svg).not.toContain('<img'); expect(svg).toContain('&lt;img onerror=1&gt;&quot;&amp;');
    expect((svg.match(/Unavailable/g) ?? []).length).toBe(3); expect(svg).toContain('No GPU');
  });
});
