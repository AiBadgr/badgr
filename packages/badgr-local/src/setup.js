/**
 * First-run setup as one background job: install the runtime if it is missing, download the chosen model, start it. The
 * dashboard polls the overview for progress; this module only sequences the steps and records which one failed. It starts
 * no process of its own beyond the runtime's single llama-server.
 *
 * Two entry points share that one job and one state:
 *  - start(model): the customer chose a model ("Download and start"), exactly as before.
 *  - auto(): zero configuration. Detect the computer, restore a model that already works, otherwise pick the best one that
 *    fits, install what is missing, download within the download allowance, start it and prove it answers. If a model
 *    cannot be started, the next smaller one is tried. Every loop here is bounded.
 */
import { planModel, noFitMessage } from './modelVariants.js';
import { GIB, gb } from './units.js';

export const MAX_MODEL_ATTEMPTS = 3;     // models started (or downloaded and started) in one setup, however it goes
export const MAX_DOWNLOAD_RESUMES = 2;   // extra tries for one download that was interrupted; it resumes where it stopped
const DISK_MARGIN_BYTES = 512 * 1024 ** 2;

/** Why a failure happened decides what is worth trying next (a smaller model cannot fix a dropped connection). */
const NETWORK = new Set(['unreachable']);
const RUNTIME_INSTALL = new Set(['runtime_install']);

export function createSetup({
  runtime, installRuntime = null, accelerate = null, pendingRuntimeBytes = null, detect = null, recommend = null, remember = () => {}, allowanceBytes = () => 10 * GIB,
  accepts = () => true,   // which models may be restored: uncensored mode never falls back to a standard one
  verify = null, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  let state = { phase: 'idle', model: null, error: null, step: null };
  let job = null;
  const set = (patch) => { state = { ...state, ...patch }; };

  async function ensureRuntime(largeRuntime = false) {
    // An installed runtime is upgraded to a GPU build where one helps. Failing to do so never stops a model starting on the CPU.
    if ((await runtime.health()).reachable) { await accelerate?.({ largeRuntime }).catch(() => {}); return; }
    if (!installRuntime) throw Object.assign(new Error('The runtime is not installed.'), { kind: 'runtime_install' });
    set({ phase: 'installing_runtime', step: 'Installing the runtime' });
    try { await installRuntime({ largeRuntime }); } catch (e) { throw Object.assign(new Error(e.message ?? 'The runtime could not be installed.'), { kind: 'runtime_install' }); }
    if (!(await runtime.health()).reachable) throw Object.assign(new Error('The runtime could not be installed.'), { kind: 'runtime_install' });
  }

  /** Starts the model and proves it answers a real request, not just that the process is up. */
  async function startAndVerify(model) {
    set({ phase: 'loading', model, step: 'Starting the model' });
    await runtime.load(model);
    set({ phase: 'verifying', step: 'Checking the model answers' });
    if (verify) await verify(model);
    else {
      const r = await runtime.request('/v1/chat/completions', { method: 'POST', body: { model, messages: [{ role: 'user', content: 'Reply with one word.' }], max_tokens: 8, stream: false }, timeoutMs: 120000 });
      if (!Array.isArray(r?.choices) || r.choices.length === 0) throw new Error('The model started but did not answer.');
    }
    remember(model);
  }

  async function run(model) {
    try {
      await ensureRuntime();
      const have = (await runtime.installedModels()).some((m) => m.name.toLowerCase() === model.toLowerCase());
      if (!have) { set({ phase: 'downloading', step: 'Downloading the model' }); await runtime.pull(model); }
      set({ phase: 'loading', step: 'Starting the model' });
      await runtime.load(model);
      remember(model);
      set({ phase: 'ready', step: null, error: null });
    } catch (e) {
      set({ phase: 'failed', error: e.message ?? String(e), step: null });
    }
  }

  /** Download with a bounded number of resumes: an interrupted transfer continues from the bytes already on disk. */
  async function downloadWithResume(name) {
    for (let attempt = 0; ; attempt += 1) {
      try { return await runtime.pull(name); } catch (e) {
        if (!NETWORK.has(e?.code) || attempt >= MAX_DOWNLOAD_RESUMES) throw e;
        set({ step: 'Connection interrupted. Resuming the download' });
        await sleep(1000 * (attempt + 1));
      }
    }
  }

  async function runAuto({ download, last, propose, largeRuntime = false }) {
    try {
      set({ phase: 'detecting', step: 'Checking this computer', error: null, model: null, attempts: 0, switchedToSmaller: false });
      const machine = detect ? await detect() : null;
      set({ hardware: machine ? { ramBytes: machine.memory?.totalBytes ?? null, availableBytes: machine.memory?.availableBytes ?? null, accelerator: machine.accelerator ?? 'none', gpu: machine.gpus?.[0]?.name ?? null } : null, allowanceBytes: allowanceBytes() });
      let attempts = 0;
      let lastFailure = null;

      // 1. A model that is already on this computer and fits what is free right now. Needs no internet and no download.
      const running = (await runtime.loadedModels().catch(() => [])).find((m) => accepts(m.name));
      if (running) { set({ phase: 'ready', step: null, model: running.name }); return; }
      const cached = (await runtime.installedModels()).filter((m) => accepts(m.name));
      const preferred = last;
      const usable = cached
        .map((m) => ({ ...m, plan: machine ? planModel(machine, m.sizeBytes) : { fit: 'unknown' } }))
        .filter((m) => m.plan.fit === 'fits' || m.plan.fit === 'unknown' || (m.plan.fit === 'tight' && preferred && m.name.toLowerCase() === preferred.toLowerCase()))
        .sort((a, b) => (preferred && b.name.toLowerCase() === preferred.toLowerCase()) - (preferred && a.name.toLowerCase() === preferred.toLowerCase()) || b.sizeBytes - a.sizeBytes);
      const oversized = cached.length - usable.length;
      for (const m of usable) {
        if (attempts >= MAX_MODEL_ATTEMPTS) break;
        attempts += 1;
        set({ attempts, model: m.name, step: 'Starting your AI model' });
        try { await ensureRuntime(largeRuntime); await startAndVerify(m.name); set({ phase: 'ready', step: null, error: null }); return; } catch (e) {
          lastFailure = e;
          if (RUNTIME_INSTALL.has(e.kind)) throw e;
          await runtime.stop?.();
          set({ switchedToSmaller: true });
        }
      }

      // 2. Nothing usable on this computer. Downloading is automatic only on a first setup, or when the customer asked for it.
      // Also proposed (never downloaded unasked) when every model already here is too large for this computer.
      if (!download && !(propose && ((cached.length === 0 && !last) || (cached.length > 0 && usable.length === 0)))) {
        throw new Error(cached.length === 0 ? 'No AI model is set up on this computer yet.'
          : oversized === cached.length ? 'The AI model on this computer needs more memory than is free right now. Close some apps and try again, or choose a smaller model.'
            : `Your AI model could not be started${lastFailure ? ` (${lastFailure.message})` : ''}.`);
      }
      if (!recommend || !machine) throw new Error('This computer could not be checked, so no model was chosen.');
      set({ phase: 'selecting', step: 'Choosing the best model for this computer', model: null });
      const rec = await recommend({ machine, installed: cached });
      if (rec.models.length === 0) throw new Error(rec.offline ? 'Badgr needs an internet connection once to download your first AI model. Connect, then try again.' : rec.smallest ? noFitMessage(machine, rec.smallest) : 'No model fits the memory that is free on this computer right now. Close some apps and try again.');
      const limit = allowanceBytes();
      const free = machine.disk?.freeBytes ?? null;
      // A tight fit (which starting a model allows) is taken only when nothing fits comfortably.
      const enough = rec.models.some((m) => m.fit === 'fits') ? 'fits' : 'tight';
      const fitsAllowance = rec.models.filter((m) => m.fit === enough && (m.sizeBytes ?? 0) <= limit);
      const needsDisk = (m) => Math.round((m.sizeBytes ?? 0) * 1.05) + DISK_MARGIN_BYTES;
      const fitsDisk = (m) => m.installed || free === null || needsDisk(m) <= free;
      let candidates = fitsAllowance.filter(fitsDisk);
      if (candidates.length === 0) {
        const smallestOk = rec.models.filter((m) => m.fit === enough).sort((a, b) => (a.sizeBytes ?? 0) - (b.sizeBytes ?? 0))[0];
        throw new Error(fitsAllowance.length > 0 && free !== null && smallestOk
          ? `There is not enough free disk space. The smallest model that fits needs about ${gb(needsDisk(smallestOk))} and ${gb(free)} is free. Free up some space and try again.`
          : `The models that fit this computer are larger than the ${gb(limit)} Badgr downloads by itself. Choose a model yourself in Models.`);
      }
      // A first launch only proposes: the person approves the download before anything is fetched, the runtime included.
      if (!download) { const [first] = candidates; set({ phase: 'approval', step: null, model: first.name, sizeBytes: first.sizeBytes, runtimeBytes: (await pendingRuntimeBytes?.(machine)) ?? null }); return; }
      let ceiling = Infinity;
      let spent = 0;   // bytes this run has already committed to downloads, kept even for a model removed after it failed to start
      while (candidates.length > 0 && attempts < MAX_MODEL_ATTEMPTS) {
        const pick = candidates[0];
        attempts += 1;
        set({ attempts, model: pick.name, sizeBytes: pick.sizeBytes, contextTokens: pick.contextTokens, step: 'Compatible model selected' });
        let downloaded = false;
        try {
          await ensureRuntime(largeRuntime);
          if (!pick.installed) {
            spent += pick.sizeBytes ?? 0;
            set({ phase: 'downloading', step: 'Downloading your AI model', downloadedBytes: spent });
            await downloadWithResume(pick.name);
            downloaded = true;
          }
          await startAndVerify(pick.name);
          set({ phase: 'ready', step: null, error: null });
          return;
        } catch (e) {
          lastFailure = e;
          if (RUNTIME_INSTALL.has(e.kind) || NETWORK.has(e?.code) || e?.code === 'disk_full') throw e;   // a smaller model cannot fix these; a partial download is kept so it resumes
          await runtime.stop?.();
          if (downloaded) await runtime.remove?.(pick.name).catch(() => {});   // do not keep a large file that cannot run here
          ceiling = pick.sizeBytes ?? ceiling;
          // The next try must be smaller AND fit what is left of the TOTAL allowance for this setup (a model already on disk costs nothing).
          candidates = candidates.filter((m) => (m.sizeBytes ?? 0) < ceiling && (m.installed || spent + (m.sizeBytes ?? 0) <= limit));
          set({ switchedToSmaller: true });
        }
      }
      if (candidates.length === 0 && spent > 0) throw new Error(`No model could be started, and the ${gb(limit)} Badgr downloads by itself for one setup is used up. Close some apps and try again, or choose a model yourself in Models.`);
      throw new Error(`No model could be started on this computer${lastFailure ? ` (${lastFailure.message})` : ''}. Close some apps and try again.`);
    } catch (e) {
      const friendly = e?.code === 'unreachable' ? 'The download was interrupted and could not resume. Check your connection and try again; it continues from where it stopped.'
        : e?.code === 'disk_full' ? 'The disk filled up while downloading. Free up some space and try again.'
          : (e.message ?? String(e));
      set({ phase: 'failed', error: friendly, step: null });
    }
  }

  return {
    state: () => ({ ...state }),
    busy: () => Boolean(job),
    /** Starts (or joins) the setup for one model. */
    start(model) {
      if (job) return job;
      state = { phase: 'starting', model, error: null, step: 'Starting' };
      job = run(model).finally(() => { job = null; });
      return job;
    },
    /**
     * Starts (or joins) the zero-configuration setup. `download: false` restores a cached model only (a restart, which must work
     * offline); true may also download one. `last` is the model that worked before; it is tried first.
     */
    auto({ download = true, last = null, propose = false, largeRuntime = false } = {}) {
      if (job) return job;
      state = { phase: 'starting', model: null, error: null, step: 'Starting' };
      job = runAuto({ download, last, propose, largeRuntime }).finally(() => { job = null; });
      return job;
    },
  };
}
