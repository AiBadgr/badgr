/**
 * The capability contract: a small, open interface for things a local model may do besides chat.
 *
 *   {
 *     id: 'word_count',                       // ^[a-z][a-z0-9_]{2,39}$ (also the model-facing tool name)
 *     description: 'Counts words in text.',
 *     inputSchema: { type: 'object', properties: { text: { type: 'string', maxLength: 5000 } }, required: ['text'] },
 *     permissions: [],                        // from KNOWN_PERMISSIONS only; anything else cannot be registered
 *     async execute(args, ctx) { return { ok: true, result: { words: 3 } }; }   // or { ok: false, error: { code, message } }
 *   }
 *
 * Enforcement (the runtime, not the capability's own claim):
 *  - it runs only if the user enabled it, and only if the user's grant covers every permission it declares;
 *  - arguments are validated against its schema first (unknown fields rejected);
 *  - the handler is given ONLY the services its granted permissions name: `ctx.http` for 'network:http' (host-listed,
 *    private addresses refused, bounded), plus read-only `ctx.config` and `ctx.run`. No fetch, fs or process is passed;
 *  - time and result size are bounded and every failure is returned as a structured error.
 * Extensions are never imported into this process. They run in a restricted child process (extensionHost.js) and only when
 * the user turned extensions on. Built-in capabilities are trusted code and run here.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HttpGuardError } from './guardedHttp.js';

export const KNOWN_PERMISSIONS = Object.freeze({
  'network:http': 'Make read-only web requests (GET) only to the sites listed for it',
  'hosted:mcp': 'Send only the values this tool needs (for example your search words or a page address) to Badgr hosted tools over the internet. Your messages, files and model are not sent',
  'files:read': 'Read files inside your chosen Badgr folder only. Nothing is uploaded',
  'files:write': 'Create and change files inside your chosen Badgr folder only',
  'code:run': 'Run code on this computer in a locked-down sandbox: no internet, no access to your files, limited time and memory',
  'process:local': 'Run an offline program installed on this computer (PDF text, text recognition or speech) on files in your chosen folder. Nothing is uploaded',
  'db:read': 'Read SQLite database files inside your chosen folder, read-only',
  'model:vision': 'Send an image from your chosen folder to your local model on this computer',
  'system:read': 'Read usage figures and machine load on this computer',
});
const PERMISSION_SERVICE = { 'network:http': 'http', 'hosted:mcp': 'hosted', 'files:read': 'files', 'files:write': 'files', 'code:run': 'sandbox', 'process:local': 'proc', 'db:read': 'db', 'model:vision': 'vision', 'system:read': 'system' };
const ID = /^[a-z][a-z0-9_]{2,39}$/;
const TYPES = new Set(['string', 'integer', 'number', 'boolean']);
const MAX_ARGS_BYTES = 8192;
const MAX_ARGS_BYTES_LIMIT = 262144;   // a capability may ask for more (code, file content) but never more than this

export class CapabilityError extends Error {}

function checkSchema(schema) {
  if (schema?.type !== 'object' || typeof schema.properties !== 'object' || schema.properties === null) throw new CapabilityError('inputSchema must be {type:"object", properties:{...}}.');
  for (const [k, p] of Object.entries(schema.properties)) if (!TYPES.has(p?.type)) throw new CapabilityError(`inputSchema property "${k}" must have type string, integer, number or boolean.`);
  for (const r of schema.required ?? []) if (!(r in schema.properties)) throw new CapabilityError(`inputSchema requires unknown property "${r}".`);
}

/** Returns an error message or null. Supports the small subset checkSchema allows. */
export function validateArgs(schema, args, maxBytes = MAX_ARGS_BYTES) {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return 'Arguments must be a JSON object.';
  if (Buffer.byteLength(JSON.stringify(args)) > maxBytes) return 'Arguments are too large.';
  for (const k of Object.keys(args)) if (!(k in schema.properties)) return `Unknown argument: ${k}.`;
  for (const r of schema.required ?? []) if (args[r] === undefined) return `Missing argument: ${r}.`;
  for (const [k, v] of Object.entries(args)) {
    const p = schema.properties[k];
    const ok = p.type === 'integer' ? Number.isInteger(v) : p.type === 'number' ? Number.isFinite(v) : typeof v === p.type;
    if (!ok) return `Argument ${k} must be a ${p.type}.`;
    if (p.type === 'string' && ((p.minLength && v.length < p.minLength) || (p.maxLength && v.length > p.maxLength))) return `Argument ${k} has the wrong length.`;
    if ((p.type === 'integer' || p.type === 'number') && ((p.minimum !== undefined && v < p.minimum) || (p.maximum !== undefined && v > p.maximum))) return `Argument ${k} is out of range.`;
    if (p.enum && !p.enum.includes(v)) return `Argument ${k} is not an allowed value.`;
  }
  return null;
}

/**
 * For arguments a MODEL chose. Small models fill optional fields badly: they copy the schema back ({"maximum":10,
 * "minimum":1}) or send "1" for 1. Numbers and booleans sent as text are converted, and an optional argument that is
 * still invalid is dropped so its default applies. Required arguments, unknown arguments and direct API calls stay strict.
 */
export function tidyModelArgs(schema, args) {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return args;
  const required = schema.required ?? [];
  const out = {};
  for (const [k, original] of Object.entries(args)) {
    const p = schema.properties[k];
    if (!p) { out[k] = original; continue; }
    let v = original;
    if ((p.type === 'integer' || p.type === 'number') && typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) v = Number(v);
    if (p.type === 'boolean' && (v === 'true' || v === 'false')) v = v === 'true';
    if (!required.includes(k) && validateArgs({ type: 'object', properties: { [k]: p } }, { [k]: v }) !== null) continue;
    out[k] = v;
  }
  return out;
}

const fail = (code, message) => ({ ok: false, error: { code, message } });

export class CapabilityRegistry {
  constructor({ timeoutMs = 15000, maxResultBytes = 32768 } = {}) {
    this.timeoutMs = timeoutMs;
    this.maxResultBytes = maxResultBytes;
    this.caps = new Map();
    this.loadErrors = [];
  }

  register(cap, { source = 'builtin' } = {}) {
    if (!ID.test(cap?.id ?? '')) throw new CapabilityError('Capability id must be lowercase letters, digits and underscores (3 to 40 characters).');
    if (this.caps.has(cap.id)) throw new CapabilityError(`Capability ${cap.id} is already registered.`);
    if (typeof cap.description !== 'string' || !cap.description.trim() || cap.description.length > 300) throw new CapabilityError('description is required (up to 300 characters).');
    if (typeof cap.execute !== 'function') throw new CapabilityError('execute must be a function.');
    if (!Array.isArray(cap.permissions)) throw new CapabilityError('permissions must be an array.');
    for (const p of cap.permissions) if (!(p in KNOWN_PERMISSIONS)) throw new CapabilityError(`Unknown permission: ${String(p)}. Allowed: ${Object.keys(KNOWN_PERMISSIONS).join(', ') || 'none'}.`);
    checkSchema(cap.inputSchema);
    if (cap.maxArgsBytes !== undefined && !(Number.isInteger(cap.maxArgsBytes) && cap.maxArgsBytes >= MAX_ARGS_BYTES && cap.maxArgsBytes <= MAX_ARGS_BYTES_LIMIT)) throw new CapabilityError('maxArgsBytes is out of range.');
    this.caps.set(cap.id, { id: cap.id, title: typeof cap.title === 'string' ? cap.title.slice(0, 60) : undefined, description: cap.description.trim(), inputSchema: cap.inputSchema, permissions: [...cap.permissions], execute: cap.execute, maxArgsBytes: cap.maxArgsBytes ?? MAX_ARGS_BYTES, source });
  }

  get(id) { return this.caps.get(id); }

  /** Removes a capability (used when a hosted tool is no longer offered). Returns whether it existed. */
  unregister(id) { return this.caps.delete(id); }

  list() {
    return [...this.caps.values()].map(({ id, title, description, inputSchema, permissions, source }) => ({ id, ...(title ? { title } : {}), description, inputSchema, permissions, source }));
  }

  /**
   * Registers the `*.mjs` files in the user's extensions folder. `load(file)` must return a capability WITHOUT importing the
   * file into this process (see extensionHost.js). A bad file is recorded and skipped, never fatal.
   */
  async loadExtensions(dir, load) {
    let names = [];
    try { names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.mjs')).map((e) => e.name).sort(); } catch { return; }
    for (const name of names) {
      try {
        this.register(await load(path.join(dir, name)), { source: 'extension' });
      } catch (e) {
        this.loadErrors.push({ file: name, message: String(e?.message ?? e).slice(0, 200) });
      }
    }
  }

  /**
   * @param ctxParts  {services: {http}, config, run}: services are handed over only if the matching permission is granted.
   * Returns {ok:true, result} or {ok:false, error:{code,message}}, plus ms.
   */
  /** Arguments as a model sent them, made usable where that is safe (see tidyModelArgs). */
  tidyModelArgs(id, args) {
    const cap = this.caps.get(id);
    return cap ? tidyModelArgs(cap.inputSchema, args) : args;
  }

  async invoke(id, args, { enabled, granted = [], services = {}, config = {}, run = {} } = {}) {
    const started = Date.now();
    const done = (r) => ({ ...r, ms: Date.now() - started });
    const cap = this.caps.get(id);
    if (!cap) return done(fail('unknown_capability', `There is no capability named ${String(id).slice(0, 60)}.`));
    if (!enabled) return done(fail('capability_disabled', `${id} is turned off. Turn it on in Badgr Local settings.`));
    const missing = cap.permissions.filter((p) => !granted.includes(p));
    if (missing.length) return done(fail('permission_denied', `${id} needs permission that was not granted: ${missing.join(', ')}. Turn it off and on again to review it.`));
    const bad = validateArgs(cap.inputSchema, args, cap.maxArgsBytes);
    if (bad) return done(fail('invalid_arguments', bad));

    const ctx = Object.freeze({ config: Object.freeze({ ...config }), run, ...Object.fromEntries(cap.permissions.map((p) => [PERMISSION_SERVICE[p], services[PERMISSION_SERVICE[p]]])) });
    let timer;
    try {
      const out = await Promise.race([
        Promise.resolve(cap.execute(JSON.parse(JSON.stringify(args)), ctx)),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new CapabilityError('timeout')), this.timeoutMs); }),
      ]);
      if (out?.ok === true && 'result' in out) {
        if (Buffer.byteLength(JSON.stringify(out.result) ?? '') > this.maxResultBytes) return done(fail('result_too_large', `${id} returned more than ${this.maxResultBytes} bytes.`));
        return done({ ok: true, result: out.result });
      }
      if (out?.ok === false && typeof out.error?.code === 'string' && typeof out.error?.message === 'string') return done(fail(out.error.code.slice(0, 60), out.error.message.slice(0, 300)));
      return done(fail('invalid_result', `${id} returned a result that does not follow the contract.`));
    } catch (e) {
      if (e instanceof HttpGuardError) return done(fail(e.code, e.message));
      if (e instanceof CapabilityError && e.message === 'timeout') return done(fail('timeout', `${id} took longer than ${this.timeoutMs / 1000} seconds.`));
      return done(fail('capability_failed', `${id} failed.`));
    } finally {
      clearTimeout(timer);
    }
  }
}
