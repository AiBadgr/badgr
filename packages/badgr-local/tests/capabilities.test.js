/** Unit tests: capability contract enforcement, guarded HTTP, built-in capabilities, spend ledger, settings validation. */
import { describe, it, expect } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CapabilityRegistry, CapabilityError, validateArgs, tidyModelArgs } from '../src/capabilities.js';
import { guardedGet, createHttp, isPrivateAddress, HttpGuardError } from '../src/guardedHttp.js';
import { webSearch } from '../src/builtin/webSearch.js';
import { webReader, htmlToText } from '../src/builtin/webReader.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { SpendLedger, fallbackMissing } from '../src/fallback.js';
import { SettingsStore } from '../src/config.js';
import sample from '../examples/word-count.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-cap-'));
const cap = (over = {}) => ({ id: 'echo_tool', description: 'Echo.', inputSchema: { type: 'object', properties: { text: { type: 'string', maxLength: 10 } }, required: ['text'] }, permissions: [], execute: async ({ text }) => ({ ok: true, result: { text } }), ...over });
const on = { enabled: true, granted: [] };

describe('registry contract', () => {
  it('registers, lists and invokes the sample community capability', async () => {
    const r = new CapabilityRegistry();
    r.register(sample, { source: 'extension' });
    expect(r.list()[0]).toMatchObject({ id: 'word_count', permissions: [], source: 'extension' });
    expect(await r.invoke('word_count', { text: 'one two three' }, on)).toMatchObject({ ok: true, result: { words: 3 } });
  });

  it('refuses a capability that declares an unknown permission, a bad id or a duplicate', () => {
    const r = new CapabilityRegistry();
    expect(() => r.register(cap({ permissions: ['filesystem:write'] }))).toThrow(CapabilityError);
    expect(() => r.register(cap({ id: 'Bad-Id' }))).toThrow(CapabilityError);
    r.register(cap());
    expect(() => r.register(cap())).toThrow(/already registered/);
  });

  it('denies disabled, unknown, ungranted and malformed calls without running the handler', async () => {
    let ran = 0;
    const r = new CapabilityRegistry();
    r.register(cap({ permissions: ['network:http'], execute: async () => { ran += 1; return { ok: true, result: {} }; } }));
    expect((await r.invoke('echo_tool', { text: 'x' }, { enabled: false, granted: ['network:http'] })).error.code).toBe('capability_disabled');
    expect((await r.invoke('nope_tool', {}, on)).error.code).toBe('unknown_capability');
    expect((await r.invoke('echo_tool', { text: 'x' }, { enabled: true, granted: [] })).error.code).toBe('permission_denied');
    expect((await r.invoke('echo_tool', { text: 'x', extra: 1 }, { enabled: true, granted: ['network:http'] })).error.code).toBe('invalid_arguments');
    expect((await r.invoke('echo_tool', { text: 'way too long for the schema' }, { enabled: true, granted: ['network:http'] })).error.code).toBe('invalid_arguments');
    expect(ran).toBe(0);
  });

  it('hands over only the services the granted permissions name', async () => {
    const r = new CapabilityRegistry();
    r.register(cap({ id: 'no_net', execute: async (_a, ctx) => ({ ok: true, result: { http: 'http' in ctx } }) }));
    r.register(cap({ id: 'with_net', permissions: ['network:http'], execute: async (_a, ctx) => ({ ok: true, result: { http: typeof ctx.http?.get } }) }));
    const services = { http: { get() {} } };
    expect((await r.invoke('no_net', { text: 'x' }, { ...on, services })).result.http).toBe(false);
    expect((await r.invoke('with_net', { text: 'x' }, { enabled: true, granted: ['network:http'], services })).result.http).toBe('function');
  });

  it('turns a throwing, slow, oversized or non-conforming handler into a structured error', async () => {
    const r = new CapabilityRegistry({ timeoutMs: 30, maxResultBytes: 50 });
    r.register(cap({ id: 'boom_tool', execute: async () => { throw new Error('secret path /home/x'); } }));
    r.register(cap({ id: 'slow_tool', execute: () => new Promise(() => {}) }));
    r.register(cap({ id: 'big_tool', execute: async () => ({ ok: true, result: 'x'.repeat(200) }) }));
    r.register(cap({ id: 'odd_tool', execute: async () => 'nope' }));
    const boom = await r.invoke('boom_tool', { text: 'x' }, on);
    expect(boom.error.code).toBe('capability_failed');
    expect(JSON.stringify(boom)).not.toContain('secret');
    expect((await r.invoke('slow_tool', { text: 'x' }, on)).error.code).toBe('timeout');
    expect((await r.invoke('big_tool', { text: 'x' }, on)).error.code).toBe('result_too_large');
    expect((await r.invoke('odd_tool', { text: 'x' }, on)).error.code).toBe('invalid_result');
  });

  it('validateArgs checks types and ranges', () => {
    const schema = { type: 'object', properties: { n: { type: 'integer', minimum: 1, maximum: 3 } }, required: ['n'] };
    expect(validateArgs(schema, { n: 2 })).toBeNull();
    expect(validateArgs(schema, { n: 9 })).toMatch(/range/);
    expect(validateArgs(schema, { n: '2' })).toMatch(/integer/);
    expect(validateArgs(schema, [])).toMatch(/object/);
  });
});

describe('guarded http', () => {
  it('classifies private and public addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.4', '172.16.0.1', '169.254.169.254', '::1', '::ffff:127.0.0.1', 'fd00::1']) expect(isPrivateAddress(ip)).toBe(true);
    for (const ip of ['8.8.8.8', '93.184.216.34', '2606:4700::1111']) expect(isPrivateAddress(ip)).toBe(false);
  });

  it('refuses loopback, non-http schemes and credentials by default', async () => {
    await expect(guardedGet('http://127.0.0.1:9/')).rejects.toMatchObject({ code: 'private_address' });
    await expect(guardedGet('http://localhost:9/')).rejects.toMatchObject({ code: 'private_address' });
    await expect(guardedGet('file:///etc/passwd')).rejects.toMatchObject({ code: 'unsupported_scheme' });
    await expect(guardedGet('http://user:pw@example.com/')).rejects.toMatchObject({ code: 'invalid_url' });
  });

  it('enforces the host list, size cap and redirect re-checks', async () => {
    const hits = [];
    const srv = http.createServer((req, res) => {
      hits.push(req.url);
      if (req.url === '/big') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('x'.repeat(5000)); }
      if (req.url === '/out') { res.writeHead(302, { location: 'http://other.invalid/' }); return res.end(); }
      res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok');
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const open = createHttp(() => ({ hosts: ['127.0.0.1'], allowPrivate: true }), { maxBytes: 1000 });
    expect((await open.get(`${base}/big`)).truncated).toBe(true);
    await expect(open.get(`${base}/out`)).rejects.toMatchObject({ code: 'host_not_allowed' });
    const closed = createHttp(() => ({ hosts: ['example.com'], allowPrivate: true }));
    await expect(closed.get(`${base}/`)).rejects.toMatchObject({ code: 'host_not_allowed' });
    const noPrivate = createHttp(() => ({ hosts: ['127.0.0.1'], allowPrivate: false }));
    await expect(noPrivate.get(`${base}/`)).rejects.toBeInstanceOf(HttpGuardError);
    srv.close();
  });
  it('a request that throws while being built is refused, and nothing crashes later', async () => {
    // a header value with a line break makes http.request throw synchronously
    await expect(guardedGet('http://example.com/', { accept: 'a\nb', timeoutMs: 50 })).rejects.toMatchObject({ code: 'unreachable' });
    await new Promise((r) => setTimeout(r, 150)); // the old timer would throw an uncaught ReferenceError here
  });

});

describe('built-in capabilities', () => {
  const ctxFor = (text, status = 200, extra = {}) => ({ config: { searxngUrl: 'http://s.example' }, run: { sourceUrls: new Set() }, http: { get: async () => ({ status, contentType: 'application/json', text, truncated: false }) }, ...extra });

  it('web_search returns bounded results, drops bad entries and records sources', async () => {
    const results = Array.from({ length: 20 }, (_, i) => ({ title: `T${i}`, url: `https://e.com/${i}`, content: 'c'.repeat(900) }));
    results.unshift({ title: 'bad', url: 'javascript:alert(1)' });
    const ctx = ctxFor(JSON.stringify({ results }));
    const r = await webSearch.execute({ query: 'q', limit: 3 }, ctx);
    expect(r.result.results).toHaveLength(3);
    expect(r.result.results[0].url).toBe('https://e.com/0');
    expect(r.result.results[0].snippet.length).toBe(400);
    expect(ctx.run.sourceUrls.size).toBe(3);
  });

  it('web_search reports a clear error when unconfigured, unreachable, JSON-disabled or invalid', async () => {
    expect((await webSearch.execute({ query: 'q' }, ctxFor('{}', 200, { config: {} }))).error.code).toBe('not_configured');
    expect((await webSearch.execute({ query: 'q' }, ctxFor('', 200, { http: { get: async () => { throw new HttpGuardError('unreachable', 'x'); } } }))).error.code).toBe('searxng_unavailable');
    expect((await webSearch.execute({ query: 'q' }, ctxFor('', 403))).error.code).toBe('searxng_json_disabled');
    expect((await webSearch.execute({ query: 'q' }, ctxFor('', 500))).error.code).toBe('searxng_unavailable');
    expect((await webSearch.execute({ query: 'q' }, ctxFor('<html>'))).error.code).toBe('searxng_invalid_response');
    expect((await webSearch.execute({ query: 'q' }, ctxFor('{"results":"no"}'))).error.code).toBe('searxng_invalid_response');
  });

  it('web_read_page returns page text, and refuses non-text content', async () => {
    const page = '<html><head><title>Hi &amp; bye</title><script>evil()</script></head><body><h1>Hello</h1><p>World</p></body></html>';
    const ok = await webReader.execute({ url: 'https://e.com/a' }, ctxFor(page, 200, { http: { get: async () => ({ status: 200, contentType: 'text/html; charset=utf-8', text: page, truncated: false }) } }));
    expect(ok.result).toMatchObject({ title: 'Hi & bye', truncated: false });
    expect(ok.result.text).toContain('Hello');
    expect(ok.result.text).not.toContain('evil');
    const bin = await webReader.execute({ url: 'https://e.com/a' }, ctxFor('', 200, { http: { get: async () => ({ status: 200, contentType: 'application/pdf', text: '', truncated: false }) } }));
    expect(bin.error.code).toBe('unsupported_content');
    expect(htmlToText('<p>a</p><p>b</p>').text).toBe('a\nb');
  });
});

describe('spend ledger and settings', () => {
  it('holds worst-case cost so concurrent reservations cannot exceed the cap, and resets each month', () => {
    let t = Date.UTC(2026, 11, 1);
    const l = new SpendLedger(tmp(), () => t);
    const a = l.reserve(0.6, 1);
    expect(l.reserve(0.6, 1)).toBeNull();
    l.settle(a, 0.2);
    expect(l.spentUsd()).toBe(0.2);
    expect(l.reserve(0.8, 1)).not.toBeNull();
    t = Date.UTC(2027, 0, 2);
    expect(l.spentUsd()).toBe(0);
  });

  it('separate processes cannot both pass the limit, because holds are shared and atomic', async () => {
    const dir = tmp();
    const run = promisify(execFile);
    const results = await Promise.all(Array.from({ length: 8 }, () => run(process.execPath, [fileURLToPath(new URL('./helpers/reserve.mjs', import.meta.url)), dir, '0.3', '1'])));
    expect(results.filter((r) => r.stdout === 'held')).toHaveLength(3); // 3 x 0.3 fits under 1, a fourth would not
    expect(results.filter((r) => r.stdout === 'refused')).toHaveLength(5);
  });

  it('keeps a crashed holder counted until its hold expires, then frees it', () => {
    let t = Date.UTC(2026, 11, 1);
    const dir = tmp();
    const a = new SpendLedger(dir, () => t);
    expect(a.reserve(0.9, 1)).not.toBeNull(); // never settled: the process "crashed"
    const b = new SpendLedger(dir, () => t);
    expect(b.reserve(0.2, 1)).toBeNull();
    t += 121000;
    expect(b.reserve(0.2, 1)).not.toBeNull();
  });

  it('fails closed when the reservation cannot be written, and never creates a lock file', () => {
    const dir = tmp();
    const l = new SpendLedger(dir, undefined, { append: () => { throw new Error('disk full'); } });
    expect(l.reserve(0.01, 5)).toBeNull();
    expect(new SpendLedger(dir).spentUsd()).toBe(0);
    new SpendLedger(dir).reserve(0.01, 5);
    expect(fs.readdirSync(dir).filter((f) => /lock/.test(f))).toEqual([]);
  });

  it('keeps a failed settlement, keeps its hold counting, and writes it before the next reservation', () => {
    const dir = tmp();
    let failing = false;
    const l = new SpendLedger(dir, () => Date.UTC(2026, 11, 1), { append: (f, d, o) => { if (failing) throw new Error('disk full'); fs.appendFileSync(f, d, o); } });
    const t = l.reserve(0.5, 1);
    failing = true;
    l.settle(t, 0.4);
    expect(l.pending).toHaveLength(1);
    expect(l.spentUsd()).toBe(0); // not written yet: the 0.5 hold still counts
    expect(l.reserve(0.6, 1)).toBeNull(); // and nothing new is allowed while the write keeps failing
    failing = false;
    expect(l.reserve(0.5, 1)).not.toBeNull(); // settlement flushed first: 0.4 spent + 0.5 held fits
    expect(l.pending).toHaveLength(0);
    expect(l.spentUsd()).toBe(0.4);
  });

  it('treats a torn or garbage line as a damaged record and fails closed (see spend-recovery.test.js)', () => {
    const dir = tmp();
    const l = new SpendLedger(dir, () => Date.UTC(2026, 11, 1));
    l.settle(l.reserve(0.1, 1), 0.1);
    fs.appendFileSync(path.join(dir, 'spend-2026-12.jsonl'), '{"t":"s","id":"x","actu\n');
    expect(l.spentUsd()).toBeNull();
    expect(l.reserve(0.5, 1)).toBeNull();
  });

  it('many processes reserving and settling at once lose no update and never pass the limit', async () => {
    const dir = tmp();
    const run = promisify(execFile);
    const script = fileURLToPath(new URL('./helpers/reserve.mjs', import.meta.url));
    const results = await Promise.all(Array.from({ length: 16 }, () => run(process.execPath, [script, dir, '0.09', '1', '0.09'])));
    const held = results.filter((r) => r.stdout === 'held').length;
    expect(held).toBe(11); // 11 x 0.09 = 0.99 fits under 1, a twelfth cannot, whatever the order
    expect(held + results.filter((r) => r.stdout === 'refused').length).toBe(16);
    expect(new SpendLedger(dir).spentUsd()).toBeCloseTo(0.99, 6); // every settlement counted exactly once
    expect(fs.readdirSync(dir).filter((f) => /lock/.test(f))).toEqual([]);
  });

  it('persists spend and survives a restart', () => {
    const dir = tmp();
    const l = new SpendLedger(dir, () => Date.UTC(2026, 11, 1));
    l.settle(l.reserve(0.1, 1), 0.1);
    expect(new SpendLedger(dir, () => Date.UTC(2026, 11, 1)).spentUsd()).toBe(0.1);
  });

  it('fallback needs key, address, model, prices and a monthly limit before it can run', () => {
    expect(fallbackMissing({ baseUrl: '', model: '', inputUsdPerMTok: null, outputUsdPerMTok: null, monthlyCapUsd: null, approvedHost: '' }, false)).toEqual(['api key', 'address', 'model', 'prices', 'monthly limit', 'your approval']);
    const ready = { baseUrl: 'https://a.example/v1', model: 'm', inputUsdPerMTok: 1, outputUsdPerMTok: 2, monthlyCapUsd: 5, approvedHost: 'a.example' };
    expect(fallbackMissing(ready, true)).toEqual([]);
    expect(fallbackMissing({ ...ready, approvedHost: 'b.example' }, true)).toEqual(['your approval']);
  });

  it('validates new settings and rejects unsafe values', () => {
    const s = new SettingsStore(tmp());
    expect(s.update({ searxngUrl: 'http://127.0.0.1:8080/' }).searxngUrl).toBe('http://127.0.0.1:8080');
    expect(() => s.update({ searxngUrl: 'ftp://x' })).toThrow();
    expect(() => s.update({ searxngUrl: 'http://u:p@x.com' })).toThrow();
    expect(() => s.update({ capabilityHosts: { web_read_page: ['*.com'] } })).toThrow(/wildcards/);
    expect(s.update({ capabilityHosts: { web_read_page: ['Docs.Example.com'] } }).capabilityHosts.web_read_page).toEqual(['docs.example.com']);
    expect(() => s.update({ fallback: { baseUrl: 'http://api.evil.com' } })).toThrow(/https/);
    expect(() => s.update({ fallback: { monthlyCapUsd: 0 } })).toThrow();
    expect(() => s.update({ fallback: { apiKey: 'sk-secret' } })).toThrow(/Unknown fallback/);
    expect(s.update({ fallback: { enabled: true, model: 'gpt-x', monthlyCapUsd: 5 } }).fallback).toMatchObject({ enabled: true, model: 'gpt-x', monthlyCapUsd: 5, maxOutputTokens: 1024 });
  });
});

describe('tidyModelArgs (arguments a model chose)', () => {
  const schema = { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 300 }, limit: { type: 'integer', minimum: 1, maximum: 10 }, deep: { type: 'boolean' } }, required: ['query'] };
  it('drops an optional argument that copies the schema, as qwen2.5:3b did', () => {
    expect(tidyModelArgs(schema, { query: 'RTX 4090', limit: { maximum: 10, minimum: 1 } })).toEqual({ query: 'RTX 4090' });
  });
  it('turns "1" into 1, as llama3.2 sent', () => {
    expect(tidyModelArgs(schema, { limit: '1', query: 'x' })).toEqual({ limit: 1, query: 'x' });
    expect(tidyModelArgs(schema, { query: 'x', deep: 'true' })).toEqual({ query: 'x', deep: true });
  });
  it('drops an optional number that is out of range, so the default applies', () => {
    expect(tidyModelArgs(schema, { query: 'x', limit: 500 })).toEqual({ query: 'x' });
  });
  it('stays strict about required and unknown arguments', () => {
    expect(validateArgs(schema, tidyModelArgs(schema, { limit: 3 }))).toMatch(/Missing argument: query/);
    expect(validateArgs(schema, tidyModelArgs(schema, { query: { text: 'x' } }))).toMatch(/query must be a string/);
    expect(validateArgs(schema, tidyModelArgs(schema, { query: 'x', secret: 'y' }))).toMatch(/Unknown argument: secret/);
  });
  it('does not change what a direct API call must send', () => {
    expect(validateArgs(schema, { query: 'x', limit: '1' })).toMatch(/integer/);
  });
  it('never mutates its input and leaves non-objects alone', () => {
    const a = { query: 'x', limit: '2' };
    tidyModelArgs(schema, a);
    expect(a).toEqual({ query: 'x', limit: '2' });
    expect(tidyModelArgs(schema, [])).toEqual([]);
  });
});
