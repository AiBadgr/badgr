/**
 * One command to serve a model: find Ollama, make sure the model is installed (with approval), load it, start or reuse the
 * Badgr Local gateway, check it works and hand back the panel address. Everything here reuses existing pieces
 * (OllamaClient, the model list and fit helpers, createLocalServer and its own management API); input and output are
 * injected so the CLI can pass its prompt and browser opener and tests can run it without a terminal.
 */
import { toolSupport, RECOMMENDED_TOOL_MODEL } from './modelSupport.js';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createLocalServer } from './server.js';
import { ManagedSearxng, managedSearxngEnabled } from './searxngManager.js';
import { OllamaClient, OllamaError, isValidModelName, resolveOllamaBase, estimateMemoryBytes } from './ollama.js';
import { detectMachine, describeCompute } from './machine.js';
import { SettingsStore, defaultConfigDir } from './config.js';
import { memoryBudget, fitFor, planModel, tagSize } from './modelVariants.js';
import { gb } from './units.js';
import { LlamaCppRuntime } from './llamacpp.js';
import { findLlamaServer, ensureRuntimeBuild, runtimeBackend, installHelp as llamaInstallHelp } from './llamaBinary.js';
import { isHfModel, looksLikeGgufRepo, listHfVariants, parseHfRef, HF_PREFIX } from './hfModels.js';

export class LaunchError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export const isHeadless = (env = process.env, platform = process.platform) => Boolean(env.CI) || (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY);

const sameModel = (installed, wanted) => installed === wanted || (!wanted.includes(':') && installed === `${wanted}:latest`);

const installHelp = (platform) => platform === 'darwin'
  ? 'Install it from https://ollama.com/download (or run "brew install ollama")'
  : platform === 'win32' ? 'Install it from https://ollama.com/download'
    : 'Install it from https://ollama.com/download (or run "curl -fsSL https://ollama.com/install.sh | sh")';

/** The Ollama command on this computer, or null. Looks on PATH and the places the installers use. */
export function findOllamaBinary({ env = process.env, platform = process.platform, exists = fs.existsSync } = {}) {
  const exe = platform === 'win32' ? 'ollama.exe' : 'ollama';
  const dirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
  const extra = platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin', '/Applications/Ollama.app/Contents/Resources']
    : platform === 'win32' ? [] : ['/usr/local/bin', '/usr/bin'];
  for (const d of [...dirs, ...extra]) { const f = path.join(d, exe); if (exists(f)) return f; }
  return null;
}

/** Start Ollama if it is installed. Detached, so it keeps running for other tools after this command ends. */
export function startLocalOllama({ platform = process.platform, exists = fs.existsSync, spawnImpl = spawn, env = process.env } = {}) {
  const go = (cmd, args) => {
    const child = spawnImpl(cmd, args, { detached: true, stdio: 'ignore', env });
    child.on?.('error', () => {});
    child.unref?.();
  };
  if (platform === 'darwin' && exists('/Applications/Ollama.app')) { go('open', ['-a', 'Ollama']); return { started: true, via: 'the Ollama app' }; }
  const bin = findOllamaBinary({ env, platform, exists });
  if (!bin) return { started: false };
  go(bin, ['serve']);
  return { started: true, via: 'ollama serve' };
}

/** True when the user already uses Ollama: it answers at `baseUrl`, or it is installed and has models stored (it is then started). */
export async function detectExistingOllama(baseUrl, { client = new OllamaClient(baseUrl), start = startLocalOllama, find = findOllamaBinary, waitMs = 8000 } = {}) {
  if ((await client.health()).reachable) return true;
  if (!find() || !isDefaultLocalOllama(baseUrl)) return false;
  const r = start();
  if (!r?.started) return false;
  const until = Date.now() + waitMs;
  while (Date.now() < until) { await new Promise((x) => setTimeout(x, 500)); if ((await client.health()).reachable) return true; }
  return false;
}

const isDefaultLocalOllama = (baseUrl) => { try { const u = new URL(baseUrl); return ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && u.port === '11434'; } catch { return false; } };

async function waitForOllama(ollama, waitMs, sleep, say, { startOllama, startWaitMs, platform }) {
  if ((await ollama.health()).reachable) return;
  let wait = waitMs;
  if (startOllama && isDefaultLocalOllama(ollama.baseUrl)) {
    const r = await startOllama();
    if (r?.started) { say(`Ollama is installed but was not running. Starting it (${r.via})...`); wait = Math.max(waitMs, startWaitMs); }
  }
  const until = Date.now() + wait;
  let told = false;
  for (;;) {
    if ((await ollama.health()).reachable) return;
    if (Date.now() >= until) break;
    if (!told) { say('Waiting for Ollama to start...'); told = true; }
    await sleep(1000);
  }
  throw new LaunchError('ollama_missing', `Ollama is not running at ${ollama.baseUrl}. ${installHelp(platform)}, start it, then run this command again. Or run a model without Ollama: badgr launch hf.co/Qwen/Qwen2.5-3B-Instruct-GGUF:Q4_K_M`);
}

/** The running Badgr Local on this port, or null. Anything else answering on the port is an error, never a reuse. */
async function probeGateway(base, fetchImpl) {
  try {
    const r = await fetchImpl(`${base}/api/summary`, { signal: AbortSignal.timeout(1500) });
    const j = await r.json();
    return j?.app === 'badgr-local' ? j : 'other';
  } catch { return null; }
}

/** A Hugging Face model reference (hf.co/..., a huggingface.co link, or owner/repo-GGUF), as hf.co/owner/repo[:quant]; else null. */
export function hfReference(model) {
  const text = String(model ?? '').trim();
  const asHf = isHfModel(text) || /^(?:https?:\/\/)?(?:www\.)?huggingface\.co\//i.test(text) ? text : looksLikeGgufRepo(text.split(':')[0]) ? `${HF_PREFIX}${text}` : null;
  if (!asHf) return null;
  try { const { repo, quant } = parseHfRef(asHf); return `${HF_PREFIX}${repo}${quant ? `:${quant}` : ''}`; } catch { return null; }
}

/**
 * llama.cpp path: make sure llama-server exists, the chosen GGUF is downloaded (with approval, once) and the model is running.
 * Returns the model's final name. Throws LaunchError with a plain reason.
 */
const parseHfRefSafe = (n) => { try { return Boolean(parseHfRef(n).quant); } catch { return false; } };   // only a name with its quantisation can be matched to a local file

async function prepareLlama({ engine, name, configDir, detect, registryFetch, say, confirm, yes, force, platform }) {
  // Every start, a model downloaded earlier included, is checked against the memory free right now (--force overrides, for advanced use).
  engine.setPlanner?.(async (m) => planModel(await detect(), m.sizeBytes));
  const start = async (n) => {
    try { await engine.load(n, { force }); } catch (e) {
      throw new LaunchError(e.code === 'too_large' ? 'model_too_large' : 'model_not_loaded', e.code === 'too_large' ? `${e.message} Add --force to start it anyway.` : `${n} could not be started: ${e.message}`);
    }
  };
  // Installs the runtime when it is missing, and adds a GPU build to a CPU-only one where this computer can use it.
  const missing = !engine.binary();
  if (missing || findLlamaServer({ dir: configDir, platform })) {
    const { gpus = [] } = (await detect()) ?? {};
    const approveLarge = async (e) => yes || Boolean(confirm && (await confirm(`Also download the ${e.backend.toUpperCase()} runtime for your ${e.vendor.toUpperCase()} GPU (about ${gb(e.bytes)})? Without it a smaller runtime is used.`)));
    const r = await ensureRuntimeBuild({ dir: configDir, platform, gpus, fetchImpl: registryFetch, installBase: missing, approveLarge, say });
    if (!r.ok) throw new LaunchError('runtime_missing', r.message ?? llamaInstallHelp(platform));
  }
  let wanted = name;
  let sizeBytes = null;
  // A model that is already on this computer starts without asking Hugging Face anything, so launching works with no internet.
  const local = parseHfRefSafe(name) && (await engine.installedModels()).find((m) => m.name.toLowerCase() === name.toLowerCase());
  if (local) { say(`${local.name} is already downloaded.`); await start(local.name); return local.name; }
  try {
    const { repo, quant } = parseHfRef(name);
    const machine = await detect();
    const listing = await listHfVariants(name, { budget: memoryBudget(machine), fetchImpl: registryFetch });
    let v = quant ? listing.variants.find((x) => x.quantization.toLowerCase() === quant.toLowerCase()) : listing.variants.find((x) => x.name === listing.recommended);
    if (!v) throw new LaunchError('model_not_found', `${repo} has no ${quant} file. Available: ${listing.variants.map((x) => x.quantization).join(', ')}.`);
    // No quantisation was asked for and the usual one cannot fit: take the largest file of this model that can.
    if (!quant && !force && planModel(machine, v.sizeBytes).fit === 'too_large') {
      const smaller = [...listing.variants].reverse().find((x) => x.sizeBytes && planModel(machine, x.sizeBytes).fit !== 'too_large');
      if (smaller) { say(`${v.name} needs more memory than is free, so the smaller ${smaller.quantization} file is used instead.`); v = smaller; }
    }
    wanted = v.name; sizeBytes = v.sizeBytes;
    const plan = planModel(machine, v.sizeBytes);
    if (plan.fit === 'too_large' && !force) throw new LaunchError('model_too_large', `${v.name} needs about ${gb(plan.estimatedBytes)}, more memory than is free on this computer right now. Choose a smaller quantisation, close other apps, or add --force to download it anyway.`);
    if (plan.fit === 'tight') say(`Warning: ${v.name} is a tight fit for this computer's memory.`);
  } catch (e) {
    if (e instanceof LaunchError) throw e;
    throw new LaunchError('model_not_found', e?.message ?? 'That Hugging Face model could not be checked.');
  }
  const have = (await engine.installedModels()).find((m) => m.name.toLowerCase() === wanted.toLowerCase());
  if (!have) {
    const sizeText = sizeBytes ? `about ${gb(sizeBytes)}` : 'size unknown';
    if (!yes) {
      if (!confirm) throw new LaunchError('approval_required', `${wanted} is not downloaded. Run again with --yes to download it from Hugging Face (${sizeText}).`);
      if (!(await confirm(`${wanted} is not downloaded. Download it from Hugging Face now (${sizeText})?`))) throw new LaunchError('download_declined', `${wanted} was not downloaded. Nothing was started.`);
    }
    say(`Downloading ${wanted} (${sizeText}). If it is interrupted, run this again to resume...`);
    try { await engine.pull(wanted); } catch (e) { throw new LaunchError('pull_failed', `${wanted} could not be downloaded: ${e.message}`); }
  } else say(`${wanted} is already downloaded.`);
  await start(wanted);
  return wanted;
}

/**
 * Web search works without setup: the private SearXNG Badgr Local installs and runs itself, then built-in search, then Jarvoss hosted
 * search as the backup. Nothing is asked: this only reports what the health check found.
 */
async function reportSearch({ base, say, fetchImpl }) {
  // Say what the health check found, not what is merely configured: a provider that does not answer is reported as such.
  const status = await fetchImpl(`${base}/api/search/check`, { method: 'POST', headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, signal: AbortSignal.timeout(30000) }).then((r) => r.json()).catch(() => null);
  if (!status?.line) say('  Web search: could not be checked right now.');
  else if (status.line.tone === 'ok') say(`  Web search: ${status.line.text.replace(/^Search is ready: /, 'on, ')} Search words go to ${status.line.active === 'searxng' ? 'the search engine on this computer' : status.line.active === 'builtin' ? (status.builtinHost || 'the built-in search site') : 'Jarvoss'}.`);
  else say(`  Web search: ${status.line.text}`);
  if (status?.searxng?.message && status.searxng.phase !== 'ready') say(`  Private search engine: ${status.searxng.message}`);
}

export async function launchModel({
  runtime = 'auto', llama = null, model, port, configDir = defaultConfigDir(), ollama = new OllamaClient(resolveOllamaBase()), detect = (o) => detectMachine({ diskPath: configDir, acceleration: () => runtimeBackend(findLlamaServer({ dir: configDir, platform })), ...o }),
  registryFetch = globalThis.fetch, fetchImpl = globalThis.fetch, say = () => {}, confirm = null, yes = false, force = false,
  waitMs = 15000, startWaitMs = 40000, startOllama = startLocalOllama, platform = process.platform, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), openUrl = null, headless = isHeadless(), createServer = createLocalServer,
} = {}) {
  if (!isValidModelName(model) && !hfReference(model)) throw new LaunchError('model_invalid', 'Enter a Hugging Face model such as hf.co/owner/repo-GGUF:Q4_K_M, or an Ollama model such as qwen3:8b.');

  const hf = runtime === 'ollama' ? null : hfReference(model);
  if (runtime === 'llamacpp' && !hf) throw new LaunchError('model_invalid', 'llama.cpp runs Hugging Face GGUF models. Enter one such as hf.co/owner/repo-GGUF:Q4_K_M.');
  if (hf) {
    const engine = llama ?? new LlamaCppRuntime({ dir: configDir, binary: () => findLlamaServer({ dir: configDir, platform }), fetchImpl: registryFetch });
    model = await prepareLlama({ engine, name: hf, configDir, detect, registryFetch, say, confirm, yes, force, platform });
    say(`${model} is running on llama.cpp.`);
    say(describeCompute(await detect()));
    ollama = engine;
  } else {

  await waitForOllama(ollama, waitMs, sleep, say, { startOllama, startWaitMs, platform });
  say(`Ollama ${(await ollama.health()).version ?? ''} found at ${ollama.baseUrl}.`.replace('  ', ' '));

  let installed = await ollama.installedModels();
  if (!installed.some((m) => sameModel(m.name, model))) {
    const [family, ...tag] = model.split(':');
    const size = await tagSize(family, tag.join(':') || 'latest', registryFetch).catch(() => null);
    const fit = fitFor(estimateMemoryBytes(size), memoryBudget(await detect()));
    if (fit === 'too_large' && !force) throw new LaunchError('model_too_large', `${model} needs about ${gb(estimateMemoryBytes(size))}, more memory than this computer has. Choose a smaller variant, or add --force to download it anyway.`);
    const sizeText = size ? `about ${gb(size)}` : 'size unknown';
    if (!yes) {
      if (!confirm) throw new LaunchError('approval_required', `${model} is not installed. Run again with --yes to download it (${sizeText}).`);
      if (!(await confirm(`${model} is not installed. Download it now (${sizeText})?`))) throw new LaunchError('download_declined', `${model} was not downloaded. Nothing was started.`);
    }
    say(`Downloading ${model} (${sizeText}). This can take a while...`);
    try { await ollama.pull(model); } catch (e) {
      throw new LaunchError('pull_failed', e instanceof OllamaError && e.code === 'not_found' ? `Ollama has no model called ${model}.` : `Ollama could not download ${model}: ${e.message}`);
    }
    installed = await ollama.installedModels();
    if (!installed.some((m) => sameModel(m.name, model))) throw new LaunchError('pull_failed', `${model} still is not installed after the download.`);
  } else say(`${model} is already installed.`);

  try { await ollama.load(model); } catch (e) { throw new LaunchError('model_not_loaded', `Ollama could not load ${model}: ${e.message}`); }
  if (!(await ollama.loadedModels()).some((m) => sameModel(m.name, model))) throw new LaunchError('model_not_loaded', `${model} did not stay loaded. Check Ollama's log.`);
  say(`${model} is loaded.`);
  }

  const listenPort = port ?? new SettingsStore(configDir).get().port;
  const base = `http://127.0.0.1:${listenPort}`;
  const found = await probeGateway(base, fetchImpl);
  if (found === 'other') throw new LaunchError('port_in_use', `Something other than Badgr Local is using port ${listenPort}. Free it or choose another with --port.`);
  let app = null;
  if (found) {
    // A running gateway is only reused when it runs the same engine, and the model is then started by THAT gateway, so the
    // requests it serves reach the model that was asked for (never a model an orphaned engine of this process is holding).
    const theirRuntime = found.runtime?.id ?? found.ollama?.runtime ?? 'ollama';
    const ourRuntime = ollama.runtime ?? 'ollama';
    if (theirRuntime !== ourRuntime) {
      await ollama.stop?.();
      throw new LaunchError('gateway_runtime_mismatch', `Badgr Local is already running at ${base} with ${theirRuntime === 'llama.cpp' ? 'llama.cpp' : 'Ollama'}, but ${model} needs ${ourRuntime === 'llama.cpp' ? 'llama.cpp' : 'Ollama'}. Stop the running Badgr Local (or choose another port with --port), then try again.`);
    }
    say(`Badgr Local is already running at ${base}. Reusing it.`);
    if (ourRuntime === 'llama.cpp') {
      await ollama.stop?.();
      const r = await fetchImpl(`${base}/api/models/${encodeURIComponent(model)}/load`, { method: 'POST', headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, signal: AbortSignal.timeout(180000) }).catch(() => null);
      if (!r?.ok) throw new LaunchError('model_not_loaded', `The running Badgr Local could not start ${model}.`);
    }
  }
  else {
    app = createServer({ configDir, ollama, detect, searxng: managedSearxngEnabled() ? new ManagedSearxng({ dir: configDir }) : null });
    try { await app.listen(listenPort); } catch (e) { throw new LaunchError('gateway_failed', `Badgr Local could not start on port ${listenPort}: ${e.code ?? e.message}.`); }
  }

  const mgmt = (p, init = {}) => fetchImpl(`${base}${p}`, { ...init, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, signal: AbortSignal.timeout(8000) });
  const overview = await (await mgmt('/api/overview')).json().catch(() => null);
  if (!overview?.ollama?.reachable) { await app?.close(); throw new LaunchError('gateway_not_ready', `Badgr Local started but cannot reach ${hf ? 'llama.cpp' : 'Ollama'}. Nothing is being served.`); }

  let key = null;
  const clients = await (await mgmt('/api/clients')).json();
  if (clients.clients.length === 0) key = (await (await mgmt('/api/clients', { method: 'POST', body: JSON.stringify({ label: 'Badgr launch' }) })).json()).key;

  say(`\nServing ${model} locally.`);
  const support = toolSupport(model);
  if (support.level === 'verified') say(`  Automatic tools: verified for this model. ${support.detail}`);
  else if (support.level === 'unverified') say(`  Automatic tools: unverified for this model. It can still use web search, but it may call tools when it should not. For reliable automatic tools run: badgr launch ${RECOMMENDED_TOOL_MODEL}`);
  else say(`  Automatic tools: not recommended for this model, so they are off for it (ordinary chat is unaffected). ${support.detail} For automatic tools run: badgr launch ${RECOMMENDED_TOOL_MODEL}`);
  say(`  Control panel: ${base}`);
  say(`  API:           ${base}/v1`);
  if (key) say(`  API key (shown once): ${key}`);
  else say('  API key: use one from Settings in the control panel.');
  say('  Connect Open WebUI, OpenClaw or any OpenAI-compatible app with that address and key. They are optional.');

  await reportSearch({ base, say, fetchImpl }).catch(() => say('  Web search: could not be checked right now.'));

  if (openUrl && !headless) { try { await openUrl(base); } catch { /* the address is printed above */ } }
  return { url: base, apiBase: `${base}/v1`, key, reused: Boolean(found), app };
}
