/**
 * The task check: a small fixed sample (3 short tasks) run on the model that is already running, so a person can see whether
 * their setup works for what they want to do (Chat or Coding) and how fast it is on their own computer. It is a sample, not a
 * benchmark, and says so. Coding runs the model's Python in the offline sandbox (native on Linux, otherwise the isolated WebAssembly runtime); where neither can be enforced the
 * check is "not run" and never passes. Speed and memory come from the same runs and are null when not measured, never estimated.
 * A passing result is saved as profile.json (no hostname, key, prompt or reply text, or file path).
 */
import { dedicatedGpus } from './machine.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { GIB, MIB } from './units.js';

export const TASKS = Object.freeze(['chat', 'coding']);
export const PASS_AT = 2;   // of 3
/** Bump when the tasks, prompts, pass rules or limits change, so results from different versions are never treated as the same test. */
export const CHECK_VERSION = 1;
export const SAMPLE_NOTE = 'A small sample of 3 short tasks. It shows this setup works for the task, not how good it is overall.';

const PY_TAIL = (asserts) => `\n\n${asserts}\n_done = print('CHECK_OK')\n`;

const CHAT = [
  { id: 'sum', title: 'Simple arithmetic', prompt: 'What is 17 plus 25? Reply with only the number.', pass: (t) => /\b42\b/.test(t) },
  { id: 'capital', title: 'Short fact', prompt: 'What is the capital of France? Reply with one word.', pass: (t) => /\bparis\b/i.test(t) },
  { id: 'reverse', title: 'Follow an instruction', prompt: 'Reverse the letters of the word "stone". Reply with only the reversed word.', pass: (t) => /\benots\b/i.test(t) },
];

const CODING = [
  { id: 'palindrome', title: 'Palindrome check', prompt: 'Write a Python function is_palindrome(s) that returns True if s reads the same forwards and backwards, ignoring case and any character that is not a letter or digit. Reply with only the code.',
    tests: PY_TAIL("assert is_palindrome('A man, a plan, a canal: Panama') is True\nassert is_palindrome('hello') is False\nassert is_palindrome('') is True\nassert is_palindrome('No lemon, no melon') is True") },
  { id: 'fizzbuzz', title: 'FizzBuzz list', prompt: 'Write a Python function fizzbuzz(n) that returns a list of strings for the numbers 1 to n: "Fizz" for multiples of 3, "Buzz" for multiples of 5, "FizzBuzz" for both, otherwise the number as a string. Reply with only the code.',
    tests: PY_TAIL("assert fizzbuzz(5) == ['1', '2', 'Fizz', '4', 'Buzz']\nassert fizzbuzz(15)[-1] == 'FizzBuzz'\nassert fizzbuzz(0) == []") },
  { id: 'second_largest', title: 'Second largest value', prompt: 'Write a Python function second_largest(nums) that returns the second largest distinct value in a list of numbers, or None if there are fewer than two distinct values. Reply with only the code.',
    tests: PY_TAIL('assert second_largest([3, 1, 4, 1, 5]) == 4\nassert second_largest([2, 2, 2]) is None\nassert second_largest([7]) is None\nassert second_largest([-1, -5, -3]) == -3') },
];

export const checkItems = (task) => (task === 'coding' ? CODING : CHAT);

export class CheckError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** The code in a reply: the first fenced block if there is one, otherwise the text; reasoning tags are dropped. */
export function extractCode(text) {
  const t = String(text ?? '').replace(/<think>[\s\S]*?<\/think>/gi, '');
  const fence = /```(?:python|py)?\s*\n([\s\S]*?)```/i.exec(t);
  return (fence ? fence[1] : t).trim();
}

const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/** One streamed reply from the running model, timed. `body` replaces the default request (the benchmark sends a fixed one). */
export async function ask({ ollama, model, prompt, maxTokens, timeoutMs, now = () => Date.now(), fetchImpl = globalThis.fetch, signal = null, body = null }) {
  let res;
  const started = now();
  try {
    res = await fetchImpl(`${ollama.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(ollama.authHeaders ?? {}) },
      body: JSON.stringify({ model, stream: true, stream_options: { include_usage: true }, ...(body ?? { temperature: 0, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] }) }),
      signal: signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if (signal?.aborted) throw new CheckError('cancelled', 'Cancelled.');
    throw e?.name === 'TimeoutError' ? new CheckError('timeout', 'The model did not answer in time.') : new CheckError('unreachable', 'The model could not be reached.');
  }
  if (!res.ok || !res.body) {
    await res.text?.().catch(() => '');
    throw new CheckError(res.status === 404 ? 'model_not_found' : 'runtime_error', res.status === 404 ? 'The running model was not found.' : `The runtime returned an error (HTTP ${res.status}).`);
  }
  let text = ''; let buf = ''; let firstMs = null; let tokens = null; let promptRate = null;
  const decoder = new TextDecoder();
  try {
    for await (const part of res.body) {
      buf += decoder.decode(part, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let j; try { j = JSON.parse(data); } catch { continue; }
        const delta = j.choices?.[0]?.delta?.content;
        if (typeof delta === 'string' && delta) { if (firstMs === null) firstMs = now(); text += delta; }
        if (Number.isFinite(j.usage?.completion_tokens)) tokens = j.usage.completion_tokens;
        if (j.timings?.prompt_per_second > 0) promptRate = j.timings.prompt_per_second;   // llama.cpp reports it; others may not
      }
    }
  } catch (e) {
    if (signal?.aborted) throw new CheckError('cancelled', 'Cancelled.');
    throw e?.name === 'TimeoutError' ? new CheckError('timeout', 'The model did not finish answering in time.') : new CheckError('unreachable', 'The connection to the model was lost.');
  }
  const end = now();
  return { text, ttftMs: firstMs === null ? null : firstMs - started, totalMs: end - started, decodeMs: firstMs === null ? 0 : end - firstMs, outputTokens: tokens, promptTokensPerSecond: promptRate };
}

/** Memory in use on the whole computer after the runs: GPU memory when the GPU reports it, otherwise RAM. Null when unreadable. */
export function memoryInUse(machine) {
  const g = dedicatedGpus(machine)[0];
  if (g?.memoryUsedMb != null) return { bytes: Math.round(g.memoryUsedMb * MIB), source: 'gpu' };
  const { totalBytes, availableBytes } = machine?.memory ?? {};
  return totalBytes != null && availableBytes != null ? { bytes: totalBytes - availableBytes, source: 'ram' } : { bytes: null, source: null };
}

/** The hardware facts kept in a profile: no hostname, no OS release, no paths. */
export function hardwareOf(machine) {
  const g = dedicatedGpus(machine)[0];   // only a card the runtime uses is what a result was measured on
  return { gpu: g?.name ?? null, gpuMemoryMb: g?.memoryTotalMb ?? null, ramBytes: machine?.memory?.totalBytes ?? null, platform: machine?.platform ?? null, arch: machine?.arch ?? null, cpu: machine?.cpu?.model ?? null, accelerator: machine?.accelerator ?? null };
}

/** True when the GPU or the amount of RAM differs from what the profile was measured on. */
export function hardwareChanged(profile, machine) {
  const was = profile?.hardware; const now = hardwareOf(machine);
  if (!was) return true;
  const ram = (b) => (b == null ? null : Math.round(b / GIB));
  return was.gpu !== now.gpu || was.gpuMemoryMb !== now.gpuMemoryMb || ram(was.ramBytes) !== ram(now.ramBytes);
}

/**
 * Runs the check for `task` on `model`. Returns a result; throws CheckError only for "could not run at all" reasons.
 * result.status: 'passed' | 'failed' | 'not_run'.
 */
export async function runTaskCheck({ task, model, ollama, detect, sandbox, now = () => Date.now(), fetchImpl = globalThis.fetch, timeoutMs = 120000, signal = null, extra = null }) {
  if (!TASKS.includes(task)) throw new CheckError('bad_task', 'Choose Chat or Coding.');
  const items = checkItems(task);
  const base = { task, model, total: items.length, sample: SAMPLE_NOTE, checkVersion: CHECK_VERSION };
  if (task === 'coding') {
    const a = await sandbox.available('python');
    if (!a.ok) return { ...base, status: 'not_run', passed: 0, reason: `The coding check was not run. ${a.reason} Model code is never run without that isolation.`, items: [] };
  }
  const runs = [];
  for (const item of items) {
    const maxTokens = task === 'coding' ? 400 : 48;
    const r = await ask({ ollama, model, prompt: item.prompt, maxTokens, timeoutMs, now, fetchImpl, signal, body: extra && { temperature: 0, max_tokens: maxTokens, messages: [{ role: 'user', content: item.prompt }], ...extra } });
    let passed = false; let detail = null;
    if (!r.text.trim()) detail = 'The model returned no answer.';
    else if (task === 'chat') passed = item.pass(r.text);
    else {
      const code = extractCode(r.text);
      const out = await sandbox.run({ language: 'python', code: code + item.tests, seconds: 10, portable: true });
      if (!out.ok) throw new CheckError('sandbox_unavailable', out.message ?? 'The sandbox could not run the code.');
      passed = out.exitCode === 0 && /CHECK_OK/.test(out.stdout);
      if (!passed) detail = out.timedOut ? 'The code ran too long.' : out.memoryExceeded ? 'The code used too much memory.' : 'The code did not pass the checks.';
    }
    runs.push({ id: item.id, title: item.title, passed, detail, run: r });
  }
  const machine = await detect().catch(() => null);
  const mem = memoryInUse(machine);
  const decodeMs = runs.reduce((s, x) => s + (x.run.outputTokens > 1 ? x.run.decodeMs : 0), 0);
  const decodeTok = runs.reduce((s, x) => s + (x.run.outputTokens > 1 ? x.run.outputTokens - 1 : 0), 0);
  const passedN = runs.filter((x) => x.passed).length;
  return {
    ...base,
    status: passedN >= PASS_AT ? 'passed' : 'failed',
    passed: passedN,
    items: runs.map(({ id, title, passed, detail }) => ({ id, title, passed, detail })),
    measured: {
      firstResponseMs: median(runs.map((x) => x.run.ttftMs).filter((v) => v !== null)),
      decodeTokensPerSecond: decodeMs > 0 && decodeTok > 0 ? Math.round((decodeTok / (decodeMs / 1000)) * 10) / 10 : null,
      totalMs: runs.reduce((s, x) => s + x.run.totalMs, 0),
      memoryInUseBytes: mem.bytes, memorySource: mem.source,
    },
    machine,
  };
}

/** profile.json: the last passing check on this computer. Written atomically with mode 0600; a failed check never replaces it. */
const validProfile = (p) => p && p.version === 1 && TASKS.includes(p.task) && typeof p.model === 'string' && typeof p.results?.passed === 'number';

/**
 * The saved working setups, one per task (profile.json, version 2: { version: 2, profiles: { chat, coding } }). A version 1 file
 * (a single profile) is read as that task's profile, so nothing a person already saved is lost. Each profile keeps the shape
 * { version: 1, task, model, ... } so the card and the share image read one thing.
 */
export class ProfileStore {
  constructor(dir) { this.file = path.join(dir, 'profile.json'); }

  /** { profiles: { chat, coding }, error }. A task with nothing saved is absent. A damaged file reads as nothing saved, with a reason. */
  readAll() {
    let raw;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch (e) { return { profiles: {}, error: e?.code === 'ENOENT' ? null : 'The saved setup could not be read.' }; }
    try {
      const f = JSON.parse(raw); const out = {};
      if (f?.version === 2 && f.profiles && typeof f.profiles === 'object') { for (const t of TASKS) if (validProfile(f.profiles[t]) && f.profiles[t].task === t) out[t] = f.profiles[t]; if (Object.keys(out).length === 0) throw new Error('shape'); }
      else if (validProfile(f)) out[f.task] = f;
      else throw new Error('shape');
      return { profiles: out, error: null };
    } catch { return { profiles: {}, error: 'The saved setup is not in a form Badgr Local understands. Run the check again to replace it.' }; }
  }

  /** {profile, error} for one task; with no task, the most recently tested one. */
  read(task) {
    const { profiles, error } = this.readAll();
    if (task) return { profile: profiles[task] ?? null, error };
    const latest = Object.values(profiles).sort((a, b) => String(b.testedAt).localeCompare(String(a.testedAt)))[0] ?? null;
    return { profile: latest, error };
  }

  /** Replaces only this task's profile; the other task's is kept. Only a passing check is saved. */
  save({ result, runtime, quantization, at = new Date() }) {
    if (result.status !== 'passed') throw new Error('Only a passing check is saved.');
    const profile = {
      version: 1, checkVersion: CHECK_VERSION, task: result.task, model: result.model, quantization: quantization ?? null, runtime,
      hardware: hardwareOf(result.machine),
      results: { passed: result.passed, total: result.total, items: result.items.map(({ id, title, passed }) => ({ id, title, passed })) },
      measured: result.measured, sample: SAMPLE_NOTE, testedAt: at.toISOString(),
    };
    const { profiles } = this.readAll();               // a damaged file is replaced; an intact other task is kept
    const file = { version: 2, profiles: { ...profiles, [profile.task]: profile } };
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(file, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    return profile;
  }
}

/** Which of two results of the same task and check version is better: more checks passed wins. On equal passed, the faster measured decode speed wins only if it is more than 5% faster (so noise is not called a win); an unavailable speed never wins; otherwise it is a tie and the saved setup is kept. */
export function compareSetups(previous, current) {
  if (!previous) return 'new';
  if (current.passed !== previous.passed) return current.passed > previous.passed ? 'new' : 'previous';
  const a = previous.tokensPerSecond, b = current.tokensPerSecond;
  if (Number.isFinite(b) && (!Number.isFinite(a) || b > a * 1.05)) return 'new';      // a 5% margin so noise is not called a win
  if (Number.isFinite(a) && (!Number.isFinite(b) || a > b * 1.05)) return 'previous';
  return 'tie';
}
