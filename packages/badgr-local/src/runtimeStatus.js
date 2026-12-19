/**
 * What the customer needs to know about the local engine, in four separate facts that must never be blurred together:
 * runtime installed, model downloaded, model running, API ready. Pure: everything is passed in, nothing is measured here.
 */
import { installHelp } from './llamaBinary.js';

export const RUNTIME_LABELS = Object.freeze({ 'llama.cpp': 'llama.cpp', ollama: 'Ollama' });
export const runtimeLabel = (id) => RUNTIME_LABELS[id] ?? String(id ?? 'local engine');

/** Steps to install or recover each runtime. Ollama is the optional compatibility adapter. */
export function runtimeHelp(id, platform = process.platform) {
  if (id === 'ollama') return { install: 'Install Ollama from https://ollama.com/download, then start it.', recover: 'Start Ollama (open the app or run "ollama serve"), or switch back to the built-in llama.cpp runtime.' };
  return {
    install: `${installHelp(platform)}. Or choose "Install runtime" and Badgr Local downloads a checked copy for you.`,
    recover: 'Choose "Start" on the model again. If it keeps failing, pick a smaller model or reinstall the runtime.',
  };
}

/**
 * stage: runtime_missing | no_model | model_stopped | loading | ready | error
 * apiReady means a model is running and requests will be answered now.
 */
/** Setup phases in which the model is not yet proven: a health check passing is not enough, the verification completion must succeed. */
export const SETUP_RUNNING = Object.freeze(['starting', 'detecting', 'selecting', 'installing_runtime', 'downloading', 'loading', 'verifying']);

export function runtimeStatus({ id, health, installed, loaded, loading = null, downloads = [], platform = process.platform, canInstall = false, setupPhase = null }) {
  const runtimeInstalled = Boolean(health?.reachable);
  const modelDownloaded = Array.isArray(installed) && installed.length > 0;
  const running = Array.isArray(loaded) && loaded.length > 0;
  const verifying = SETUP_RUNNING.includes(setupPhase);   // the setup job has not yet seen the model answer a real request
  const switching = Boolean(loading) && !(running && String(loaded[0].name).toLowerCase() === String(loading).toLowerCase());   // a different model is starting
  const failed = downloads.find((d) => d.phase === 'failed') ?? null;
  const active = downloads.find((d) => d.phase !== 'failed') ?? null;
  let stage;
  if (!runtimeInstalled) stage = 'runtime_missing';
  else if (switching || (verifying && running)) stage = 'loading';
  else if (running) stage = 'ready';
  else if (health?.error && modelDownloaded) stage = 'error';
  else if (modelDownloaded) stage = 'model_stopped';
  else stage = 'no_model';
  return {
    id,
    label: runtimeLabel(id),
    stage,
    installed: runtimeInstalled,
    modelDownloaded,
    modelRunning: running,
    apiReady: runtimeInstalled && running && !switching && !verifying,
    activeModel: running ? loaded[0].name : null,
    loadingModel: loading,
    canInstall: Boolean(canInstall) && !runtimeInstalled,
    help: runtimeHelp(id, platform),
    error: health?.error ?? null,
    download: active ? { name: active.name, phase: active.phase, doneBytes: active.doneBytes, totalBytes: active.totalBytes } : null,
    failedDownload: failed ? { name: failed.name, error: failed.error } : null,
  };
}
