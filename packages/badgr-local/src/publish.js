/**
 * Publishing a saved benchmark to Badgr's community results. Nothing here runs unless the person presses Publish after
 * seeing exactly what will be sent. The payload is built field by field from the saved run: no hostname, path, prompt,
 * answer, error text or machine id can reach it. The delete token is made on this computer and saved before sending, so
 * a retry gives the same result and the person can always delete it. A failure leaves the saved benchmark as it was.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { GIB } from './units.js';

export const DEFAULT_COMMUNITY_URL = 'https://aibadgr.com';
const PUBLIC_MODEL = /^(hf\.co\/[A-Za-z0-9][\w.-]{0,95}\/[A-Za-z0-9][\w.-]{0,95}(:[\w.-]{1,64})?|[a-z0-9][a-z0-9._-]{0,63}(:[\w.-]{1,64})?)$/;
const EVAL_NAMES = ['gsm8k', 'mmlu', 'ifeval'];
const TASKS = ['coding', 'reasoning', 'general'];

const label = (v) => String(v ?? '').replace(/[^\w .()[\]@+,:#=-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || undefined;
const count = (v) => (Number.isInteger(v) && v >= 0 ? v : undefined);
const figure = (v) => (Number.isFinite(v) && v >= 0 ? v : undefined);
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));
const hex = (v) => (/^(sha256:)?[a-f0-9]{12,64}$/.test(v ?? '') ? v : undefined);

function scoresOf(row) {
  const out = {};
  for (const name of EVAL_NAMES) {
    const e = row.evals?.[name];
    if (e && e.n > 0 && e.n === e.of) out[name] = { correct: e.correct, of: e.of };
  }
  if (row.coding?.total > 0) out.coding = { correct: row.coding.passed, of: row.coding.total };
  return out;
}

function tunedOf(saved) {
  const out = {};
  for (const task of TASKS) {
    const s = saved?.[task];
    if (!s?.contextTokens) continue;
    out[task] = clean({ context_tokens: s.contextTokens, kv_cache: s.kvCache, gpu_layers: count(s.gpuLayers), batch_size: count(s.batchSize), cpu_moe: Boolean(s.cpuMoe), tokens_per_second: figure(s.after?.tokensPerSecond) });
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * The exact data a publication would send, from a saved run (benchmark.json). Only fully tested models are included.
 * `skipped` names the models left out and why. `submission` is null when nothing can be published.
 */
export function buildSubmission(data, { exclude = [] } = {}) {
  const models = []; const skipped = [];
  for (const row of data?.results ?? []) {
    if (row.status !== 'complete') continue;
    if (exclude.includes(row.model)) skipped.push({ model: row.model, why: 'You left it out.' });
    else if (!PUBLIC_MODEL.test(row.model)) skipped.push({ model: row.model, why: 'Its name is not a public model name, so it stays on this computer.' });
    else models.push(clean({
      model: row.model, model_hash: hex(row.modelHash), quantization: label(row.quantization), runtime: row.runtime, runtime_version: label(row.runtimeVersion),
      context_tokens: row.contextTokens, tokens_per_second: figure(row.tokensPerSecond), first_response_ms: figure(row.firstResponseMs),
      ram_bytes: count(row.peakRamBytes), vram_bytes: count(row.peakVramBytes), scores: scoresOf(row), tuned: tunedOf(data.settings?.[row.model.toLowerCase()]),
    }));
  }
  const h = data?.hardware;
  if (!models.length || !h?.ramBytes || !data.badgrVersion) return { submission: null, skipped, reason: !data?.badgrVersion && data ? 'This result was saved by an older version. Run the benchmark again to publish it; saved answers are reused.' : 'There is no fully tested public model to publish yet.' };
  return {
    skipped, reason: null,
    submission: {
      schema_version: 1, tested_at: data.testedAt, eval_version: data.evalVersion, check_version: data.checkVersion, badgr_version: data.badgrVersion,
      hardware: clean({ cpu: label(h.cpu), gpu: label(h.gpu), vram_gb: h.gpuMemoryMb ? Math.round((h.gpuMemoryMb / 1024) * 10) / 10 : undefined, ram_gb: Math.round(h.ramBytes / GIB), platform: h.platform, arch: h.arch, accelerator: ['nvidia', 'apple-silicon', 'none'].includes(h.accelerator) ? h.accelerator : h.accelerator ? 'none' : h.gpu ? 'nvidia' : h.platform === 'darwin' && h.arch === 'arm64' ? 'apple-silicon' : 'none' }),   // the service accepts these three
      models,
    },
  };
}

const hashOf = (submission) => crypto.createHash('sha256').update(JSON.stringify(submission)).digest('hex');

export class PublishError extends Error {
  constructor(message, status = 502) { super(message); this.status = status; }
}

export function createPublisher({ configDir, env = process.env, fetchImpl = globalThis.fetch }) {
  const file = path.join(configDir, 'published.json');
  const base = (env.BADGR_COMMUNITY_URL || DEFAULT_COMMUNITY_URL).replace(/\/$/, '');
  const read = () => {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return {}; throw new PublishError('The record of published results could not be read, so nothing was sent.', 500); }
    try { return JSON.parse(text).entries ?? {}; } catch { throw new PublishError(`${file} is damaged, so nothing was sent. It holds the tokens that delete your published results.`, 500); }
  };
  const write = (entries) => {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  const saved = () => {
    try { return JSON.parse(fs.readFileSync(path.join(configDir, 'benchmark.json'), 'utf8')); } catch { return null; }
  };
  const call = async (url, options) => {
    try { return await fetchImpl(url, { ...options, signal: AbortSignal.timeout(20000) }); } catch { throw new PublishError('Badgr could not be reached. Your results are saved on this computer; try again.'); }
  };
  /** Results this computer published and has not deleted, newest first; never the tokens. */
  const published = () => {
    let entries;
    try { entries = read(); } catch { return []; }
    return Object.values(entries).filter((e) => e.id).sort((a, b) => b.publishedAt.localeCompare(a.publishedAt)).map(({ id, url, publishedAt, testedAt }) => ({ id, url, publishedAt, testedAt }));
  };

  return {
    published,
    preview({ exclude = [] } = {}) {
      const built = buildSubmission(saved(), { exclude });
      return { ...built, hash: built.submission ? hashOf(built.submission) : null, to: base };
    },
    /** Sends what `preview` showed. `hash` proves the person approved this exact data. */
    async publish({ hash, exclude = [] } = {}) {
      const { submission, reason } = buildSubmission(saved(), { exclude });
      if (!submission) throw new PublishError(reason, 409);
      if (hashOf(submission) !== hash) throw new PublishError('The results changed since you looked at them. Review them again before publishing.', 409);
      const entries = read();
      const entry = entries[hash] ?? { token: crypto.randomBytes(32).toString('base64url'), testedAt: submission.tested_at };
      write({ ...entries, [hash]: entry });
      const res = await call(`${base}/v1/public/benchmarks`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-delete-token': entry.token }, body: JSON.stringify(submission) });
      const body = await res.json().catch(() => null);
      if (!res.ok || typeof body?.id !== 'string' || !/^https?:\/\//.test(body.url ?? '')) {
        const detail = typeof body?.detail === 'string' ? body.detail : `Badgr did not accept the result (HTTP ${res.status}).`;
        throw new PublishError(`${detail} Your results are saved on this computer.`, res.ok ? 502 : res.status);
      }
      const done = { ...entry, id: body.id, url: body.url, publishedAt: new Date().toISOString() };
      write({ ...read(), [hash]: done });
      return { id: done.id, url: done.url };
    },
    async remove(id) {
      const entries = read();
      const [hash, entry] = Object.entries(entries).find(([, e]) => e.id === id) ?? [];
      if (!entry) throw new PublishError('This computer did not publish that result.', 404);
      const res = await call(`${base}/v1/public/benchmarks/${encodeURIComponent(id)}`, { method: 'DELETE', headers: { 'x-delete-token': entry.token } });
      if (!res.ok && res.status !== 404) throw new PublishError(`It could not be deleted (HTTP ${res.status}). Try again.`, res.status);
      delete entries[hash];
      write(entries);
    },
  };
}
