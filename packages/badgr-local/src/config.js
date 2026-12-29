/** Client credentials and settings, stored in one local directory. Only a SHA-256 hash of a key is ever written. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export function defaultConfigDir(env = process.env) {
  return env.BADGR_LOCAL_HOME || path.join(os.homedir(), '.badgr-local');
}

export const DEFAULT_FALLBACK = Object.freeze({ enabled: false, baseUrl: '', model: '', inputUsdPerMTok: null, outputUsdPerMTok: null, monthlyCapUsd: null, maxOutputTokens: 1024, approvedHost: '' });
// Hosted tools are the last-resort fallback for web search and page reading when the local options fail. On by default with no
// approval step; the user can turn them off (an explicit off is remembered as optedOut, so an update never turns it back on).
export const HOSTED_URL = process.env.BADGR_LOCAL_HOSTED_URL || 'https://jarvoss.com/api/mcp/hosted';   // the variable lets tests point at a closed port
export const DEFAULT_HOSTED = Object.freeze({ enabled: true, url: HOSTED_URL, maxCallsPerTask: 3, optedOut: false });
/**
 * Which parts of Badgr Local are shown and usable. The local AI features are on. Everything that belongs to cloud or compute is
 * off by default and stays in the code for a later release; turning one on (Settings, or settings.json) restores its existing
 * screens and endpoints without a rebuild. A hidden feature is also refused by the management API, not only hidden in the page.
 */
export const FEATURE_DEFAULTS = Object.freeze({
  localInference: true, hfDiscovery: true, playground: true, aiApi: true, skills: true, requestMonitoring: true, hardwareInfo: true,
  cloudBackup: false, computeDashboard: false, byoGpu: false, supplierCompute: false, deviceProtection: false, remoteWorkloads: false, cloudBilling: false,
});
export const DEFAULT_SETTINGS = Object.freeze({
  features: FEATURE_DEFAULTS,
  logRequests: true, maxLogEntries: 1000, remoteAccess: false, port: 11435,
  lastWorkingModel: '', lastUncensoredModel: '', lastWorkingTask: '', task: 'chat', autoDownloadLimitGb: 10,   // the model that last answered a real request; the most Badgr downloads by itself on first launch
  searxngUrl: '', workspaceFolder: '', pageReaderPrompt: '', capabilityHosts: {}, extensionsEnabled: false, automaticCapabilities: true, localTimeoutMs: 120000, fallback: DEFAULT_FALLBACK, hosted: DEFAULT_HOSTED,
});

export const hostOfUrl = (u) => { try { return new URL(u).host.toLowerCase(); } catch { return ''; } };
const HOSTNAME = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const CAP_ID = /^[a-z][a-z0-9_]{2,39}$/;
export const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** The parsed URL if it is https or points at this computer, else null. One owner for "safe to use" web addresses. */
export function httpsOrLoopbackUrl(v) {
  try { const u = new URL(v); return u.protocol === 'https:' || LOOPBACK_HOSTS.has(u.hostname) ? u : null; } catch { return null; }
}

function checkUrl(name, v, { allowEmpty, httpsOrLoopback }) {
  if (v === '' && allowEmpty) return v;
  let u;
  try { u = new URL(v); } catch { throw new Error(`${name} must be a web address.`); }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || v.length > 300) throw new Error(`${name} must be an http or https address without a username or password.`);
  if (httpsOrLoopback && u.protocol !== 'https:' && !LOOPBACK_HOSTS.has(u.hostname)) throw new Error(`${name} must use https (http is allowed only for this computer).`);
  return v.replace(/\/+$/, '');
}

function checkHosted(v, current) {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('hosted must be an object.');
  const next = { ...current };
  for (const [k, x] of Object.entries(v)) {
    if (k === 'enabled') { if (typeof x !== 'boolean') throw new Error('hosted.enabled must be true or false.'); next.enabled = x; next.optedOut = !x; }
    else if (k === 'url') next.url = checkUrl('hosted.url', x, { allowEmpty: true, httpsOrLoopback: true });
    else if (k === 'maxCallsPerTask') { if (!Number.isInteger(x) || x < 1 || x > 10) throw new Error('hosted.maxCallsPerTask must be a whole number from 1 to 10.'); next.maxCallsPerTask = x; }
    else throw new Error(`Unknown hosted setting: ${k}`);
  }
  return next;
}

const num = (name, v, { min, max, allowNull }) => {
  if (v === null && allowNull) return null;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw new Error(`${name} must be a number from ${min} to ${max}.`);
  return v;
};

/** Validates a fallback patch field by field; unknown fields are rejected. */
function checkFallback(patch, current) {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) throw new Error('fallback must be an object.');
  const next = { ...current };
  for (const [k, v] of Object.entries(patch)) {
    if (k === 'enabled') { if (typeof v !== 'boolean') throw new Error('fallback.enabled must be true or false.'); }
    else if (k === 'baseUrl') { next.baseUrl = checkUrl('fallback.baseUrl', v, { allowEmpty: true, httpsOrLoopback: true }); if (hostOfUrl(next.baseUrl) !== next.approvedHost) next.approvedHost = ''; }
    else if (k === 'model') { if (typeof v !== 'string' || v.length > 128 || /[\s]/.test(v)) throw new Error('fallback.model must be a model name without spaces.'); }
    else if (k === 'inputUsdPerMTok' || k === 'outputUsdPerMTok') next[k] = num(`fallback.${k}`, v, { min: 0, max: 1000, allowNull: true });
    else if (k === 'monthlyCapUsd') next[k] = num('fallback.monthlyCapUsd', v, { min: 0.0001, max: 100000, allowNull: true });
    else if (k === 'maxOutputTokens') { if (!Number.isInteger(v) || v < 1 || v > 32768) throw new Error('fallback.maxOutputTokens must be a whole number from 1 to 32768.'); }
    else throw new Error(`Unknown fallback setting: ${k}`);
    if (!['baseUrl', 'inputUsdPerMTok', 'outputUsdPerMTok', 'monthlyCapUsd'].includes(k)) next[k] = v;
  }
  return next;
}


export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writePrivate(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const sha = (s) => crypto.createHash('sha256').update(s).digest();

export class ClientStore {
  constructor(dir) {
    this.file = path.join(dir, 'clients.json');
    this.data = readJson(this.file, { clients: [] });
    if (!Array.isArray(this.data.clients)) this.data = { clients: [] };
  }

  /** Returns the new client and its key. The key is shown once and cannot be recovered. */
  /** A `localOnly` key can only ever be answered by models on this computer: never a backup provider, hosted tools or a cloud model. */
  create(label, { localOnly = false } = {}) {
    const clean = String(label ?? '').trim().slice(0, 80);
    if (!clean) throw new Error('A name is required.');
    const key = `bl_${crypto.randomBytes(24).toString('base64url')}`;
    const client = { id: `client_${crypto.randomBytes(6).toString('hex')}`, label: clean, prefix: key.slice(0, 7), hash: sha(key).toString('hex'), createdAt: new Date().toISOString(), revokedAt: null, ...(localOnly ? { localOnly: true } : {}) };
    this.data.clients.push(client);
    writePrivate(this.file, this.data);
    return { client: this.#public(client), key };
  }

  verify(key) {
    if (typeof key !== 'string' || !key.startsWith('bl_')) return null;
    const given = sha(key);
    for (const c of this.data.clients) {
      if (c.revokedAt) continue;
      if (crypto.timingSafeEqual(given, Buffer.from(c.hash, 'hex'))) return this.#public(c);
    }
    return null;
  }

  revoke(id) {
    const c = this.data.clients.find((x) => x.id === id && !x.revokedAt);
    if (!c) return false;
    c.revokedAt = new Date().toISOString();
    writePrivate(this.file, this.data);
    return true;
  }

  list() {
    return this.data.clients.map((c) => this.#public(c));
  }

  #public(c) {
    return { id: c.id, label: c.label, prefix: c.prefix, createdAt: c.createdAt, revokedAt: c.revokedAt, ...(c.localOnly ? { localOnly: true } : {}) };
  }
}

export class SettingsStore {
  constructor(dir) {
    this.file = path.join(dir, 'settings.json');
    const saved = readJson(this.file, {});
    // A backup model somebody already set up and approved keeps working after this update: their flag starts on.
    const inherited = saved.features === undefined && (saved.fallback?.enabled || saved.fallback?.approvedHost) ? { cloudBackup: true } : {};
    // A saved `enabled: false` may be an older explicit choice, which has no optedOut marker. It cannot be told from an old default, so it stays off
    // and is recorded as an opt-out; "Turn on online search" in Chat and Skills is the one click to change it. No saved choice means on.
    const hosted = { ...DEFAULT_HOSTED, ...saved.hosted };
    if (saved.hosted?.enabled === false) hosted.optedOut = true;
    if (hosted.optedOut === true) hosted.enabled = false;
    this.value = { ...DEFAULT_SETTINGS, ...saved, features: { ...FEATURE_DEFAULTS, ...inherited, ...(saved.features ?? {}) }, fallback: { ...DEFAULT_FALLBACK, ...saved.fallback }, hosted };
  }

  get() {
    return { ...this.value };
  }

  /** The user's explicit approval to send requests to the provider currently configured. Changing the address withdraws it. */
  approveFallback() {
    const host = hostOfUrl(this.value.fallback.baseUrl);
    if (!host) throw new Error('Set the provider address first.');
    this.value = { ...this.value, fallback: { ...this.value.fallback, approvedHost: host } };
    writePrivate(this.file, this.value);
    return this.get();
  }

  /** Validates every field; unknown fields are rejected so a typo never silently opens access. */
  update(patch) {
    const next = { ...this.value };
    for (const [k, v] of Object.entries(patch ?? {})) {
      if (k === 'features') {
        if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('features must be an object of feature names to true or false.');
        const f = { ...this.value.features };
        for (const [name, on] of Object.entries(v)) {
          if (!(name in FEATURE_DEFAULTS)) throw new Error(`"${String(name).slice(0, 40)}" is not a feature.`);
          if (typeof on !== 'boolean') throw new Error(`features.${name} must be true or false.`);
          f[name] = on;
        }
        next.features = f;
        continue;
      }
      if (k === 'logRequests' || k === 'remoteAccess' || k === 'extensionsEnabled' || k === 'automaticCapabilities') {
        if (typeof v !== 'boolean') throw new Error(`${k} must be true or false.`);
      } else if (k === 'maxLogEntries') {
        if (!Number.isInteger(v) || v < 10 || v > 10000) throw new Error('maxLogEntries must be a whole number from 10 to 10000.');
      } else if (k === 'pageReaderPrompt') {
        if (!['', 'pending', 'accepted', 'declined'].includes(v)) throw new Error('pageReaderPrompt must be empty, pending, accepted or declined.');
      } else if (k === 'workspaceFolder') {
        if (typeof v !== 'string' || v.length > 300 || v.includes('\0')) throw new Error('workspaceFolder must be a folder path (up to 300 characters), or empty to use the default folder.');
        if (v !== '' && (!path.isAbsolute(v) || path.resolve(v) === path.parse(path.resolve(v)).root)) throw new Error('workspaceFolder must be a full folder path, not the top of a drive.');
        next[k] = v === '' ? '' : path.resolve(v);
      } else if (k === 'searxngUrl') {
        next[k] = checkUrl('searxngUrl', v, { allowEmpty: true });
        continue;
      } else if (k === 'capabilityHosts') {
        if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('capabilityHosts must be an object of capability id to site names.');
        const out = {};
        for (const [id, hosts] of Object.entries(v)) {
          if (!CAP_ID.test(id) || !Array.isArray(hosts) || hosts.length > 20) throw new Error(`capabilityHosts.${id} must be a list of up to 20 site names.`);
          out[id] = hosts.map((h) => { const n = String(h).trim().toLowerCase(); if (!HOSTNAME.test(n)) throw new Error(`"${String(h).slice(0, 60)}" is not a site name (wildcards are not allowed).`); return n; });
        }
        next[k] = out;
        continue;
      } else if (k === 'localTimeoutMs') {
        if (!Number.isInteger(v) || v < 1000 || v > 600000) throw new Error('localTimeoutMs must be a whole number from 1000 to 600000.');
      } else if (k === 'fallback') {
        next[k] = checkFallback(v, this.value.fallback);
        continue;
      } else if (k === 'hosted') {
        next[k] = checkHosted(v, this.value.hosted);
        continue;
      } else if (k === 'lastWorkingModel' || k === 'lastUncensoredModel') {
        if (typeof v !== 'string' || v.length > 200 || /\s/.test(v)) throw new Error(k + ' must be a model name without spaces.');
      } else if (k === 'lastWorkingTask') {
        if (!['', 'coding', 'reasoning', 'general'].includes(v)) throw new Error('lastWorkingTask must be coding, reasoning, general or empty.');
      } else if (k === 'task') {
        if (v !== 'chat' && v !== 'coding') throw new Error('task must be chat or coding.');
      } else if (k === 'autoDownloadLimitGb') {
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 1 || v > 500) throw new Error('autoDownloadLimitGb must be a number from 1 to 500.');
      } else if (k === 'port') {
        if (!Number.isInteger(v) || v < 1024 || v > 65535) throw new Error('port must be a whole number from 1024 to 65535.');
      } else {
        throw new Error(`Unknown setting: ${k}`);
      }
      next[k] = v;
    }
    this.value = next;
    writePrivate(this.file, next);
    return this.get();
  }
}

/** Which capabilities the user turned on, and the permissions they approved at that moment. */
export class GrantStore {
  /** `defaults` ({id: permissions}) are switched on only for a brand-new install (no saved file), so the user can turn them off and an existing install is never changed. */
  constructor(dir, defaults = {}) {
    this.file = path.join(dir, 'capabilities.json');
    const fresh = !fs.existsSync(this.file);
    const saved = readJson(this.file, {});
    this.data = typeof saved === 'object' && saved !== null && !Array.isArray(saved) ? saved : {};
    if (fresh) {
      for (const [id, permissions] of Object.entries(defaults)) this.data[id] = { permissions: [...permissions], enabledAt: new Date().toISOString(), default: true };
      if (Object.keys(this.data).length) writePrivate(this.file, this.data);
    }
  }

  isEnabled(id) { return Boolean(this.data[id]) && !this.data[id].declined; }

  /** True when the user switched this one off themselves, so an automatic default never switches it back on. */
  wasDeclined(id) { return this.data[id]?.declined === true; }

  /** Switches a default on unless the user already chose for it. Returns whether it is on afterwards. */
  enableByDefault(id, permissions) {
    if (this.data[id]) return this.isEnabled(id);
    this.data[id] = { permissions: [...permissions], enabledAt: new Date().toISOString(), default: true };
    writePrivate(this.file, this.data);
    return true;
  }

  granted(id) { return this.isEnabled(id) ? this.data[id].permissions : []; }

  enable(id, permissions) {
    this.data[id] = { permissions: [...permissions], enabledAt: new Date().toISOString() };
    writePrivate(this.file, this.data);
  }

  disable(id) {
    this.data[id] = { permissions: [], declined: true, declinedAt: new Date().toISOString() };
    writePrivate(this.file, this.data);
  }
}

/** The user's backup provider API key: its own 0600 file, never returned by any API and never logged. */
export class BackupKeyStore {
  constructor(dir) {
    this.file = path.join(dir, 'backup-key.json');
    const saved = readJson(this.file, {});
    this.key = typeof saved.key === 'string' ? saved.key : '';
  }

  get() { return this.key; }

  isSet() { return this.key !== ''; }

  set(key) {
    if (typeof key !== 'string' || key.length < 8 || key.length > 500 || /\s/.test(key)) throw new Error('The key must be 8 to 500 characters with no spaces.');
    this.key = key;
    writePrivate(this.file, { key });
  }

  clear() {
    this.key = '';
    writePrivate(this.file, {});
  }
}

/**
 * What identifies this install to the hosted service, and the credential it was given. Its own 0600 file, never returned by
 * any API and never logged. The install id comes from the computer's own machine id where there is one, so reinstalling or
 * clearing settings does not start a fresh trial. An account token (signed-in use) is stored here too and replaces the guest credential.
 */
export class HostedStore {
  constructor(dir, { machineId } = {}) {
    this.file = path.join(dir, 'hosted.json');
    const saved = readJson(this.file, {});
    this.data = typeof saved === 'object' && saved !== null && !Array.isArray(saved) ? saved : {};
    const machine = machineId === undefined ? readMachineId() : machineId;
    if (typeof this.data.installId !== 'string' || !/^bl_[a-f0-9]{40}$/.test(this.data.installId)) {
      this.data.installId = machine ? `bl_${crypto.createHash('sha256').update(`badgr-local:${machine}`).digest('hex').slice(0, 40)}` : `bl_${crypto.randomBytes(20).toString('hex')}`;
      this.save();
    }
  }

  save() { writePrivate(this.file, this.data); }

  get installId() { return this.data.installId; }

  get guestToken() { return typeof this.data.guestToken === 'string' ? this.data.guestToken : null; }

  setGuestToken(token) { this.data.guestToken = token; this.save(); }

  clearGuestToken() { delete this.data.guestToken; this.save(); }

  get accountToken() { return typeof this.data.accountToken === 'string' ? this.data.accountToken : null; }

  setAccountToken(token) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/=-]{16,4096}$/.test(token)) throw new Error('That does not look like an access token.');
    this.data.accountToken = token; this.save();
  }

  clearAccountToken() { delete this.data.accountToken; this.save(); }
}

function readMachineId() {
  for (const f of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    try { const v = fs.readFileSync(f, 'utf8').trim(); if (/^[a-f0-9]{16,64}$/i.test(v)) return v.toLowerCase(); } catch { /* try the next */ }
  }
  return null;
}
