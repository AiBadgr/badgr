/**
 * The Benchmark tab's side of `runBenchmark`: one run at a time, in this process. The engine asks its questions (download the
 * runtime, download these models, choose models) exactly as it does in a terminal; here each one waits for the page to answer.
 */
import fs from 'node:fs';
import path from 'node:path';
import { runBenchmark, recommendations, DEFAULT_MAX, MAX_LIMIT } from './benchmark.js';
import { readHistory } from './benchmarkHistory.js';
import { EVAL_VERSION } from './eval/evals.js';
import { CHECK_VERSION } from './taskCheck.js';
import { benchmarkDeps } from './benchmarkCli.js';

const LOG_LINES = 40;

/** Which of the five stages a progress line belongs to; null keeps the current one. */
const stageOf = (line) => (/Optimis|Trying context/.test(line) ? 'optimise' : /^\s*(Screening|Testing|Full test|Downloading|coding|reasoning|knowledge|instructions)/i.test(line) ? 'test' : null);

/**
 * What the page shows while a run goes on, read from the engine's own progress lines: the model being worked on, what it is
 * doing, how far the run is, and the time left when the engine has worked one out.
 */
export function trackProgress(progress, line, plan) {
  const text = String(line).trim();
  let m = /^(Screening|Full evaluation|Another quantisation|Optimising)(?: (\d+)\/(\d+))?: (.+?)(?: \((llama\.cpp|Ollama)\))?$/.exec(text);
  if (m) {
    const [, step, at, of, model, runtime] = m;
    progress.current = { model, runtime: runtime ?? 'llama.cpp', doing: step === 'Screening' ? 'Short test' : step === 'Optimising' ? 'Optimising' : 'Full test' };
    progress.eta = null;
    if (step === 'Screening') Object.assign(progress, { screens: Number(of), at: Number(at) - 1 });
    const finalists = Math.min(plan?.fullyTested ?? progress.screens, progress.screens);
    const share = (done, total) => (total ? done / total : 0);
    if (step === 'Screening') progress.percent = Math.round(90 * share(progress.at, progress.screens + finalists));
    else if (step === 'Full evaluation') progress.percent = Math.round(90 * share(progress.screens + Number(at) - 1, progress.screens + Number(of)));
    else if (step === 'Optimising') progress.percent = Math.round(90 + 10 * share(Number(at) - 1, Number(of)));
    return progress;
  }
  if (/^Downloading /.test(text) && progress.current) progress.current.doing = 'Downloading';
  else if (/^Download complete/.test(text) && progress.current) { progress.downloaded += 1; progress.current.doing = 'Testing'; }
  else if ((m = /^(reasoning|knowledge|instructions|coding) \([^)]*\) \d+\/\d+(?: \u00b7 about (.+?) left)?/.exec(text)) && progress.current) {
    progress.current.doing = `Testing ${m[1]}`;
    progress.eta = m[2] ?? progress.eta;
  }
  return progress;
}
const newProgress = () => ({ current: null, percent: 0, screens: 0, at: 0, downloaded: 0, eta: null });

/** Winners per task as plain data for the page. */
const winners = (results) => Object.fromEntries(Object.entries(recommendations(results)).map(([task, r]) => [task, { model: r.row.model, runtime: r.row.runtime, correct: r.correct, of: r.of, close: r.close }]));

export function createBenchmarkRun({ configDir, port, env = process.env, deps = benchmarkDeps }) {
  let state = null;   // the current or latest run of this session
  let abort = null; let waiting = null; let finished = Promise.resolve(); let asked = 0; let report = null;
  let defaults = { max: null, select: false, download: true, fresh: false, onLine: null };   // from the command line's options

  /** The run saved by an earlier session or by the command line. */
  const saved = () => {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(configDir, 'benchmark.json'), 'utf8'));
      return { status: 'done', testedAt: data.testedAt, optimised: data.optimised ?? {}, results: data.results ?? [], winners: winners(data.results ?? []), log: [], plan: null, question: null, error: null };
    } catch { return null; }
  };

  const ask = (question, signal) => new Promise((resolve) => {
    if (signal.aborted) return resolve(null);
    const stop = () => { waiting = null; state.question = null; resolve(null); };
    signal.addEventListener('abort', stop, { once: true });
    asked += 1;
    state.question = { id: asked, ...question };
    if (state.stage === 'find') state.stage = 'approve';
    if (question.text.startsWith('Optimise')) state.stage = 'optimise';
    waiting = (answer) => { signal.removeEventListener('abort', stop); waiting = null; state.question = null; resolve(answer); };
  });

  /** The tested settings to load `model` with, preferring the task it is being used for; null when it was not optimised. */
  const settingsFor = (model, task) => {
    let data;
    try { data = JSON.parse(fs.readFileSync(path.join(configDir, 'benchmark.json'), 'utf8')); } catch { return null; }
    const saved = data.settings?.[model.toLowerCase()];
    if (saved) return saved[task] ?? saved.coding ?? null;
    // Not optimised: the context it was tested with (or the longer one that was seen to load) is the tested configuration.
    const row = task ? data.results?.find((r) => r.status === 'complete' && r.model.toLowerCase() === model.toLowerCase()) : null;
    return row?.contextTokens ? { contextTokens: row.suggestedContext ?? row.contextTokens } : null;
  };

  const api = {
    settingsFor,
    /** The command line's options for runs started from the page; `onLine` repeats progress in that terminal. */
    setDefaults(o) { defaults = { ...defaults, ...o }; },
    running: () => state?.status === 'running',
    view() {
      const current = state ?? saved() ?? { status: 'idle', results: [], winners: {}, log: [], plan: null, question: null, error: null };
      // Earlier runs, newest first, without the one already shown above. Runs with other test versions are marked, not compared.
      const history = readHistory(configDir).filter((r) => r.testedAt !== current.testedAt).reverse().slice(0, 10).map((r) => ({
        testedAt: r.testedAt, comparable: r.evalVersion === EVAL_VERSION && r.checkVersion === CHECK_VERSION,
        models: (r.results ?? []).filter((m) => m.status === 'complete').map((m) => ({ model: m.model, runtime: m.runtime, coding: m.coding ?? null, correctPerMinute: m.correctPerMinute ?? null, tokensPerSecond: m.tokensPerSecond ?? null })),
      }));
      return { ...current, history, defaults: { max: defaults.max, select: defaults.select }, card: fs.existsSync(path.join(configDir, 'benchmark-card.svg')) };
    },
    /** `select` offers a list to choose from; otherwise up to `max` models. False when a run is already going. */
    start({ max = defaults.max ?? DEFAULT_MAX, select = false, download = defaults.download, fresh = defaults.fresh, only = null, onLine = defaults.onLine } = {}) {
      if (state?.status === 'running') return false;
      abort = new AbortController();
      const { signal } = abort;
      report = null;
      state = { status: 'running', stage: 'find', results: [], winners: {}, log: [], plan: null, question: null, error: null, progress: newProgress() };
      const run = state;
      const say = (line) => { onLine?.(line); run.stage = stageOf(String(line)) ?? run.stage; for (const part of String(line).split('\n')) trackProgress(run.progress, part, run.plan); run.log.push(...String(line).replace(/ \(Ctrl\+C stops and keeps results\)/g, '').split('\n').filter((l) => l.trim())); run.log.splice(0, run.log.length - LOG_LINES); };
      finished = (async () => {
        const out = await runBenchmark({
          ...await deps({ configDir, env, signal, say, port: port() }),
          say, max: Math.min(MAX_LIMIT, Math.max(1, max)), download, fresh,
          confirm: async (text) => (await ask({ kind: 'confirm', text }, signal)) === true,
          choose: only ? async (configs) => configs.filter((c) => only.includes(`${c.runtime} ${c.model}`.toLowerCase())) : select ? async (configs) => {
            const picks = await ask({ kind: 'choose', text: 'Choose the models to compare.', models: configs.map((c) => ({ model: c.model, sizeBytes: c.sizeBytes ?? null, installed: c.installed, why: c.why ?? null })) }, signal);
            return Array.isArray(picks) ? [...new Set(picks)].map((i) => configs[i]).filter(Boolean) : [];
          } : null,
          onPlan: (plan) => { run.plan = plan; },
          onUpdate: (results) => { run.results = results.map((r) => ({ ...r })); run.winners = winners(results); },
        });
        run.optimised = out.optimised; report = out;
        if (!out.cancelled && !out.halted) run.stage = 'results';
        Object.assign(run, { status: out.cancelled ? 'cancelled' : out.halted ? 'failed' : 'done', error: out.halted || null, results: out.results, winners: winners(out.results) });
      })().catch((e) => { Object.assign(run, { status: signal.aborted ? 'cancelled' : 'failed', error: signal.aborted ? null : e.message }); }).finally(() => { run.question = null; });
      return true;
    },
    /**
     * Tunes the winners of the last run: the same models again, so saved answers are reused and nothing new is downloaded.
     * The engine then asks before it optimises, as it does in any run. False when there is nothing to run.
     */
    optimise() {
      const last = state ?? saved();
      const only = (last?.results ?? []).map((r) => `${r.runtime} ${r.model}`.toLowerCase());
      return only.length ? api.start({ only, download: false, fresh: false }) : false;
    },
    /** Answers the question with this id; a stale or repeated answer changes nothing. */
    answer(id, value) {
      if (!waiting || state?.question?.id !== id) return false;
      waiting(value);
      return true;
    },
    async cancel() { abort?.abort(); await finished; },
    finished: () => finished,
    /** The finished run as the command line reports it. */
    result: () => ({ out: report, status: state?.status ?? 'idle', error: state?.error ?? null }),
  };
  return api;
}
