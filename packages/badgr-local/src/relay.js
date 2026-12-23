// Remote chat relay agent: lets the owner use this computer's model from their other devices through their Badgr account.
//
// Off by default. When on, it only ever connects OUT to Badgr (no open port, no VPN). Badgr hands it one chat request at
// a time from a device the same account owns; it forwards that request to this computer's own gateway and sends the
// answer back as ordered chunks.
//
// What it will not do (each is tested):
//  - forward anything except POST /v1/chat/completions and GET /v1/models; the management API (/api/*), settings and key
//    creation are unreachable because the path is checked here and the request goes to the public gateway only;
//  - run local tools or use the paid backup: every relayed request carries `x-badgr-capabilities: off` and
//    `x-badgr-fallback: off`, and the backup model id is refused;
//  - send anything to Badgr while it is off, or without an account credential.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const RELAY_ALLOWED = new Set(['POST /v1/chat/completions', 'GET /v1/models']);
export const DEFAULT_RELAY_BASE = 'https://aibadgr.com';
const MAX_BODY_BYTES = 256 * 1024;
const MAX_CONCURRENT = 4;
const HEARTBEAT_MS = 20_000;
const POLL_WAIT_SECONDS = 20;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;
const LOCAL_LABEL = 'Badgr relay';

const isLoopbackHost = (h) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';

/** The Badgr address must be https, except for a loopback address used in tests. Credentials never go over plain http elsewhere. */
export function cleanBase(raw) {
  let u;
  try { u = new URL(String(raw ?? DEFAULT_RELAY_BASE).trim()); } catch { throw new Error('Enter a valid Badgr address.'); }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopbackHost(u.hostname))) throw new Error('The Badgr address must start with https://.');
  if (u.username || u.password || u.search || u.hash) throw new Error('The Badgr address must not contain a login, query or fragment.');
  return u.origin;
}

function writePrivate(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } }
const sleep = (ms, signal) => new Promise((resolve) => { const t = setTimeout(resolve, ms); signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true }); });

export class RelayAgent {
  /**
   * @param {{ configDir: string, clients: import('./config.js').ClientStore, getPort: () => number, backupModel: string, fetchImpl?: typeof fetch }} o
   */
  constructor({ configDir, clients, getPort, backupModel, fetchImpl = fetch }) {
    this.file = path.join(configDir, 'relay.json');
    this.clients = clients; this.getPort = getPort; this.backupModel = backupModel; this.fetch = fetchImpl;
    this.data = readJson(this.file);             // { baseUrl, token, nodeId, localKey, enabled }
    this.state = { status: 'off', error: null };
    this.abort = null; this.active = new Set();
  }

  /** What the page may show. Never the credential or the local key. */
  info() {
    return { enabled: Boolean(this.data.enabled), status: this.state.status, error: this.state.error, nodeId: this.data.nodeId ?? null,
      baseUrl: this.data.baseUrl ?? DEFAULT_RELAY_BASE, hasCredential: Boolean(this.data.token), chatUrl: this.data.nodeId ? `${(this.data.baseUrl ?? DEFAULT_RELAY_BASE)}/v1/nodes/${this.data.nodeId}/relay` : null };
  }

  async #badgr(method, pathname, body, signal) {
    const res = await this.fetch(`${this.data.baseUrl}${pathname}`, {
      method, signal, headers: { authorization: `Bearer ${this.data.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return res;
  }

  /** Turn it on. `token` is the Badgr account API key; it is stored 0600 and never returned. */
  async enable({ token, baseUrl } = {}) {
    const base = cleanBase(baseUrl ?? this.data.baseUrl);
    const tok = String(token ?? this.data.token ?? '').trim();
    if (!tok) throw new Error('Enter your Badgr account API key to use this computer from your other devices.');
    if (this.abort) this.stop(false);
    this.data = { ...this.data, baseUrl: base, token: tok, enabled: true };
    this.state = { status: 'connecting', error: null };
    try {
      if (!this.data.nodeId) {
        const res = await this.#badgr('POST', '/v1/nodes/connect', { name: `${os.hostname().slice(0, 40)} (Badgr Local)`, hardware: { cpu_count: os.cpus().length, memory_gb: Math.round(os.totalmem() / 2 ** 30) }, relay_only: true });
        if (res.status === 401 || res.status === 403) throw new Error('Badgr did not accept that API key.');
        if (!res.ok) throw new Error(`Badgr could not register this computer (HTTP ${res.status}).`);
        this.data.nodeId = (await res.json()).node_id;
      }
      writePrivate(this.file, this.data);
    } catch (e) {
      this.data.enabled = false; this.state = { status: 'error', error: e.message };
      throw e;
    }
    this.#run();
    return this.info();
  }

  /** Turn it off. Stops all traffic to Badgr. The credential is forgotten; the node id is kept so turning it on again reuses it. */
  disable() {
    this.stop(true);
    this.data = { ...this.data, enabled: false, token: undefined };
    writePrivate(this.file, this.data);
    this.state = { status: 'off', error: null };
    return this.info();
  }

  /** Resume after a restart when it was left on. */
  resume() { if (this.data.enabled && this.data.token && this.data.nodeId && !this.abort) { this.state = { status: 'connecting', error: null }; this.#run(); } }

  stop(clearActive) {
    this.abort?.abort(); this.abort = null;
    if (clearActive) for (const c of this.active) c.abort();
  }

  #localKey() {
    const k = this.data.localKey;
    if (k && this.clients.verify(k)) return k;
    const { key } = this.clients.create(LOCAL_LABEL);     // a dedicated key, so the owner can see and revoke it like any app
    this.data.localKey = key; writePrivate(this.file, this.data);
    return key;
  }

  #run() {
    const ac = new AbortController(); this.abort = ac; const { signal } = ac;
    (async () => {                                           // heartbeat
      while (!signal.aborted) {
        try {
          const r = await this.#badgr('POST', `/v1/nodes/${this.data.nodeId}/heartbeat`, {}, signal);
          if (r.status === 401 || r.status === 403 || r.status === 404) this.#fatal(r.status);
          else if (r.ok && !signal.aborted && this.state.status !== 'connected') this.state = { status: 'connected', error: null };   // the long poll below only returns every 20 s
        } catch { /* the poll loop reports connectivity */ }
        await sleep(HEARTBEAT_MS, signal);
      }
    })();
    (async () => {                                           // poll
      let backoff = RETRY_MIN_MS;
      while (!signal.aborted) {
        if (this.active.size >= MAX_CONCURRENT) { await sleep(200, signal); continue; }
        try {
          const res = await this.#badgr('GET', `/v1/nodes/${this.data.nodeId}/relay/next?wait=${POLL_WAIT_SECONDS}`, undefined, signal);
          if (res.status === 401 || res.status === 403 || res.status === 404) { this.#fatal(res.status); return; }
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          this.state = { status: 'connected', error: null }; backoff = RETRY_MIN_MS;
          const job = await res.json();
          if (job && job.request_id) this.#handle(job, signal).catch(() => {});
        } catch (e) {
          if (signal.aborted) return;
          this.state = { status: 'offline', error: 'Cannot reach Badgr. Retrying.' };
          await sleep(backoff, signal); backoff = Math.min(backoff * 2, RETRY_MAX_MS);
        }
      }
    })();
  }

  #fatal(status) {
    this.stop(true); this.data.enabled = false; writePrivate(this.file, this.data);
    this.state = { status: 'error', error: status === 404 ? 'Badgr no longer knows this computer. Turn it on again.' : 'Badgr did not accept the API key. Turn it on again with a valid key.' };
  }

  async #post(requestId, seq, chunk, signal) {
    const res = await this.#badgr('POST', `/v1/nodes/${this.data.nodeId}/relay/${requestId}/chunks`, { seq, ...chunk }, signal);
    if (!res.ok) return { cancel: true };
    return res.json().catch(() => ({ cancel: false }));
  }

  /** Forwards one request to this computer's own gateway and streams the answer back in order. */
  async #handle(job, signal) {
    const local = new AbortController(); this.active.add(local);
    const onStop = () => local.abort(); signal.addEventListener('abort', onStop, { once: true });
    let seq = 0; const id = job.request_id;
    const send = (chunk) => this.#post(id, seq++, chunk, signal);
    try {
      const method = String(job.method ?? ''); const p = String(job.path ?? '');
      if (!RELAY_ALLOWED.has(`${method} ${p}`)) { await send({ error: 'That call cannot be relayed.', done: true }); return; }   // the backend checks too; this is the second lock
      let body = job.body ?? '';
      if (Buffer.byteLength(body) > MAX_BODY_BYTES) { await send({ error: 'The request is too large.', done: true }); return; }
      if (method === 'POST') {
        let parsed; try { parsed = JSON.parse(body); } catch { await send({ error: 'The request was not valid JSON.', done: true }); return; }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { await send({ error: 'The request was not valid.', done: true }); return; }
        if (parsed.model === this.backupModel) { await send({ error: 'The paid backup model cannot be used from a remote device.', done: true }); return; }
      }
      const res = await fetch(`http://127.0.0.1:${this.getPort()}${p}`, {      // the public gateway on this computer only
        method, signal: local.signal,
        headers: { authorization: `Bearer ${this.#localKey()}`, 'content-type': 'application/json', 'x-badgr-capabilities': 'off', 'x-badgr-fallback': 'off' },
        ...(method === 'POST' ? { body } : {}),
      });
      const ctype = (res.headers.get('content-type') ?? '').includes('text/event-stream') ? 'text/event-stream' : 'application/json';
      const dec = new TextDecoder(); let first = true;
      const reader = res.body.getReader();
      while (true) {
        const { value, done } = await reader.read();
        const text = done ? dec.decode() : dec.decode(value, { stream: true });
        if (done) { await send({ data: text, done: true, ...(first ? { status: res.status, content_type: ctype } : {}) }); break; }
        if (!text) continue;
        const ack = await send({ data: text, ...(first ? { status: res.status, content_type: ctype } : {}) }); first = false;
        if (ack?.cancel) { local.abort(); break; }                  // the caller left: stop generating
      }
    } catch (e) {
      if (!local.signal.aborted && !signal.aborted) { try { await send({ error: 'This computer could not answer.', done: true }); } catch { /* nothing more to do */ } }
    } finally {
      this.active.delete(local); signal.removeEventListener('abort', onStop);
    }
  }
}
