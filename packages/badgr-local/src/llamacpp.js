/**
 * The llama.cpp runtime: a managed, private `llama-server` behind the Badgr Local gateway, plus GGUF downloads straight from
 * Hugging Face. It offers the same small interface as OllamaClient (health, installedModels, loadedModels, load, unload, pull,
 * remove, request, baseUrl), so the gateway, the chat loop and the capability engine do not know which runtime is active.
 *
 * Privacy and safety:
 *  - llama-server listens on 127.0.0.1 only, on a random free port, and requires a random API key that only this process knows,
 *    so nothing else on the computer (or network) can use it directly. Its own agent tools are never enabled.
 *  - Model files live in <config dir>/models. Nothing here ever touches an Ollama model.
 *  - A download goes to a `.part` file, resumes after an interruption, is size-checked (and hash-checked when Hugging Face
 *    publishes one), and only then becomes a usable model.
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { OllamaError, estimateMemoryBytes } from './ollama.js';
import { listHfVariants, parseHfRef, HF_PREFIX, HfError } from './hfModels.js';
import { gb } from './units.js';

export const RUNTIME_NAME = 'llama.cpp';
const HF_RESOLVE = 'https://huggingface.co';
const START_TIMEOUT_MS = 120000;
const SAFE = (s) => s.replace(/[^A-Za-z0-9._-]/g, '_');
const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();

/** The one name a Hugging Face model goes by: hf.co/owner/repo:QUANT. */
export const hfName = (repo, quant) => `${HF_PREFIX}${repo}:${quant}`;

/** Free TCP port on this computer. */
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

/** Tokens of context llama-server is started with: room for the tool schemas, a few search results and an answer. */
export const CONTEXT_TOKENS = 16384;

export class LlamaCppRuntime {
  /**
   * @param dir          Badgr Local config folder; models are stored in <dir>/models
   * @param binary       () => path of llama-server or null (see llamaBinary.js)
   * @param spawnImpl    child_process.spawn, replaceable in tests
   * @param fetchImpl    fetch, replaceable in tests (Hugging Face listing and download)
   */
  constructor({ dir, binary, spawnImpl = spawn, fetchImpl = globalThis.fetch, startTimeoutMs = START_TIMEOUT_MS }) {
    Object.assign(this, { dir, binary, spawnImpl, fetch: fetchImpl, startTimeoutMs });
    this.modelsDir = path.join(dir, 'models');
    this.runtime = RUNTIME_NAME;
    this.child = null;
    this.current = null;      // {name, file, port, key, startedAt}
    this.lastError = null;
    this.starting = null;
    this.planner = null;      // async (model) => {fit, contextTokens, estimatedBytes, budget}; set by the gateway so every load is checked against THIS computer's memory right now
    this.downloading = new Map();
    this.progress = new Map();   // lower-case model name -> {name, phase, doneBytes, totalBytes, error}; measured from the bytes written, never estimated
  }

  /** How a model must be started on this computer right now (see planModel). Without a planner every load uses the default context. */
  setPlanner(fn) { this.planner = fn; }

  /** Downloads in flight (and the last one that failed), for the dashboard progress bar. */
  downloadProgress() { return [...this.progress.values()].map((p) => ({ ...p })); }

  /** The model llama-server is starting right now, or null. */
  get loadingModel() { return this.starting ? (this.loadingName ?? null) : null; }

  get baseUrl() { return this.current ? `http://127.0.0.1:${this.current.port}` : 'http://127.0.0.1:1'; }

  /** Headers the gateway must add when it talks to the private server. */
  get authHeaders() { return this.current ? { authorization: `Bearer ${this.current.key}` } : {}; }

  // ---- installed models ---------------------------------------------------------------------------------------------

  #metaFiles() {
    try { return fs.readdirSync(this.modelsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).flatMap((d) => fs.readdirSync(path.join(this.modelsDir, d.name)).filter((f) => f.endsWith('.json')).map((f) => path.join(this.modelsDir, d.name, f))); } catch { return []; }
  }

  async installedModels() {
    const out = [];
    for (const f of this.#metaFiles()) {
      try {
        const m = JSON.parse(fs.readFileSync(f, 'utf8'));
        const gguf = path.join(path.dirname(f), m.file);
        const size = fs.statSync(gguf).size;
        if (size !== m.sizeBytes) continue;
        out.push({ name: m.name, sizeBytes: size, modifiedAt: m.downloadedAt ?? null, parameterSize: null, quantization: m.quant ?? null, estimatedMemoryBytes: estimateMemoryBytes(size), file: gguf });
      } catch { /* an unreadable entry is not an installed model */ }
    }
    return out;
  }

  async #find(name) { return (await this.installedModels()).find((m) => sameName(m.name, name)) ?? null; }

  // ---- health, status -------------------------------------------------------------------------------------------------

  /** reachable = this computer can run models (a llama-server binary exists). The running model is reported by loadedModels(). */
  async health() {
    const bin = this.binary();
    return { reachable: Boolean(bin), version: bin ? 'llama.cpp' : null, runtime: RUNTIME_NAME, binary: bin ?? null, running: Boolean(this.current), error: this.lastError };
  }

  async loadedModels() {
    if (!this.current?.ready || !this.child || this.child.exitCode !== null) return [];   // only once llama-server answers its health check, never merely because the process exists
    const m = await this.#find(this.current.name);
    return [{ name: this.current.name, sizeBytes: m?.sizeBytes ?? null, sizeVramBytes: null, expiresAt: null, contextLength: this.current.contextTokens ?? null }];
  }

  // ---- lifecycle ------------------------------------------------------------------------------------------------------

  async stop() {
    const child = this.child;
    this.child = null; this.current = null;
    if (!child || child.exitCode !== null) return;
    await new Promise((resolve) => {
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, 5000);
      child.once('exit', () => { clearTimeout(t); resolve(); });
      try { child.kill('SIGTERM'); } catch { clearTimeout(t); resolve(); }
    });
  }

  /**
   * Starts llama-server on one installed model (replacing a different running one). Idempotent for the running model.
   * The model is checked against the memory available NOW before anything starts, a model downloaded earlier included;
   * only an explicit `{force: true}` (an advanced user's choice) starts one that does not fit.
   */
  load(name, { force = false } = {}) {
    if (this.starting) return this.starting.then(() => this.load(name, { force }));
    this.loadingName = name;
    this.starting = this.#load(name, force).finally(() => { this.starting = null; this.loadingName = null; });
    return this.starting;
  }

  async #load(name, force = false) {
    if (this.current && sameName(this.current.name, name) && this.child?.exitCode === null) return { ok: true };
    const model = await this.#find(name);
    if (!model) throw new OllamaError('not_found', `${name} is not downloaded.`, 404);
    let contextTokens = CONTEXT_TOKENS;
    if (this.planner) {
      const plan = await this.planner(model);
      contextTokens = plan.contextTokens ?? CONTEXT_TOKENS;
      if (plan.fit === 'too_large' && !force) {
        throw new OllamaError('too_large', `${model.name} needs about ${gb(plan.estimatedBytes)} of memory and only ${gb(plan.budget.bytes)} is free right now, so it was not started. Close other apps or choose a smaller model.`);
      }
    }
    const bin = this.binary();
    if (!bin) throw new OllamaError('runtime_missing', 'llama-server was not found. Install llama.cpp (for example "brew install llama.cpp") or set BADGR_LLAMA_SERVER to its path.');
    await this.stop();
    const port = await freePort();
    const key = crypto.randomBytes(24).toString('hex');
    // --jinja turns on the model's chat template (needed for tool calls). No --tools: llama.cpp's own agent tools stay off.
    // -np 1: one request at a time, so the whole context belongs to it and no memory is spent on idle slots.
    // -c bounds the context: without it llama-server reserves the model's full training window (262144 tokens for Qwen3-2507), whose
    // KV cache alone is tens of GB, and the process is killed for lack of memory while loading.
    const args = ['-m', model.file, '--host', '127.0.0.1', '--port', String(port), '--api-key', key, '--jinja', '-c', String(contextTokens), '-np', '1', '--alias', name];
    let stderr = '';
    const child = this.spawnImpl(bin, args, { stdio: ['ignore', 'ignore', 'pipe'], env: process.env });
    child.stderr?.on('data', (c) => { stderr = (stderr + c).slice(-600); });
    let exited = false;
    child.once('exit', (code) => { exited = true; if (this.child === child) { this.lastError = `llama-server stopped unexpectedly (exit ${code}). ${stderr.trim().split('\n').pop() ?? ''}`.trim(); this.child = null; this.current = null; } });
    child.once('error', (e) => { exited = true; this.lastError = `llama-server could not start: ${e.code ?? e.message}`; });
    this.child = child;
    if (!this.exitHook) { this.exitHook = () => { try { this.child?.kill('SIGKILL'); } catch { /* already gone */ } }; process.once('exit', this.exitHook); }   // never outlive this process, whatever ends it
    this.current = { name: model.name, file: model.file, port, key, startedAt: Date.now(), contextTokens };
    const until = Date.now() + this.startTimeoutMs;
    while (Date.now() < until) {
      if (exited) { const why = this.lastError ?? 'llama-server exited while starting.'; this.current = null; throw new OllamaError('runtime_failed', why); }
      try {
        const r = await fetch(`${this.baseUrl}/health`, { headers: this.authHeaders, signal: AbortSignal.timeout(2000) });
        if (r.ok) { this.lastError = null; this.current.ready = true; return { ok: true }; }
      } catch { /* not listening yet */ }
      await new Promise((r) => setTimeout(r, 150));
    }
    await this.stop();
    throw new OllamaError('timeout', 'llama-server did not become ready in time.');
  }

  unload() { return this.stop().then(() => ({ ok: true })); }

  /** Makes sure the requested model is the one running (switching if needed). A crashed server is restarted once per request. */
  async ensureModel(name) {
    if (typeof name !== 'string') { if (this.current && this.child?.exitCode === null) return; throw new OllamaError('not_found', 'Choose a downloaded model.', 404); }
    if (this.current && this.child?.exitCode === null && (sameName(this.current.name, name))) return;
    const m = await this.#find(name);
    if (m) { await this.load(m.name); return; }
    if (this.current && this.child?.exitCode === null) return;     // an unknown name goes to whatever is running, as llama-server itself does
    const any = (await this.installedModels())[0];
    if (!any) throw new OllamaError('not_found', `${name} is not downloaded. Run "badgr launch ${name}" first.`, 404);
    await this.load(any.name);
  }

  async remove(name) {
    const m = await this.#find(name);
    if (!m) throw new OllamaError('not_found', `${name} is not downloaded.`, 404);
    if (this.current && sameName(this.current.name, name)) await this.stop();
    for (const f of [m.file, m.file.replace(/\.gguf$/i, '.json'), `${m.file}.part`]) { try { fs.rmSync(f, { force: true }); } catch { /* already gone */ } }
    return { ok: true };
  }

  // ---- download -------------------------------------------------------------------------------------------------------

  /** Downloads one quantisation straight from Hugging Face. Resumes a partial file; a finished identical file is reused. */
  pull(name) {
    const key = name.toLowerCase();
    if (!this.downloading.has(key)) {
      this.progress.set(key, { name, phase: 'starting', doneBytes: 0, totalBytes: null, error: null });
      const job = this.#pull(name, key).then((r) => { this.progress.delete(key); return r; }, (e) => { this.progress.set(key, { ...(this.progress.get(key) ?? { name, doneBytes: 0, totalBytes: null }), phase: 'failed', error: e.message }); throw e; }).finally(() => this.downloading.delete(key));
      this.downloading.set(key, job);
    }
    return this.downloading.get(key);
  }

  async #pull(name, key = name.toLowerCase()) {
    const note = (patch) => this.progress.set(key, { ...(this.progress.get(key) ?? { name, doneBytes: 0, totalBytes: null, error: null }), ...patch });
    let ref;
    try { ref = parseHfRef(name); } catch (e) { throw new OllamaError('not_found', e.message, 404); }
    let listing;
    try { listing = await listHfVariants(hfName(ref.repo, ref.quant ?? ''), { fetchImpl: this.fetch }); } catch (e) {
      if (e instanceof HfError) throw new OllamaError(e.kind === 'not_found' || e.kind === 'unsupported' ? 'not_found' : 'ollama_error', e.message, e.kind === 'not_found' ? 404 : 502);
      throw e;
    }
    const variant = ref.quant ? listing.variants.find((v) => v.quant?.toLowerCase?.() === ref.quant.toLowerCase() || v.quantization.toLowerCase() === ref.quant.toLowerCase()) : listing.variants.find((v) => v.name === listing.recommended);
    if (!variant) throw new OllamaError('not_found', `No ${ref.quant ?? 'usable'} file in ${ref.repo}.`, 404);
    const dest = path.join(this.modelsDir, SAFE(ref.repo));
    fs.mkdirSync(dest, { recursive: true });
    const base = SAFE(variant.file.split('/').pop());
    const finalPath = path.join(dest, base);
    const metaPath = finalPath.replace(/\.gguf$/i, '.json');
    const name2 = hfName(ref.repo, variant.quantization);
    if (fs.existsSync(finalPath) && fs.existsSync(metaPath) && fs.statSync(finalPath).size === variant.sizeBytes) return { status: 'already_downloaded', name: name2 };   // no duplicate download
    const part = `${finalPath}.part`;
    let have = fs.existsSync(part) ? fs.statSync(part).size : 0;
    if (variant.sizeBytes && have > variant.sizeBytes) { fs.rmSync(part); have = 0; }
    const url = `${HF_RESOLVE}/${ref.repo}/resolve/main/${variant.file.split('/').map(encodeURIComponent).join('/')}`;
    let res;
    try { res = await this.fetch(url, { headers: have ? { range: `bytes=${have}-` } : {}, redirect: 'follow' }); } catch { throw new OllamaError('unreachable', 'Hugging Face could not be reached. The download can be resumed.'); }
    if (res.status === 416) { have = 0; fs.rmSync(part, { force: true }); res = await this.fetch(url, { redirect: 'follow' }); }
    if (!res.ok || !res.body) throw new OllamaError(res.status === 404 ? 'not_found' : 'ollama_error', `Hugging Face answered with HTTP ${res.status}.`, res.status);
    const resumed = res.status === 206 && have > 0;
    if (!resumed) have = 0;
    note({ phase: 'downloading', doneBytes: have, totalBytes: variant.sizeBytes ?? null, name: hfName(ref.repo, variant.quantization) });
    const out = fs.createWriteStream(part, { flags: resumed ? 'a' : 'w' });
    let writeError = null;
    out.on('error', (e) => { writeError = e; });   // a full disk must fail this download, not crash the process
    try {
      for await (const chunk of res.body) {
        if (writeError) break;
        have += chunk.length; note({ doneBytes: have });
        if (!out.write(chunk)) {
          await new Promise((r) => {
            const done = () => { out.off('drain', done); out.off('error', done); r(); };   // both removed, or one piles up per chunk
            out.on('drain', done); out.on('error', done);
          });
        }
      }
    } catch { out.destroy(); throw new OllamaError('unreachable', 'The download was interrupted. Run it again to resume.'); }
    if (writeError) { out.destroy(); throw new OllamaError(writeError.code === 'ENOSPC' ? 'disk_full' : 'ollama_error', writeError.code === 'ENOSPC' ? 'The disk is full. Free up some space; the download resumes from where it stopped.' : `The model file could not be written: ${writeError.code ?? writeError.message}.`); }
    await new Promise((r) => out.end(r));
    const size = fs.statSync(part).size;
    if (variant.sizeBytes && size !== variant.sizeBytes) throw new OllamaError('ollama_error', `The download is incomplete (${size} of ${variant.sizeBytes} bytes). Run it again to resume.`);
    note({ phase: 'verifying', doneBytes: size });
    const expected = /^[0-9a-f]{64}$/i.exec(String(res.headers.get('x-linked-etag') ?? '').replace(/"/g, ''))?.[0];
    if (expected && !resumed) {
      const hash = crypto.createHash('sha256');
      for await (const c of fs.createReadStream(part)) hash.update(c);
      if (hash.digest('hex') !== expected.toLowerCase()) { fs.rmSync(part, { force: true }); throw new OllamaError('ollama_error', 'The downloaded file did not match its published checksum and was discarded.'); }
    }
    fs.renameSync(part, finalPath);
    fs.writeFileSync(metaPath, JSON.stringify({ name: name2, repo: ref.repo, quant: variant.quantization, file: base, sizeBytes: size, downloadedAt: new Date().toISOString() }));
    return { status: 'success', name: name2 };
  }

  // ---- the few Ollama-shaped calls the rest of Badgr Local makes ---------------------------------------------------------

  async request(path_, { method = 'GET', body, timeoutMs = 10000 } = {}) {
    if (path_ === '/v1/models') {
      return { object: 'list', data: (await this.installedModels()).map((m) => ({ id: m.name, object: 'model', owned_by: RUNTIME_NAME })) };
    }
    if (path_ === '/api/show') return { capabilities: ['completion'] };
    if (path_ === '/api/version') return { version: 'llama.cpp' };
    const chat = path_ === '/v1/chat/completions' ? body : path_ === '/api/chat' ? { model: body?.model, messages: body?.messages, stream: false } : null;
    if (!chat) throw new OllamaError('not_found', `${path_} is not supported by the llama.cpp runtime.`, 404);
    await this.ensureModel(chat.model);
    let res;
    try {
      res = await fetch(`${this.baseUrl}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...this.authHeaders }, body: JSON.stringify(chat), signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      if (e?.name === 'TimeoutError') throw new OllamaError('timeout', 'The model did not answer in time.');
      throw new OllamaError('unreachable', this.lastError ?? 'llama-server is not reachable.');
    }
    if (!res.ok) throw new OllamaError(res.status === 404 ? 'not_found' : 'ollama_error', (await res.text().catch(() => '')).slice(0, 300) || `llama-server returned HTTP ${res.status}`, res.status);
    const data = await res.json().catch(() => ({}));
    return path_ === '/api/chat' ? { message: data?.choices?.[0]?.message ?? {} } : data;
  }
}
