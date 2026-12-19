/**
 * `badgr launch <model>` (for example `badgr launch qwen3:8b`): serve a local model and open the Badgr Local control panel.
 * This is a thin entry point. Detecting Ollama, downloading the model, loading it, starting or reusing the gateway and the
 * readiness check all live in badgr-local (src/launch.js), which is bundled inside this package; this file only finds it and
 * passes in the CLI's own prompt and browser opener. Apps (ollama, open-webui, openclaw...) stay on `badgr launch <app>` and are never started here.
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { getTemplate } from '../apps/templates.js';
import { openBrowser } from '../browser.js';

const OLLAMA_MODEL = /^[A-Za-z0-9][A-Za-z0-9._/-]*:[A-Za-z0-9][A-Za-z0-9._-]*$/;
// A Hugging Face GGUF repository, run on llama.cpp: hf.co/owner/repo-GGUF[:QUANT], or owner/repo-GGUF[:QUANT].
const HF_MODEL = /^(?:hf\.co\/)?[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]*gguf[A-Za-z0-9._-]*(?::[A-Za-z0-9_]+)?$/i;
const MODEL = { test: (m) => OLLAMA_MODEL.test(m) || HF_MODEL.test(m) };
const FLAGS = new Set(['--yes', '--force', '--no-open']);

/** Parses `<model> [--yes] [--force] [--no-open] [--port N]`, or returns null when this is not a model launch. */
export function parseModelLaunch(args, exists = existsSync) {
  const [model, ...rest] = args;
  if (!model || model.startsWith('-') || getTemplate(model) || exists(model) || !MODEL.test(model)) return null;
  const opts = { model, yes: false, force: false, open: true, port: undefined };
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '--port') { opts.port = Number(rest[++i]); if (!Number.isInteger(opts.port) || opts.port < 1024 || opts.port > 65535) throw new Error('--port must be a whole number from 1024 to 65535.'); }
    else if (FLAGS.has(rest[i])) { if (rest[i] === '--no-open') opts.open = false; else opts[rest[i].slice(2)] = true; }
    else return null; // anything else is some other launch; leave it to the existing command
  }
  return opts;
}
export const modelIdForLaunch = (args, exists) => parseModelLaunch(args, exists)?.model ?? null;

/** The badgr-local bundled with this CLI, or this repository's packages folder when run from a checkout. Null when neither exists. */
export function findBadgrLocal(require = createRequire(import.meta.url), exists = existsSync) {
  try { return require.resolve('badgr-local/src/launch.js'); } catch { /* not bundled: running from a checkout */ }
  const repoCopy = fileURLToPath(new URL('../../../badgr-local/src/launch.js', import.meta.url));
  return exists(repoCopy) ? repoCopy : null;
}

export async function launchModelCommand(config, args, chalk, deps = {}) {
  const opts = parseModelLaunch(args);
  const d = {
    find: findBadgrLocal,
    load: (file) => import(pathToFileURL(file).href),
    openUrl: openBrowser,
    out: (l) => console.log(l),
    isInteractive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    confirm: async (question) => { const { confirm } = await import('@inquirer/prompts'); return confirm({ message: question, default: false }); },
    hold: () => new Promise(() => {}),
    ...deps,
  };
  const file = d.find();
  if (!file) throw new Error('Badgr Local is missing from this install. Run "npm install -g badgr-cli" to reinstall, then run this command again.');
  const { launchModel, LaunchError } = await d.load(file);
  let result = null;
  // Ctrl+C or a stop request, even while the model is still loading, shuts the gateway down and with it the llama-server it started.
  const stop = () => (result?.app ? result.app.close() : Promise.resolve()).finally(() => process.exit(0));
  const signals = ['SIGINT', 'SIGTERM'];
  for (const sig of signals) process.once(sig, stop);
  const release = () => { for (const sig of signals) process.off(sig, stop); };
  try {
    result = await launchModel({ model: opts.model, port: opts.port, yes: opts.yes, force: opts.force, say: (l) => d.out(l), confirm: d.isInteractive ? d.confirm : null, openUrl: opts.open ? d.openUrl : null });
  } catch (e) {
    release();
    if (e instanceof LaunchError) throw new Error(e.message);
    throw e;
  }
  if (!result.app) release();
  if (result.app) { d.out(chalk.dim('\n  Press Ctrl+C to stop.\n')); await d.hold(); }
  return result;
}
