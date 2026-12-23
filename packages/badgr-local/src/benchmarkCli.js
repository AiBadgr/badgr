/** The command line for `badgr benchmark` (and `badgr-local benchmark`): wires the real runtimes into runBenchmark. */
import { runBenchmark, report, isLoopback, DEFAULT_MAX, MAX_LIMIT, SIZES } from './benchmark.js';
import { gb } from './units.js';
import { LlamaCppRuntime } from './llamacpp.js';
import { findLlamaServer, installLlamaServer, detectAcceleration } from './llamaBinary.js';
import { OllamaClient, resolveOllamaBase } from './ollama.js';
import { detectMachine } from './machine.js';
import { createSandbox } from './builtin/local/sandbox.js';
import { createPyodideRuntime } from './builtin/local/pyodideRuntime.js';
import { createScorer } from './eval/evals.js';
import { execFile } from 'node:child_process';
import { SettingsStore, defaultConfigDir } from './config.js';

export const USAGE = `Usage: badgr benchmark [--max <1-${MAX_LIMIT}>] [--select] [--yes] [--no-download] [--fresh]

Screens ${DEFAULT_MAX} models on a few items and fully tests the best ones (GSM8K, MMLU, IFEval samples and basic coding checks), measures
speed and memory, and recommends one for coding, reasoning and general use. Installed models are tested first.
Nothing is downloaded unless you approve it (--yes approves every download).
--max <n>      how many models to screen (default ${DEFAULT_MAX}; 10 or 20 compare more). The best 2, 3 or 5 are fully tested.
--select       choose the models yourself from a list
--fresh        measure again instead of reusing answers saved for this computer
--no-download  test installed models only`;

export function parseArgs(args) {
  const o = { yes: false, download: true, fresh: false, select: false, max: null, help: false };
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--yes') o.yes = true;
    else if (args[i] === '--no-download') o.download = false;
    else if (args[i] === '--fresh') o.fresh = true;
    else if (args[i] === '--select') o.select = true;
    else if (args[i] === '--help' || args[i] === '-h') o.help = true;
    else if (args[i] === '--max') { o.max = Number(args[i += 1]); if (!Number.isInteger(o.max) || o.max < 1 || o.max > MAX_LIMIT) return { error: `--max must be a whole number from 1 to ${MAX_LIMIT}.` }; }
    else return { error: `Unknown option: ${args[i]}` };
  }
  if (o.select && o.max !== null) return { error: 'Use either --max or --select, not both.' };
  return o;
}

/** "1,3 5" as list positions from 0, or null when it is not a choice from 1 to `count`. */
export function parseChoice(text, count) {
  const picks = [...new Set(String(text).split(/[\s,]+/).filter(Boolean).map(Number))];
  return picks.length && picks.every((n) => Number.isInteger(n) && n >= 1 && n <= count) ? picks.map((n) => n - 1) : null;
}

/** The `--select` list: what `question` returns decides which models run. Nothing valid means nothing runs. */
export function chooser(question, say) {
  return async (configs) => {
    say(`Models to choose from:\n${configs.map((c, i) => `  ${String(i + 1).padStart(2)}. ${c.model} (${c.installed ? 'installed' : `${gb(c.sizeBytes)} download`})${c.why ? `\n      ${c.why}` : ''}`).join('\n')}`);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const answer = await question(`Numbers to compare, for example 1,3 (Enter for the first ${Math.min(DEFAULT_MAX, configs.length)}): `);
      if (answer === null) break;
      if (!answer.trim()) return configs.slice(0, DEFAULT_MAX);
      const picks = parseChoice(answer, configs.length);
      if (picks) return picks.map((i) => configs[i]);
      say(`Enter numbers from 1 to ${configs.length}.`);
    }
    say('No models were chosen.');
    return [];
  };
}

/** The "how many models" menu. Enter, or anything else, is Quick. */
export function sizeMenu(question, say) {
  return async () => {
    say(`\nHow many models would you like to compare?\n${SIZES.map((s, i) => `  ${i + 1}. ${s.name}: ${s.max} models${i === 0 ? ' (default)' : ''}`).join('\n')}\n  ${SIZES.length + 1}. Custom: choose your models`);
    const answer = (await question('Choice [1]: '))?.trim();
    if (answer === String(SIZES.length + 1)) return { choose: chooser(question, say) };
    return { max: SIZES[Number(answer) - 1]?.max ?? DEFAULT_MAX };
  };
}

export async function benchmarkCli(args, { say = (l) => console.log(l), configDir = defaultConfigDir(), env = process.env } = {}) {
  const o = parseArgs(args);
  if (o.error) { console.error(`${o.error}\n\n${USAGE}`); return 1; }
  if (o.help) { say(USAGE); return 0; }

  const abort = new AbortController();
  // `on`, not `once`: a terminal sends Ctrl+C to this process and the wrapper forwards it again; the second must not kill the clean-up.
  const stop = () => { if (!abort.signal.aborted) say('\nStopping. Cleaning up and restoring your previous model...'); abort.abort(); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);

  const question = process.stdin.isTTY && process.stdout.isTTY ? async (q) => {
    const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
    rl.on('SIGINT', stop);
    try { return await rl.question(q, { signal: abort.signal }); } catch { return null; } finally { rl.close(); }
  } : null;
  const confirm = question ? async (q) => ['y', 'yes'].includes(String(await question(`${q} [y/N] `) ?? '').trim().toLowerCase()) : null;
  if (o.select && !question) { console.error('--select needs a terminal. Use --max <n> instead.'); return 1; }
  say('Badgr: Local LLM Benchmark');

  const signalled = (url, init = {}) => fetch(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, abort.signal]) : abort.signal });
  const binary = () => findLlamaServer({ dir: configDir, env });
  const base = resolveOllamaBase(env);
  let ollama = new OllamaClient(base);
  if (!isLoopback(base)) { say(`OLLAMA_HOST points at another computer (${base}), so Ollama is not benchmarked.`); ollama = null; }
  else if (!(await ollama.health()).reachable) ollama = null;

  const runtime = createPyodideRuntime({ dir: configDir });
  const runtimeVersion = async (name) => (name === 'Ollama' ? (await ollama.health()).version
    : new Promise((res) => execFile(binary(), ['--version'], { timeout: 8000 }, (e, out, err) => res(/version:?\s*(.+)/i.exec(`${out}\n${err}`)?.[1]?.trim() ?? null))));
  try {
    const out = await runBenchmark({
      configDir, ollama,
      llama: new LlamaCppRuntime({ dir: configDir, binary, fetchImpl: signalled }),
      detect: () => detectMachine({ diskPath: configDir, acceleration: () => detectAcceleration(binary()) }),
      sandbox: createSandbox({ runtime }), scorer: createScorer({ runtime }), runtimeVersion,
      installRuntime: () => installLlamaServer({ dir: configDir, fetchImpl: signalled }),
      gatewayBase: `http://127.0.0.1:${new SettingsStore(configDir).get().port}`,
      fetchImpl: signalled, say, confirm, yes: o.yes, download: o.download, fresh: o.fresh, max: o.max ?? DEFAULT_MAX, signal: abort.signal,
      choose: o.select ? chooser(question, say) : null,
      chooseSize: question && !o.select && !o.yes && o.download && o.max === null ? sizeMenu(question, say) : null,
    });
    say(report(out));
    return out.cancelled ? 130 : out.halted ? 1 : Object.keys(out.recommendations).length ? 0 : 1;
  } finally {
    process.off('SIGINT', stop); process.off('SIGTERM', stop);
  }
}
