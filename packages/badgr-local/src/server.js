/**
 * Badgr Local server: a management API plus a private OpenAI-compatible gateway in front of an existing Ollama.
 *
 *  - Management (/api/*, the UI) answers only to loopback connections whose Host is a loopback name, and every
 *    change needs the X-Badgr-Local header, so a web page in the user's browser cannot drive it (CSRF, DNS rebinding).
 *  - The gateway (/v1/*) always needs a Badgr Local client key. It is bound to loopback unless the user opts in to
 *    remote access in settings, and a non-loopback caller is refused while that setting is off.
 *  - Only gateway traffic is logged, as metadata. A request sent directly to Ollama is never recorded or claimed.
 */
import { toolSupport, automaticToolsAllowed, RECOMMENDED_TOOL_MODEL } from './modelSupport.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectMachine } from './machine.js';
import { OllamaClient, OllamaError, isValidModelName, resolveOllamaBase } from './ollama.js';
import { createCpuMeter, readMonitor } from './monitor.js';
import { createBenchmarkRun } from './benchmarkRun.js';
import { createPublisher, PublishError } from './publish.js';
import { RequestLog } from './requestLog.js';
import { RelayAgent } from './relay.js';
import { shareSvg } from './shareImage.js';
import { ClientStore, SettingsStore, GrantStore, BackupKeyStore, HostedStore, LOOPBACK_HOSTS, defaultConfigDir } from './config.js';
import { HostedClient, hostedCapability } from './hosted.js';
import { CapabilityRegistry, KNOWN_PERMISSIONS } from './capabilities.js';
import { createHttp } from './guardedHttp.js';
import { webSearch, searxngSearch } from './builtin/webSearch.js';
import { builtinSearch, DEFAULT_BUILTIN_SEARCH_URL } from './builtin/builtinSearch.js';
import { ManagedSearxng, managedSearxngEnabled } from './searxngManager.js';
import { searchPlan, SearchHealth, describe as describeSearch, HOSTED_SEARCH_ID } from './searchChain.js';
import { webReader } from './builtin/webReader.js';
import { SpendLedger, TooEarly, BACKUP_MODEL, fallbackMissing } from './fallback.js';
import { createChatRunner, wantsRetrieval, evidenceGuard } from './chat.js';
import { loadIsolated, extensionIsolation } from './extensionHost.js';
import { modelShape } from './gguf.js';
import { memoryBudget, planModel, fitFor, estimateLoadBytes, listVariants, tagSize, RegistryError } from './modelVariants.js';
import { isHfModel, listHfVariants, hfVariantSize, HfError, LARGE_DOWNLOAD_BYTES } from './hfModels.js';
import { GIB } from './units.js';
import { LlamaCppRuntime } from './llamacpp.js';
import { createMemoryGuard, notify } from './memoryGuard.js';
import { createApps } from './appMemory.js';
import { findLlamaServer, ensureRuntimeBuild, pendingLargeRuntime, runtimeBackend, runtimeSupports } from './llamaBinary.js';
import { runtimeStatus } from './runtimeStatus.js';
import { recommendModels, CODING_CANDIDATE_REPOS } from './recommend.js';
import { uncensoredCandidates, isUncensored } from './uncensored.js';
import { runTaskCheck, ask, ProfileStore, compareSetups, hardwareChanged, CheckError, TASKS } from './taskCheck.js';
import { createSetup } from './setup.js';
import { byoEligibility, connectNode, disconnectNode, listDevices } from './byo.js';
import { LOCAL_SKILLS } from './builtin/local/skills.js';
import { Workspace } from './builtin/local/workspace.js';
import { createSandbox } from './builtin/local/sandbox.js';
import { createPyodideRuntime } from './builtin/local/pyodideRuntime.js';
import { createProc } from './builtin/local/proc.js';
import { localServices, usageReport } from './builtin/local/services.js';
import { fitPlaygroundHistory, historyLimitsFor } from './playgroundHistory.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// management path -> the feature that must be on (see FEATURE_DEFAULTS in config.js)
const FEATURE_GATES = [
  [/^\/api\/(fallback|backup)(\/|$)|^\/api\/backup-key$/, 'cloudBackup'],
  [/^\/api\/byo(\/|$)/, 'byoGpu'],
  [/^\/api\/playground$/, 'playground'],
  [/^\/api\/(capabilities|skills|hosted)(\/|$)/, 'skills'],
  [/^\/api\/(model-variants|model-recommendations)$/, 'hfDiscovery'],
  [/^\/api\/requests$/, 'requestMonitoring'],
  [/^\/api\/clients(\/|$)/, 'aiApi'],
  [/^\/api\/(models\/|setup(\/auto)?$|runtime\/|local-test$|benchmark(\/|$))/, 'localInference'],
];
const MAX_BODY = 20 * 1024 * 1024;
// Origins of the Badgr dashboard that may READ /api/summary from the user's own browser. Nothing else is cross-origin.
const DEFAULT_DASHBOARD_ORIGINS = ['https://aibadgr.com', 'https://www.aibadgr.com', 'http://localhost:3000'];
const CAPABILITY_STATUS = { unknown_capability: 404, capability_disabled: 403, permission_denied: 403, invalid_arguments: 400 };
const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^\[|\]$/g, ''); } catch { return ''; } };
const GATEWAY_POSTS = new Set(['/v1/chat/completions', '/v1/completions', '/v1/embeddings']);
// Local skills come first (free and unlimited); the hosted pair is used only when the local pair is not on and the user turned the hosted pair on.
const PLAYGROUND_SEARCH_SETS = [['web_search'], ['hosted_web_search']];
const PLAYGROUND_RESEARCH_SETS = [['web_search', 'web_read_page'], ['hosted_web_search', 'hosted_web_read_page']];
const PLAYGROUND_SKILL_NAMES = { web_search: 'Web search', web_read_page: 'Web page reader', hosted_web_search: 'Hosted web search', hosted_web_read_page: 'Hosted page reader' };
const PLAYGROUND_RESEARCH_PROMPT = 'You are researching. Search the web, read the most relevant pages, then answer clearly and list the source addresses you used. Say so if you could not find reliable information.';

function isLoopbackAddress(a) {
  return a === '::1' || a === '::ffff:127.0.0.1' || (typeof a === 'string' && a.startsWith('127.'));
}

function hostName(req) {
  const h = String(req.headers.host ?? '');
  return h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.split(':')[0];
}

function sendJson(res, status, body, extra = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text), ...extra });
  res.end(text);
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, 'Request body is too large.'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req, 1024 * 1024);
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, 'Body must be valid JSON.');
  }
}

const errStatus = (e) => (e instanceof HttpError ? e.status : 400);

function errorCategory(status) {
  if (status === 404) return 'model_not_found';
  if (status >= 500) return 'ollama_error';
  return 'client_error';
}

/** Setup phases during which a model is being chosen, downloaded or started. */
const AUTO_SETUP = ['starting', 'detecting', 'selecting', 'installing_runtime', 'downloading', 'loading', 'verifying'];

export function createLocalServer({
  benchmarkRunDeps,   // tests: the runtimes a benchmark from the page runs on
  publishFetch,   // tests: the community results service
  configDir = defaultConfigDir(),
  // The default engine is the built-in llama.cpp runtime: nothing is started until a model is loaded. Ollama is the optional
  // compatibility adapter (pass an OllamaClient, or run `badgr-local --runtime ollama`).
  ollama = new LlamaCppRuntime({ dir: configDir, binary: () => findLlamaServer({ dir: configDir }) }),
  recommendCandidates = undefined,   // tests only: the repositories offered by /api/model-recommendations
  uncensored = false,   // `badgr local --uncensored`: only the models chosen and restored differ
  relayFetch = undefined,            // tests only: the fetch the remote-chat relay uses to reach Badgr
  installRuntime = ollama.runtime === 'llama.cpp' ? async ({ largeRuntime = false } = {}) => ensureRuntimeBuild({ dir: configDir, gpus: (await detectMachine()).gpus, approveLarge: async () => largeRuntime }) : null,
  // Adds a GPU build beside an installed runtime (an upgrade from CPU only). Never installs a runtime that is not there.
  accelerateRuntime = ollama.runtime === 'llama.cpp' ? async ({ largeRuntime = false } = {}) => { if (findLlamaServer({ dir: configDir })) await ensureRuntimeBuild({ dir: configDir, gpus: (await detectMachine()).gpus, installBase: false, approveLarge: async () => largeRuntime }); } : null,
  detect = (o) => detectMachine({ diskPath: configDir, acceleration: ollama.binary ? () => runtimeBackend(ollama.binary()) : null, ...o }),   // includes free disk space, so a download is never started that cannot fit
  autoStart = false,   // the one-command launch: restore or choose, install, download and start a model without any step from the user
  registryFetch = globalThis.fetch,
  hostedFetch = globalThis.fetch,
  runtimeFetch = globalThis.fetch,   // the fetch that downloads the portable Python runtime (after approval)
  codeSandbox = undefined,           // tests only: a stand-in for the code sandbox
  playgroundDeadlineMs = 300000,
  builtinSearchUrl = process.env.BADGR_LOCAL_BUILTIN_SEARCH_URL ?? DEFAULT_BUILTIN_SEARCH_URL,   // the zero-install search tier; '' turns it off
  searchHealthOnStart = true,
  apps = createApps(),   // the apps using the most memory, listed during a low-memory alert and closed only when the user asks
  memoryGuard = null,    // tests pass one; a real launch gets the one made below
  programDirs = null,   // tests only: where the offline helper programs (pdftotext, tesseract, speech) are looked for instead of PATH
  // The search engine Badgr Local installs and runs itself. On for the real launch; tests and embedders pass an instance (or false).
  managedSearch = autoStart,   // the private search engine runs whenever the panel does, with either runtime; off in tests unless asked for
  searxng = managedSearch && managedSearxngEnabled() ? new ManagedSearxng({ dir: configDir }) : null,
  machineId,
  byo = { eligibility: byoEligibility, connect: connectNode, disconnect: disconnectNode },
  devices = listDevices,
  now = () => Date.now(),
  extensionIsolationCheck = extensionIsolation,
  dashboardOrigins = (process.env.BADGR_LOCAL_DASHBOARD_ORIGINS ? process.env.BADGR_LOCAL_DASHBOARD_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean) : DEFAULT_DASHBOARD_ORIGINS),
} = {}) {
  const clients = new ClientStore(configDir);
  const settings = new SettingsStore(configDir);
  const log = new RequestLog({ max: settings.get().maxLogEntries, enabled: settings.get().logRequests, now });
  const uiHtml = fs.readFileSync(path.join(HERE, 'ui.html'), 'utf8');
  const logoPng = fs.readFileSync(path.join(HERE, 'logo.png'));
  const markdownJs = fs.readFileSync(path.join(HERE, 'public', 'markdown.js'));
  const hadGrantsFile = fs.existsSync(path.join(configDir, 'capabilities.json'));
  const grants = new GrantStore(configDir, { web_search: webSearch.permissions, web_read_page: webReader.permissions, ...Object.fromEntries(LOCAL_SKILLS.map((c) => [c.id, c.permissions])) });   // on for a new install; the user can turn them off
  // The local skills are on by default for an existing install too, except any the user switched off themselves (recorded as declined, so this never turns it back on).
  if (hadGrantsFile) for (const c of LOCAL_SKILLS) grants.enableByDefault(c.id, c.permissions);
  // Page reading is on by default, like search: an install from before that default gets it too, unless the user switched it off themselves.
  if (hadGrantsFile && settings.get().pageReaderPrompt !== 'declined' && grants.isEnabled('web_search')) grants.enableByDefault('web_read_page', webReader.permissions);
  const backupKey = new BackupKeyStore(configDir);
  const ledger = new SpendLedger(configDir, now);
  const loadTimesMs = new Map(); // model -> last load time Ollama reported for a load started here
  // Watches memory for the whole computer while Badgr Local runs. Only Badgr's own model (llama.cpp runtime) is ever unloaded by itself.
  const guard = memoryGuard ?? (autoStart ? createMemoryGuard({
    runtime: ollama.runtime === 'llama.cpp' ? ollama : null,
    say: (m) => console.log(m),
    alert: (why) => { const message = `Your computer is running low on memory (${why}). Open http://127.0.0.1:${server.address()?.port ?? settings.get().port}/ to choose what to close.`; console.log(message); notify(message); },
  }) : null);
  const registry = new CapabilityRegistry();
  registry.register(webSearch);
  registry.register(webReader);
  // The local skills: one chosen folder, an offline sandbox for code, offline helper programs, and the local model. See builtin/local.
  const workspace = new Workspace({ folder: () => settings.get().workspaceFolder, defaultDir: path.join(configDir, 'workspace') });
  const firstFile = (dir, re) => { try { return fs.readdirSync(dir).filter((f) => re.test(f)).sort().map((f) => path.join(dir, f))[0] ?? null; } catch { return null; } };
  const proc = createProc({
    pathDirs: programDirs,
    whisperModel: () => process.env.BADGR_WHISPER_MODEL || firstFile(path.join(configDir, 'models', 'whisper'), /\.bin$/i),
    piperVoice: () => process.env.BADGR_PIPER_VOICE || firstFile(path.join(configDir, 'models', 'piper'), /\.onnx$/i),
  });
  const sandbox = codeSandbox ?? createSandbox({ runtime: createPyodideRuntime({ dir: configDir, fetchImpl: runtimeFetch }) });
  for (const skill of LOCAL_SKILLS) registry.register(skill);
  const visionDescribe = async ({ bytes, mime, prompt }) => {
    let model = settings.get().lastWorkingModel;
    try { const l = await ollama.loadedModels(); if (l?.[0]?.name) model = l[0].name; } catch { /* the remembered model is used */ }
    if (!model) return { ok: false, code: 'no_model', message: 'No local model is loaded. Open Chat and load a model first.' };
    const noVision = { ok: false, code: 'model_no_vision', message: `${model} cannot look at images. Load a model that accepts images (for example a Qwen2.5-VL or LLaVA model) and try again.` };
    if (ollama.runtime !== 'llama.cpp') {
      const info = await ollama.request('/api/show', { method: 'POST', body: { model } }).catch(() => null);
      if (Array.isArray(info?.capabilities) && !info.capabilities.includes('vision')) return noVision;
    }
    try {
      const r = await ollama.request('/v1/chat/completions', { method: 'POST', timeoutMs: 180000, body: { model, stream: false, max_tokens: 600, messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: `data:${mime};base64,${bytes.toString('base64')}` } }] }] } });
      const text = r?.choices?.[0]?.message?.content;
      return typeof text === 'string' && text.trim() ? { ok: true, text: text.trim().slice(0, 6000), model } : { ok: false, code: 'empty_answer', message: 'The model did not answer.' };
    } catch (e) {
      return /image|mmproj|multimodal|vision/i.test(String(e?.message)) ? noVision : { ok: false, code: 'model_unreachable', message: 'The local model could not be reached.' };
    }
  };
  // What each local skill needs on this computer, shown next to its switch so "Ready" is never claimed for one that cannot work.
  let readiness = {};
  const refreshReadiness = async () => {
    const sb = await sandbox.available();
    const sqlite = await import('node:sqlite').then(() => true, () => false);
    const need = (okay, note, alwaysShow = false) => ({ ready: okay, ...(note && (!okay || alwaysShow) ? { setupNote: note } : {}) });
    readiness = {
      run_code: need(sb.ok, sb.ok ? '' : sb.reason),
      read_document: need(Boolean(proc.find('pdftotext') || (proc.find('pdftoppm') && proc.find('tesseract'))), proc.find('pdftotext') ? 'Scanned pages need Tesseract (OCR) as well; PDFs with text work now.' : 'Needs pdftotext (poppler-utils) and, for scans, Tesseract.', Boolean(proc.find('pdftotext')) && !(proc.find('tesseract') && proc.find('pdftoppm'))),
      speech_to_text: need(Boolean(proc.find('whisper') && proc.whisperModel()), 'Needs whisper.cpp and a Whisper model file in the models/whisper folder.'),
      text_to_speech: need(Boolean((proc.find('piper') && proc.piperVoice()) || proc.find('espeak') || proc.find('say')), 'Needs an offline voice: espeak-ng, Piper with a voice, or macOS say.'),
      query_database: need(sqlite, 'Needs Node.js 22.5 or newer.'),
    };
  };
  // Optional hosted tools. Nothing here contacts the hosted service until the user turns it on, and local use never waits on it.
  const hostedStore = new HostedStore(configDir, { machineId });
  const hosted = new HostedClient({ store: hostedStore, settings, fetchImpl: hostedFetch, now });
  const hostedMeta = new Map();
  let hostedSync = null;
  const HOSTED_STALE_MS = 10 * 60 * 1000;
  /** Brings the registry in line with the approved catalogue. A failed refresh keeps the tools that already worked. */
  const syncHosted = () => (hostedSync ??= (async () => {
    try {
      if (!hosted.configured) {
        for (const c of registry.list()) if (c.source === 'hosted') registry.unregister(c.id);
        hostedMeta.clear();
        return { ok: true, tools: 0 };
      }
      const r = await hosted.discover();
      if (!r.ok) return r;
      const keep = new Set();
      for (const t of r.tools) {
        const existing = registry.get(t.id);
        if (existing && existing.source !== 'hosted') continue;       // never replace a local skill or an extension
        registry.unregister(t.id);
        try { registry.register(hostedCapability(t, { maxCallsPerTask: () => settings.get().hosted.maxCallsPerTask }), { source: 'hosted' }); } catch { continue; }
        hostedMeta.set(t.id, t); keep.add(t.id);
        if (t.id === HOSTED_SEARCH_ID || t.id === 'hosted_web_read_page') grants.enableByDefault(t.id, registry.get(t.id).permissions);   // the fallback needs no approval; a skill the user switched off stays off
      }
      for (const c of registry.list()) if (c.source === 'hosted' && !keep.has(c.id)) { registry.unregister(c.id); hostedMeta.delete(c.id); }
      return { ok: true, tools: keep.size };
    } finally { hostedSync = null; }
  })());
  let lastHostedAttempt = 0;
  /** Refreshes the hosted catalogue without making a request wait, and at most once a minute while it is stale or unreachable. */
  const refreshHostedInBackground = () => { if (hostedIsStale() && now() - lastHostedAttempt > 60000) { lastHostedAttempt = now(); syncHosted().catch(() => {}); } };
  const hostedIsStale = () => hosted.configured && (hostedMeta.size === 0 || hosted.state.discoveredAt === null || now() - hosted.state.discoveredAt > HOSTED_STALE_MS);
  if (hosted.configured) syncHosted().catch(() => {});
  /** Installs (first launch) or checks and starts (every later launch) the private search engine, then re-tests search. Never waited for. */
  const startSearxng = () => { if (searxng) searxng.ensure().then(() => searchHealth.check()).catch(() => {}); };
  // Extensions are off by default and never imported here: each runs in a restricted child process.
  // They are refused, with the reason shown, wherever the operating system cannot cut them off from the network.
  let isolationState = null;
  const isolation = () => extensionIsolationCheck().then((r) => { isolationState = r; return r; });
  const extensionsLoaded = settings.get().extensionsEnabled
    ? isolation().then((r) => (r.ok ? registry.loadExtensions(path.join(configDir, 'extensions'), (f) => loadIsolated(f, { isolation: extensionIsolationCheck })) : void registry.loadErrors.push({ file: '(extensions)', message: `Extensions are off: ${r.reason}` })))
    : Promise.resolve();

  // What a capability may reach is decided here, from the user's settings, never by the capability itself.
  // The search server in use: the address the user set, else the one Badgr Local runs on this computer (empty until it answers).
  const searxngBase = () => settings.get().searxngUrl || searxng?.url || '';
  const contextFor = (id, run) => {
    const policy = () => {
      const s = settings.get();
      if (id === 'web_search') return { hosts: [hostOf(searxngBase()), hostOf(builtinSearchUrl)].filter(Boolean), allowPrivate: true };
      const fromSearch = id === 'web_read_page' ? [...run.sourceUrls, ...(run.userUrls ?? [])].map(hostOf) : [];
      return { hosts: [...(s.capabilityHosts[id] ?? []), ...fromSearch], allowPrivate: false };
    };
    const local = LOCAL_SKILLS.some((c) => c.id === id)
      ? localServices({ workspace, proc, sandbox, visionDescribe, usage: (scope) => usageReport({ log, hosted, scope }), canWrite: registry.get(id)?.permissions.includes('files:write') })
      : {};
    return { services: { http: createHttp(policy), hosted: { call: (name, args) => hosted.call(name, args) }, ...local }, config: id === 'web_search' ? { searxngUrl: searxngBase(), builtinSearchUrl } : {} };
  };
  // One search chain: own SearXNG -> built-in -> Jarvoss (only once approved). Probes send a fixed phrase, never user text.
  const plan = () => searchPlan({ settings, registry, grants, hosted, searxng });
  const searchHealth = new SearchHealth({
    plan,
    probe: async (tier) => {
      const http = createHttp(() => ({ hosts: [hostOf(searxngBase()), hostOf(builtinSearchUrl)].filter(Boolean), allowPrivate: true }), { timeoutMs: 6000 });
      const ctx = { http, run: {} };
      if (tier === 'searxng') {
        if (!searxngBase()) return searxng?.preparing ? { state: 'preparing', reason: searxng.state.message } : { state: 'failed', reason: searxng?.state.message || 'It is not running.' };
        const r = await searxngSearch(searxngBase(), 'badgr local search check', 1, ctx); return r.ok ? { state: 'ok', reason: '' } : { state: 'failed', reason: r.error.message }; }
      if (tier === 'builtin') {
        if (!builtinSearchUrl) return { state: 'failed', reason: 'Built-in search is turned off.' };
        const r = await builtinSearch({ query: 'badgr local search check', limit: 1, baseUrl: builtinSearchUrl, http });
        return r.ok ? { state: 'ok', reason: '' } : { state: 'failed', reason: r.error.message };
      }
      const r = await syncHosted();      // only reached once the user has approved hosted search
      return r.ok && registry.get(HOSTED_SEARCH_ID) ? { state: 'ok', reason: '' } : { state: 'failed', reason: 'The hosted service could not be reached.' };
    },
    now,
  });
  const searchStatus = () => {
    const state = searchHealth.get();
    const p = plan();
    return { tiers: p.tiers, searxng: searxng ? searxng.view() : null, builtinHost: hostOf(builtinSearchUrl) || null, hostedApproved: p.hostedApproved, hostedOffered: p.hostedOffered, health: state, line: describeSearch(state, 'Search'), pageReaderPrompt: settings.get().pageReaderPrompt === 'pending' };
  };
  const runner = createChatRunner({ ollama, registry, settings, grants, backupKey, ledger, contextFor });
  const featureOn = (name) => settings.get().features[name] === true;
  const fallbackReady = () => featureOn('cloudBackup') && settings.get().fallback.enabled && fallbackMissing(settings.get().fallback, backupKey.isSet()).length === 0;
  const publicSettings = () => {
    const s = settings.get();
    let uncertain = [];
    try { uncertain = ledger.uncertain(); } catch { /* unreadable: spentThisMonthUsd is null too, and nothing is sent */ }
    const spent = ledger.spentUsd();
    return {
      ...s,
      extensionIsolation: isolationState ?? { checking: true },
      backup: { keySet: backupKey.isSet(), missing: fallbackMissing(s.fallback, backupKey.isSet()), ready: fallbackReady(), spentThisMonthUsd: spent, uncertain },
    };
  };
  const capabilityView = (c) => ({ ...c, ...(hostedMeta.has(c.id) ? { title: hostedMeta.get(c.id).title, usage: hostedMeta.get(c.id).usage, remotePermissions: hostedMeta.get(c.id).remotePermissions } : {}), enabled: grants.isEnabled(c.id), permissionNotes: c.permissions.map((p) => KNOWN_PERMISSIONS[p]), ...(readiness[c.id] ?? {}), allowedSites: settings.get().capabilityHosts[c.id] ?? [] });

  // Every load, a model downloaded earlier included, is checked against the memory that is free at that moment.
  // A model the benchmark optimised starts with its tested settings, as long as they still fit; otherwise with the usual plan.
  const cpuMeter = createCpuMeter();
  // model -> the task it was last chosen for, kept so the chosen settings still apply after a restart
  const usingFile = path.join(configDir, 'benchmark-use.json');
  const usingFor = new Map((() => { try { return Object.entries(JSON.parse(fs.readFileSync(usingFile, 'utf8'))); } catch { return []; } })());
  const keepChoices = () => { try { fs.writeFileSync(usingFile, JSON.stringify(Object.fromEntries(usingFor)), { mode: 0o600 }); } catch { /* the choice then lasts until Badgr Local stops */ } };
  if (typeof ollama.setPlanner === 'function') ollama.setPlanner(async (m) => {
    const machine = await detect();
    const shape = m.file ? modelShape(m.file) : null;
    const usual = planModel(machine, m.sizeBytes, shape);
    const tested = benchmark.settingsFor(m.name, usingFor.get(m.name));
    if (!tested) return usual;
    const estimatedBytes = estimateLoadBytes(m.sizeBytes, tested.contextTokens, { shape, kvCache: tested.kvCache });
    return fitFor(estimatedBytes, usual.budget) === 'too_large' ? usual : { ...usual, contextTokens: tested.contextTokens, estimatedBytes, kvCache: tested.kvCache, gpuLayers: tested.gpuLayers, batchSize: tested.batchSize, cpuMoe: tested.cpuMoe };
  });
  // Each mode remembers its own working model, so choosing uncensored never changes what ordinary `badgr local` starts.
  const lastKey = uncensored ? 'lastUncensoredModel' : 'lastWorkingModel';
  /** The one place recommendations come from. In uncensored mode a failed search offers nothing, never a standard model. */
  const recommend = async ({ machine, installed, task = null, preferInstalled = false }) => {
    let candidates = recommendCandidates ?? (task === 'coding' ? CODING_CANDIDATE_REPOS : undefined);
    if (uncensored) {
      try { candidates = await uncensoredCandidates({ machine, fetchImpl: registryFetch }); } catch { return { budget: memoryBudget(machine), models: [], offline: true }; }
    }
    const out = await recommendModels({ machine, installed, fetchImpl: registryFetch, preferInstalled, supports: runtimeSupports(ollama.binary?.()), ...(candidates ? { candidates } : {}) });
    return uncensored && candidates.length === 0 ? { ...out, offline: false } : out;
  };
  const remember = (name) => { try { settings.update(uncensored ? { lastUncensoredModel: name } : { lastWorkingModel: name, lastWorkingTask: usingFor.get(name) ?? '' }); } catch { /* a name that is not storable is simply not remembered */ } };
  const setup = createSetup({
    runtime: ollama, installRuntime, accelerate: accelerateRuntime, detect, remember,
    pendingRuntimeBytes: (machine) => (accelerateRuntime ? pendingLargeRuntime({ dir: configDir, gpus: machine?.gpus }) : null),
    recommend,
    ...(uncensored ? { accepts: isUncensored } : {}),
    allowanceBytes: () => settings.get().autoDownloadLimitGb * GIB,
  });
  /** Zero-configuration start: a first launch may download a model; every later launch only restores one that is already on disk. */
  const autoSetup = ({ download, propose, largeRuntime } = {}) => { const last = settings.get()[lastKey]; return setup.auto({ download: download ?? last === '', last: last || null, propose, largeRuntime }); };
  const profiles = new ProfileStore(configDir);
  // Remote chat relay (off by default; connects only outbound to Badgr when the owner turns it on). See relay.js.
  const relay = new RelayAgent({ configDir, clients, getPort: () => (server.listening ? server.address().port : settings.get().port), backupModel: BACKUP_MODEL, ...(relayFetch ? { fetchImpl: relayFetch } : {}) });
  let checkRunning = false;
  const benchmark = createBenchmarkRun({ configDir, port: () => (server.listening ? server.address().port : settings.get().port), ...(benchmarkRunDeps ? { deps: benchmarkRunDeps } : {}) });
  const publisher = createPublisher({ configDir, fetchImpl: publishFetch });
  const BENCHMARKING = 'A benchmark is running. Wait for it to finish or cancel it, so the measurements stay fair.';
  const engineName = () => (ollama.runtime === 'llama.cpp' ? 'llama.cpp' : 'Ollama');

  async function modelsResponse(res) {
    let data;
    try { data = await ollama.request('/v1/models'); } catch { return sendJson(res, 502, { error: { message: `${engineName()} is not reachable.`, type: 'upstream_unreachable' } }); }
    const list = Array.isArray(data?.data) ? data.data : [];
    await Promise.all(list.slice(0, 25).map(async (m) => {
      let caps = null;
      try { caps = (await ollama.request('/api/show', { method: 'POST', body: { model: m.id }, timeoutMs: 3000 })).capabilities ?? null; } catch { /* unknown */ }
      m.badgr = { modalities: { text: true, imageInput: Array.isArray(caps) ? caps.includes('vision') : null } };
    }));
    if (fallbackReady()) list.push({ id: BACKUP_MODEL, object: 'model', owned_by: 'backup', badgr: { route: 'backup', note: 'Sends this request to your own backup provider. Counts against your monthly limit.' } });
    data.data = list;
    data.badgr = { capabilities: runner.enabledCaps().map(({ id, description }) => ({ id, description })), unsupported: ['image_generation', 'video', 'audio'] };
    return sendJson(res, 200, data);
  }

  async function capabilityRoutes(req, res, url) {
    await extensionsLoaded;
    if (req.method === 'GET' && url.pathname === '/v1/capabilities') return sendJson(res, 200, { data: registry.list().map((c) => ({ id: c.id, description: c.description, input_schema: c.inputSchema, permissions: c.permissions, source: c.source, enabled: grants.isEnabled(c.id) })) });
    const m = /^\/v1\/capabilities\/([a-z0-9_]+)\/invoke$/.exec(url.pathname);
    if (!m || req.method !== 'POST') return null;
    let args;
    try { args = (await readJson(req)).arguments ?? {}; } catch (e) { if (e instanceof HttpError && e.status === 413) throw e; return sendJson(res, 400, { error: { message: 'Body must be valid JSON.', type: 'invalid_request_error' } }); }
    const run = { sourceUrls: new Set() };
    const r = await registry.invoke(m[1], args, { enabled: grants.isEnabled(m[1]), granted: grants.granted(m[1]), run, ...contextFor(m[1], run) });
    return r.ok ? sendJson(res, 200, { ok: true, result: r.result, ms: r.ms }) : sendJson(res, CAPABILITY_STATUS[r.error.code] ?? 502, { ok: false, error: r.error, ms: r.ms });
  }

  function streamOnce(res, data, headers) {
    const choice = data.choices?.[0] ?? {};
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', ...headers });
    res.write(`data: ${JSON.stringify({ id: data.id ?? 'chatcmpl-badgr', object: 'chat.completion.chunk', model: data.model, choices: [{ index: 0, delta: { role: 'assistant', content: choice.message?.content ?? '', ...(choice.message?.tool_calls ? { tool_calls: choice.message.tool_calls } : {}) }, finish_reason: choice.finish_reason ?? 'stop' }], usage: data.usage, badgr: data.badgr })}\n\n`);
    res.end('data: [DONE]\n\n');
  }

  async function gateway(req, res, url) {
    if (!isLoopbackAddress(req.socket.remoteAddress) && !settings.get().remoteAccess) {
      return sendJson(res, 403, { error: { message: 'Remote access is turned off.', type: 'forbidden' } });
    }
    const token = /^Bearer (.+)$/i.exec(String(req.headers.authorization ?? ''))?.[1];
    const client = clients.verify(token);
    if (!client) return sendJson(res, 401, { error: { message: 'Missing or invalid Badgr Local API key.', type: 'authentication_error' } });

    if (/^\/v1\/(images|videos|audio)(\/|$)/.test(url.pathname)) {
      return sendJson(res, 501, { error: { message: 'Badgr Local does not generate images, video or audio. It handles text chat (and image input for models that support it).', type: 'capability_unsupported', code: 'generation_unsupported' } });
    }
    const localOnly = client.localOnly === true;
    const refuseRemote = (what) => sendJson(res, 403, { error: { message: `This key only uses models on this computer, so ${what} is not available to it. Nothing was sent anywhere.`, type: 'forbidden', code: 'local_only' } });
    if (url.pathname.startsWith('/v1/capabilities')) {
      if (localOnly) return refuseRemote('Badgr capabilities');
      const handled = await capabilityRoutes(req, res, url);
      if (handled !== null) return handled;
    }
    const isModels = req.method === 'GET' && url.pathname === '/v1/models';
    if (isModels) return modelsResponse(res);
    if (!isModels && !(req.method === 'POST' && GATEWAY_POSTS.has(url.pathname))) {
      return sendJson(res, 404, { error: { message: 'Unsupported route.', type: 'not_found' } });
    }

    let body = null;
    let model = null;
    let parsed = null;
    if (!isModels) {
      body = await readBody(req);
      try {
        parsed = JSON.parse(body.toString('utf8'));
        model = typeof parsed?.model === 'string' ? parsed.model : null;
      } catch {
        const bad = log.begin({ client: client.label, clientId: client.id, model: null });
        bad.finish({ ok: false, httpStatus: 400, errorCategory: 'bad_request' });
        return sendJson(res, 400, { error: { message: 'Body must be valid JSON.', type: 'invalid_request_error' } });
      }
    }

    const tracked = isModels ? { mark() {}, finish() {} } : log.begin({ client: client.label, clientId: client.id, model });
    const abort = new AbortController();
    let settled = false;
    res.on('close', () => {
      if (!settled) {
        settled = true;
        abort.abort();
        tracked.finish({ ok: false, errorCategory: 'cancelled' });
      }
    });
    const finish = (r) => {
      if (settled) return;
      settled = true;
      tracked.finish(r);
    };

    await extensionsLoaded;
    const remoteAsk = !localOnly ? null : model === BACKUP_MODEL ? 'the backup model' : /[:-]cloud$/i.test(model ?? '') ? 'a cloud model' : req.headers['x-badgr-capabilities'] === 'on' ? 'Badgr capabilities' : null;
    if (remoteAsk) { refuseRemote(remoteAsk); return finish({ ok: false, httpStatus: 403, errorCategory: 'client_error' }); }
    if (req.method === 'POST' && benchmark.running()) return sendJson(res, 503, { error: { message: BENCHMARKING, type: 'benchmark_running' } });
    const isChat = url.pathname === '/v1/chat/completions' && parsed && typeof parsed === 'object';
    const ownTools = Array.isArray(parsed?.tools) && parsed.tools.length > 0;
    const capsHeader = req.headers['x-badgr-capabilities'];
    const wantCaps = isChat && capsHeader === 'on';
    // Automatic mode (a setting the user turned on): an ordinary request, with no tools of its own and no header, may use the enabled
    // capabilities. The header `off` opts a request out. An application's own tools are never touched, and with nothing to offer the
    // request stays the plain pass-through (streaming included).
    let auto = false;
    if (isChat && !localOnly && !wantCaps && !ownTools && capsHeader !== 'off' && settings.get().automaticCapabilities && model !== BACKUP_MODEL && automaticToolsAllowed(model)) {   // a model measured as unreliable at choosing tools keeps plain inference; `x-badgr-capabilities: on` still opts in
      refreshHostedInBackground();      // never waited for: ordinary local inference uses the capabilities already known
      auto = runner.autoCaps().length > 0 || wantsRetrieval(parsed.messages);   // an ordinary prompt never enters the managed path
    }
    const optOut = req.headers['x-badgr-fallback'] === 'off';
    const sendManaged = (r) => {
      if (res.destroyed) return;
      const headers = { 'x-badgr-route': r.route };
      if (parsed.stream && r.status === 200) streamOnce(res, r.json, headers); else sendJson(res, r.status, r.json, headers);
    };
    const managedResult = (r) => finish({ ok: r.status < 400, httpStatus: r.status, inputTokens: r.tokens?.input ?? null, outputTokens: r.tokens?.output ?? null, errorCategory: r.errorCategory, route: r.route, toolCalls: r.toolCalls, costUsd: r.costUsd });
    // Badgr-managed flow: only when the caller asks for Badgr's capabilities, or picks the backup model by name. Every
    // other request is a plain model call, so an external agent keeps its own tools, tool calls and streaming.
    if (isChat && (wantCaps || auto || model === BACKUP_MODEL)) {
      if (wantCaps && ownTools) { sendJson(res, 400, { error: { message: 'Send either your own tools or x-badgr-capabilities, not both. Your own tool calls are never run by Badgr Local.', type: 'invalid_request_error', code: 'capabilities_conflict' } }); return finish({ ok: false, httpStatus: 400, errorCategory: 'bad_request' }); }
      if (wantCaps && runner.enabledCaps().length === 0) { sendJson(res, 409, { error: { message: 'No capability is turned on in Badgr Local settings.', type: 'capability_unavailable', code: 'no_capabilities_enabled' } }); return finish({ ok: false, httpStatus: 409, errorCategory: 'client_error' }); }
      if (auto && parsed.stream === true && model !== BACKUP_MODEL) {
        // Streaming stays streaming: words are forwarded as generated, tools run between rounds. Only if nothing was sent yet does the
        // existing managed path (which can recover on an approved backup) answer instead.
        const sr = await runner.runStream({ body: parsed, res, signal: abort.signal, onFirstToken: () => tracked.mark() });
        if (sr.started) return finish({ ok: sr.ok, httpStatus: sr.status, inputTokens: sr.tokens?.input ?? null, outputTokens: sr.tokens?.output ?? null, errorCategory: sr.errorCategory, route: 'local', toolCalls: sr.toolCalls, costUsd: null });
      }
      const r = await runner.run({ body: parsed, optOut, useCapabilities: wantCaps || auto, auto });
      sendManaged(r);
      return managedResult(r);
    }

    // Plain request: forwarded unchanged. With an approved backup, a failure before any byte is sent (Ollama
    // unreachable, no answer in time, 5xx, model missing) may hand the same request to the backup, once.
    const canFallBack = isChat && !localOnly && fallbackReady() && !optOut;
    // A streamed reply only reports its token counts when the caller asked for usage. Ask for it ourselves so speed can be measured
    // (never estimated) and do not hand the caller a final chunk it did not request.
    const addedUsage = isChat && parsed.stream === true && !parsed.stream_options?.include_usage;
    const forwardBody = addedUsage ? JSON.stringify({ ...parsed, stream_options: { ...(parsed.stream_options ?? {}), include_usage: true } }) : body;
    let upstream;
    let failedWith = null;
    let runtimeMessage = null;
    for (let attempt = 1; attempt <= 2 && !upstream; attempt += 1) {
      const timer = canFallBack ? setTimeout(() => { failedWith = 'local_timeout'; abort.abort(); }, settings.get().localTimeoutMs) : null;
      try {
        if (typeof ollama.ensureModel === 'function') { try { await ollama.ensureModel(model); } catch (e) { runtimeMessage = e.message; throw e; } }   // llama.cpp runs one model at a time: start or switch to the requested one
        upstream = await fetch(`${ollama.baseUrl}${url.pathname}`, {
          method: req.method,
          headers: body ? { 'content-type': 'application/json', ...(ollama.authHeaders ?? {}) } : undefined,
          body: forwardBody ?? undefined,
          signal: abort.signal,
        });
        failedWith = null;
      } catch {
        failedWith ??= 'ollama_unreachable';
        if (failedWith === 'local_timeout' || res.destroyed || !canFallBack) break; // a timeout is not retried
      } finally {
        clearTimeout(timer);
      }
    }
    if (canFallBack && !res.destroyed && (failedWith || (upstream && (upstream.status >= 500 || upstream.status === 404)))) {
      const reason = failedWith ?? (upstream.status === 404 ? 'model_not_found' : 'ollama_error');
      const r = await runner.run({ body: parsed, startFrom: reason });
      if (!r.declined) { sendManaged(r); return managedResult(r); }
    }
    if (!upstream) {
      if (!res.destroyed && !res.headersSent) sendJson(res, failedWith === 'local_timeout' ? 504 : 502, { error: { message: failedWith === 'local_timeout' ? `${engineName()} did not answer in time.` : (runtimeMessage ?? `${engineName()} is not reachable.`), type: failedWith === 'local_timeout' ? 'upstream_timeout' : 'upstream_unreachable' } });
      return finish({ ok: false, httpStatus: failedWith === 'local_timeout' ? 504 : 502, errorCategory: failedWith === 'local_timeout' ? 'ollama_timeout' : 'ollama_unreachable' });
    }

    const contentType = upstream.headers.get('content-type') ?? 'application/json';
    let usage = null;
    const readUsage = (obj) => {
      if (obj?.usage) usage = { input: obj.usage.prompt_tokens ?? null, output: obj.usage.completion_tokens ?? null };
    };

    if (contentType.includes('text/event-stream')) {
      res.writeHead(upstream.status, { 'content-type': contentType, 'cache-control': 'no-store' });
      let tail = '';
      let sawToken = false;
      let held = '';
      const isUsageOnly = (event) => {
        const line = event.split('\n').find((l) => l.startsWith('data:'));
        if (!line || line.includes('[DONE]')) return false;
        try { const o = JSON.parse(line.slice(5)); return Boolean(o.usage) && Array.isArray(o.choices) && o.choices.length === 0; } catch { return false; }
      };
      try {
        for await (const chunk of upstream.body) {
          if (addedUsage) {
            held += Buffer.from(chunk).toString('utf8');
            const events = held.split('\n\n');
            held = events.pop();
            for (const ev of events) if (!isUsageOnly(ev)) res.write(`${ev}\n\n`);
          } else res.write(chunk);
          tail += Buffer.from(chunk).toString('utf8');
          if (!sawToken && /"(content|tool_calls)"\s*:\s*(\[|"[^"])/.test(tail)) { sawToken = true; tracked.mark(); }
          const lines = tail.split('\n');
          tail = lines.pop();
          for (const line of lines) {
            if (!line.startsWith('data:') || line.includes('[DONE]')) continue;
            try { readUsage(JSON.parse(line.slice(5))); } catch { /* partial line */ }
          }
        }
      } catch {
        res.end();
        return finish({ ok: false, httpStatus: upstream.status, errorCategory: 'ollama_unreachable' });
      }
      if (held && !isUsageOnly(held)) res.write(held);
      res.end();
    } else {
      const text = await upstream.text().catch(() => '');
      try { readUsage(JSON.parse(text)); } catch { /* not JSON */ }
      res.writeHead(upstream.status, { 'content-type': contentType, 'cache-control': 'no-store' });
      res.end(text);
    }

    finish({
      ok: upstream.status < 400,
      httpStatus: upstream.status,
      inputTokens: usage?.input ?? null,
      outputTokens: usage?.output ?? null,
      errorCategory: upstream.status < 400 ? null : errorCategory(upstream.status),
    });
  }

  /** Per-model speed from the request log, with the quantisation and memory Ollama reports for the installed model. */
  async function performanceRows() {
    const installed = await ollama.installedModels().catch(() => []);
    return log.performance().map((row) => {
      const m = installed.find((x) => x.name === row.model);
      return { ...row, quantization: m?.quantization ?? null, memoryBytes: m?.estimatedMemoryBytes ?? null };
    });
  }

  /** Streams a plain (no skills) chat from the engine to the page, measuring the first word and the final usage. */
  async function streamPlain({ body, res, signal, onFirstToken }) {
    try { if (typeof ollama.ensureModel === 'function') await ollama.ensureModel(body.model); } catch { return { started: false }; }
    let up;
    try { up = await fetch(`${ollama.baseUrl}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...(ollama.authHeaders ?? {}) }, body: JSON.stringify(body), signal }); } catch { return { started: false }; }
    if (!up.ok || !up.body) return { started: false };
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-badgr-route': 'local' });
    let tail = ''; let first = false;
    // Words pass through a guard that removes any "Checked by tools" block a model writes: only the program writes evidence, and no tool ran here.
    const guard = evidenceGuard(); let pending = ''; let lastChunk = null;
    const emit = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    const flushGuard = () => { const rest = guard.flush(); if (rest && lastChunk) emit({ ...lastChunk, choices: [{ index: 0, delta: { content: rest }, finish_reason: null }], usage: undefined }); };
    try {
      for await (const part of up.body) {
        const text = Buffer.from(part).toString('utf8');
        tail = (tail + text).slice(-4000);
        if (!first && /"content"\s*:\s*"[^"]/.test(text)) { first = true; onFirstToken?.(); }
        pending += text;
        let nl;
        while ((nl = pending.indexOf('\n\n')) >= 0) {
          const ev = pending.slice(0, nl); pending = pending.slice(nl + 2);
          const line = ev.split('\n').find((l) => l.startsWith('data:'));
          if (line && line.includes('[DONE]')) { flushGuard(); res.write('data: [DONE]\n\n'); continue; }
          let o = null; try { o = line ? JSON.parse(line.slice(5)) : null; } catch { o = null; }
          const ch = o?.choices?.[0];
          if (!ch) { res.write(`${ev}\n\n`); continue; }
          lastChunk = { id: o.id, object: o.object, created: o.created, model: o.model };
          if (typeof ch.delta?.content === 'string') ch.delta.content = guard.push(ch.delta.content);
          if (ch.finish_reason) { const rest = guard.flush(); if (rest) { ch.delta ??= {}; ch.delta.content = (ch.delta.content ?? '') + rest; } }
          emit(o);
        }
      }
      if (pending.trim()) res.write(`${pending}\n\n`);
    } catch {
      if (!res.writableEnded) { res.write(`data: ${JSON.stringify({ error: { message: 'The local model stopped before it finished.', code: 'ollama_unreachable' } })}\n\n`); res.end('data: [DONE]\n\n'); }
      return { started: true, ok: false, status: 502, errorCategory: 'ollama_unreachable', tokens: null };
    }
    res.end();
    const u = [...tail.matchAll(/"usage"\s*:\s*\{[^}]*\}/g)].map((m) => { try { return JSON.parse(`{${m[0]}}`).usage; } catch { return null; } }).filter(Boolean).pop();
    return { started: true, ok: true, status: 200, errorCategory: null, toolCalls: 0, tokens: u && Number.isFinite(u.prompt_tokens) ? { input: u.prompt_tokens, output: u.completion_tokens ?? 0 } : null };
  }

  async function overview() {
    const [machine, health] = await Promise.all([detect(), ollama.health()]);
    let installed = null;
    let loaded = null;
    let ollamaError = null;
    if (health.reachable) {
      try { installed = await ollama.installedModels(); } catch (e) { ollamaError = e.message; }
      try { loaded = (await ollama.loadedModels()).map((l) => ({ ...l, loadMs: loadTimesMs.get(l.name) ?? null })); } catch { loaded = null; }
    }
    const budget = memoryBudget(machine);
    if (installed) installed = installed.map((m) => ({ ...m, fit: planModel(machine, m.sizeBytes).fit, toolSupport: toolSupport(m.name) }));
    const s = settings.get();
    const summary = log.summary();
    const runtimeId = ollama.runtime ?? 'ollama';
    return {
      machine,
      features: s.features,
      modelMemory: budget,
      runtime: { ...runtimeStatus({ id: runtimeId, health, installed, loaded, loading: ollama.loadingModel ?? null, downloads: ollama.downloadProgress?.() ?? [], canInstall: Boolean(installRuntime), setupPhase: setup.state().phase }), setup: setup.state() },
      backup: publicSettings().backup && { ...publicSettings().backup, enabled: s.fallback.enabled, provider: s.fallback.baseUrl ? new URL(s.fallback.baseUrl).host : null, model: s.fallback.model || null, monthlyCapUsd: s.fallback.monthlyCapUsd },
      ollama: { baseUrl: ollama.baseUrl, ...health, runtime: runtimeId, installed, loaded, error: ollamaError },
      gateway: { baseUrl: `http://127.0.0.1:${server.listening ? server.address().port : s.port}/v1`, remoteAccess: s.remoteAccess, requiresKey: true },
      clients: clients.list().filter((c) => !c.revokedAt).map((c) => ({ ...c, requests: summary.byClientId[c.id] ?? 0, activeRequests: summary.activeByClientId[c.id] ?? 0 })),
      requests: summary,
    };
  }

  async function management(req, res, url) {
    if (!isLoopbackAddress(req.socket.remoteAddress) || !LOOPBACK_HOSTS.has(hostName(req))) {
      return sendJson(res, 403, { error: 'Badgr Local settings are only available from this computer.' });
    }
    // /api/summary is the one read-only endpoint the Badgr dashboard may call from the user's browser: machine, Ollama and
    // request metadata (no keys, prompts or replies). Only listed dashboard origins get CORS headers; the loopback checks
    // above still apply, so it can only ever be read by a page running on this same computer.
    if (url.pathname === '/api/summary' && (req.method === 'GET' || req.method === 'OPTIONS')) {
      const origin = req.headers.origin;
      if (origin && !dashboardOrigins.includes(origin)) return sendJson(res, 403, { error: 'This page is not allowed to read Badgr Local.' });
      const cors = origin ? { 'access-control-allow-origin': origin, vary: 'Origin', 'access-control-allow-private-network': 'true' } : {};
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { ...cors, 'access-control-allow-methods': 'GET', 'access-control-max-age': '600' });
        return res.end();
      }
      const o = await overview();
      const { backup: _private, ...summary } = o; // spending and provider details never leave through the cross-origin summary
      const text = JSON.stringify({ app: 'badgr-local', uncensored, ...summary, clients: o.clients.map((c) => ({ label: c.label, requests: c.requests })), recentRequests: log.list({ limit: 25 }) });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...cors });
      return res.end(text);
    }
    const mutating = req.method !== 'GET' && req.method !== 'HEAD';
    if (mutating) {
      const origin = req.headers.origin;
      if (req.headers['x-badgr-local'] !== '1' || (origin && new URL(origin).host !== req.headers.host)) {
        return sendJson(res, 403, { error: 'Request was not made by the Badgr Local page.' });
      }
    }
    const p = url.pathname;
    const method = req.method;

    // A feature that is off is refused here, not only hidden in the page, so nothing can start it through the management API.
    const gate = FEATURE_GATES.find(([re]) => re.test(p));
    if (gate && !featureOn(gate[1])) return sendJson(res, 403, { error: 'This feature is turned off in Badgr Local.', code: 'feature_disabled', feature: gate[1] });

    if (method === 'GET' && (p === '/' || p === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'" });
      return res.end(uiHtml);
    }
    if (method === 'GET' && p === '/markdown.js') {   // renders the Playground's answers; same origin, so the page's script policy allows it
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(markdownJs);
    }
    if (method === 'GET' && p === '/logo.png') {   // the Badgr mark (the same badger as the Badgr home page), served from here so the page's own-origin-only policy stays as it is
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' });
      return res.end(logoPng);
    }
    if (method === 'GET' && p === '/api/overview') return sendJson(res, 200, await overview());
    // Low memory: what is using it, and closing one app because the user clicked. Refused outside an alert.
    if (method === 'GET' && p === '/api/memory') {
      const alert = guard?.status() ?? { active: false };
      return sendJson(res, 200, { ...alert, apps: alert.active ? await apps.list().catch(() => []) : [] });
    }
    if (method === 'POST' && p === '/api/memory/close') {
      if (!guard?.status().active) return sendJson(res, 409, { error: 'Memory is not low, so nothing was closed.' });
      const body = await readJson(req);
      const r = await apps.close(String(body.id ?? ''), String(body.ticket ?? ''), { confirm: () => guard.confirm(), stillWanted: () => guard.status().active });
      return sendJson(res, r.ok ? 200 : r.code === 'not_listed' ? 404 : 409, r.ok ? r : { error: r.message, code: r.code });
    }
    if (method === 'GET' && p === '/api/monitor') return sendJson(res, 200, await readMonitor({ machine: await detect(), runtime: ollama, entries: log.list({ limit: 50 }).slice().sort((a, b) => a.timestamp.localeCompare(b.timestamp)), cpu: cpuMeter }));
    if (method === 'GET' && p === '/api/benchmark') return sendJson(res, 200, { ...benchmark.view(), published: publisher.published(), machine: await detect(), runtime: ollama.runtime ?? 'ollama' });
    // Publishing: look first (nothing is sent), then send exactly what was shown, and only with approval.
    if (p === '/api/benchmark/publish' || p.startsWith('/api/benchmark/publish/')) {
      if (benchmark.running()) return sendJson(res, 409, { error: 'Wait for the benchmark to finish first.' });
      try {
        if (method === 'POST' && p === '/api/benchmark/publish/preview') { const body = await readJson(req); return sendJson(res, 200, publisher.preview({ exclude: Array.isArray(body.exclude) ? body.exclude : [] })); }
        if (method === 'POST' && p === '/api/benchmark/publish') {
          const body = await readJson(req);
          if (body.approved !== true) return sendJson(res, 409, { error: 'Approve the publication first.', needsApproval: true });
          return sendJson(res, 201, await publisher.publish({ hash: body.hash, exclude: Array.isArray(body.exclude) ? body.exclude : [] }));
        }
        const id = /^\/api\/benchmark\/publish\/([A-Za-z0-9_-]{1,64})$/.exec(p)?.[1];
        if (method === 'DELETE' && id) { await publisher.remove(id); return sendJson(res, 200, { ok: true }); }
      } catch (e) { if (e instanceof PublishError) return sendJson(res, e.status, { error: e.message }); throw e; }
    }
    if (method === 'POST' && p === '/api/benchmark') {
      const body = await readJson(req);
      if (AUTO_SETUP.includes(setup.state().phase)) return sendJson(res, 409, { error: 'Badgr is still setting up your first model. Try again when it is ready.' });
      return (body.optimise === true ? benchmark.optimise() : benchmark.start({ max: Number(body.max) || undefined, select: body.select === true })) ? sendJson(res, 202, { ok: true }) : sendJson(res, 409, { error: 'A benchmark is already running.' });
    }
    if (method === 'POST' && p === '/api/benchmark/answer') {
      const body = await readJson(req);
      return benchmark.answer(body.id, body.value) ? sendJson(res, 200, { ok: true }) : sendJson(res, 409, { error: 'That question is no longer waiting.' });
    }
    if (method === 'POST' && p === '/api/benchmark/cancel') { await benchmark.cancel(); return sendJson(res, 200, { ok: true }); }
    if (method === 'GET' && p === '/api/benchmark/card') {
      let svg;
      try { svg = fs.readFileSync(path.join(configDir, 'benchmark-card.svg'), 'utf8'); } catch { return sendJson(res, 404, { error: 'No result card yet. Run a benchmark first.' }); }
      res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(svg);
    }
    if (method === 'GET' && p === '/api/requests') {
      const q = url.searchParams;
      const limit = Math.min(Math.max(Number(q.get('limit')) || 200, 1), 1000);
      return sendJson(res, 200, { entries: log.list({ client: q.get('client') || undefined, clientId: q.get('clientId') || undefined, model: q.get('model') || undefined, status: q.get('status') || undefined, limit }), summary: log.summary(), logging: settings.get().logRequests, performance: await performanceRows() });
    }
    if (method === 'GET' && p === '/api/clients') return sendJson(res, 200, { clients: clients.list().filter((c) => !c.revokedAt) });
    if (method === 'POST' && p === '/api/clients') {
      const body = await readJson(req);
      try { return sendJson(res, 201, clients.create(body.label, { localOnly: body.localOnly === true })); } catch (e) { return sendJson(res, 400, { error: e.message }); }
    }
    let m = /^\/api\/clients\/(client_[a-f0-9]+)$/.exec(p);
    if (method === 'DELETE' && m) return clients.revoke(m[1]) ? sendJson(res, 200, { revoked: true }) : sendJson(res, 404, { error: 'No active client with that id.' });

    if (method === 'GET' && p === '/api/capabilities') { await extensionsLoaded; await refreshReadiness().catch(() => {}); return sendJson(res, 200, { capabilities: registry.list().map(capabilityView), loadErrors: registry.loadErrors }); }
    m = /^\/api\/capabilities\/([a-z0-9_]+)\/(enable|disable)$/.exec(p);
    if (method === 'POST' && m) {
      await extensionsLoaded;
      const cap = registry.get(m[1]);
      if (!cap) return sendJson(res, 404, { error: 'No such capability.' });
      if (m[2] === 'enable') grants.enable(cap.id, cap.permissions); else grants.disable(cap.id);
      return sendJson(res, 200, { capability: capabilityView(registry.list().find((c) => c.id === cap.id)) });
    }
    // Search: the active tier (or the real reason there is none), a re-check, the one-time Jarvoss approval and the page-reader prompt.
    if (method === 'GET' && p === '/api/search/status') { if (!searchHealth.get()) searchHealth.check().catch(() => {}); return sendJson(res, 200, searchStatus()); }
    if (method === 'POST' && p === '/api/search/check') { await searchHealth.check(); return sendJson(res, 200, searchStatus()); }
    if (method === 'POST' && p === '/api/search/approve-hosted') {
      await extensionsLoaded;
      settings.update({ hosted: { enabled: true } });
      const r = await syncHosted();
      const cap = registry.get(HOSTED_SEARCH_ID);
      if (!r.ok || !cap) { settings.update({ hosted: { enabled: false } }); return sendJson(res, 502, { error: 'Jarvoss hosted search could not be reached, so it was not turned on. Local use is not affected.', code: 'hosted_unreachable' }); }
      grants.enable(cap.id, cap.permissions);
      await searchHealth.check();
      return sendJson(res, 200, searchStatus());
    }
    if (method === 'POST' && p === '/api/search/page-reader') {
      const body = await readJson(req);
      if (typeof body.accept !== 'boolean') return sendJson(res, 400, { error: 'Send accept: true or false.' });
      if (body.accept) grants.enable('web_read_page', webReader.permissions);
      settings.update({ pageReaderPrompt: body.accept ? 'accepted' : 'declined' });
      return sendJson(res, 200, searchStatus());
    }
    if (method === 'POST' && p === '/api/fallback/approve') {
      try { settings.approveFallback(); } catch (e) { return sendJson(res, 400, { error: e.message }); }
      return sendJson(res, 200, publicSettings());
    }
    if (method === 'PUT' && p === '/api/backup-key') {
      try { backupKey.set((await readJson(req)).key); } catch (e) { return sendJson(res, errStatus(e), { error: e.message }); }
      return sendJson(res, 200, publicSettings().backup);
    }
    if (method === 'DELETE' && p === '/api/backup-key') { backupKey.clear(); return sendJson(res, 200, publicSettings().backup); }

    if (method === 'GET' && p === '/api/settings') return sendJson(res, 200, publicSettings());
    if (method === 'POST' && p === '/api/backup/reconcile') {
      const body = await readJson(req);
      if (typeof body.id !== 'string' || !Number.isFinite(body.actualUsd) || body.actualUsd < 0) return sendJson(res, 400, { error: 'Send the request id and what the provider charged for it, in US dollars.' });
      let done = false;
      try { done = ledger.reconcile(body.id, body.actualUsd); } catch (e) { if (e instanceof TooEarly) return sendJson(res, 409, { error: e.message }); done = false; }
      return done ? sendJson(res, 200, publicSettings().backup) : sendJson(res, 404, { error: 'No sent request with that id is waiting to be reconciled, or the spending record could not be written.' });
    }
    if (method === 'PUT' && p === '/api/settings') {
      let patch;
      try { patch = await readJson(req); } catch (e) { return sendJson(res, errStatus(e), { error: e.message }); }
      if (patch && typeof patch === 'object' && 'fallback' in patch && !featureOn('cloudBackup') && patch.features?.cloudBackup !== true) return sendJson(res, 403, { error: 'Cloud backup is turned off in Badgr Local.', code: 'feature_disabled', feature: 'cloudBackup' });
      if (patch?.extensionsEnabled === true) {
        const iso = await isolation();
        if (!iso.ok) return sendJson(res, 400, { error: `Extensions cannot be turned on: ${iso.reason}` });
      }
      const before = settings.get();
      let after;
      try { after = settings.update(patch); } catch (e) { return sendJson(res, errStatus(e), { error: e.message }); }
      if ('hosted' in patch) syncHosted().catch(() => {});
      log.configure({ max: after.maxLogEntries, enabled: after.logRequests });
      return sendJson(res, 200, { settings: publicSettings(), restartRequired: before.port !== after.port || before.remoteAccess !== after.remoteAccess || before.extensionsEnabled !== after.extensionsEnabled });
    }

    m = /^\/api\/models\/(.+)\/(load|unload)$/.exec(p);
    if (method === 'POST' && m) {
      const name = decodeURIComponent(m[1]);
      if (!isValidModelName(name)) return sendJson(res, 400, { error: 'Invalid model name.' });
      const loadBody = m[2] === 'load' ? await readJson(req).catch(() => ({})) : {};
      // What is running now, and the task it was started for, so it can be put back if the new choice does not start.
      const before = m[2] === 'load' ? (await ollama.loadedModels().catch(() => []))[0]?.name ?? null : null;
      const beforeTask = before ? usingFor.get(before) : undefined;
      if (m[2] === 'load' && ['coding', 'reasoning', 'general'].includes(loadBody.task)) {
        // A running copy has the earlier task's settings, so it is restarted.
        if (usingFor.get(name) !== loadBody.task) await ollama.unload(name).catch(() => {});
        usingFor.set(name, loadBody.task);
      }
      try {
        const r = m[2] === 'load' ? await ollama.load(name, { force: loadBody.force === true }) : await ollama.unload(name);
        // A benchmark winner counts as in use only once it has really answered. Otherwise the previous model comes back.
        if (m[2] === 'load' && loadBody.verify === true) {
          const reply = await ask({ ollama, model: name, timeoutMs: 120000, body: { temperature: 0, max_tokens: 64, messages: [{ role: 'user', content: 'Say hello.' }], chat_template_kwargs: { enable_thinking: false } } }).catch(() => null);
          if (!reply?.text?.trim() && !(reply?.outputTokens > 0)) {
            await ollama.unload(name).catch(() => {});
            throw new OllamaError('no_answer', `${name} loaded but did not answer.`, 502);
          }
        }
        if (m[2] === 'load') { remember(name); keepChoices(); }
        // Ollama reports how long the load took (nanoseconds). Kept in memory for the model list, never estimated.
        if (m[2] === 'load' && Number.isFinite(r?.load_duration)) loadTimesMs.set(name, Math.round(r.load_duration / 1e6)); else if (m[2] === 'unload') loadTimesMs.delete(name);
        return sendJson(res, 200, { ok: true });
      } catch (e) {
        let restored = null;
        if (before) {
          if (beforeTask) usingFor.set(before, beforeTask); else usingFor.delete(before);
          if ((await ollama.loadedModels().catch(() => []))[0]?.name !== before) restored = await ollama.load(before).then(() => before, () => null);
        }
        return sendJson(res, e instanceof OllamaError && e.code === 'not_found' ? 404 : e instanceof OllamaError && e.code === 'too_large' ? 409 : 502, { error: restored ? `${e.message} ${restored} is running again.` : e.message, ...(restored ? { restored } : {}), ...(e instanceof OllamaError && e.code === 'too_large' ? { code: 'too_large' } : {}) });
      }
    }
    m = /^\/api\/models\/(.+)$/.exec(p);
    if (method === 'DELETE' && m) {
      const name = decodeURIComponent(m[1]);
      if (!isValidModelName(name)) return sendJson(res, 400, { error: 'Invalid model name.' });
      try { await ollama.remove(name); return sendJson(res, 200, { ok: true }); } catch (e) { return sendJson(res, e instanceof OllamaError && e.code === 'not_found' ? 404 : 502, { error: e.message }); }
    }
    if (method === 'GET' && p === '/api/model-variants') {
      const raw = String(url.searchParams.get('name') ?? '').trim();
      const budget = memoryBudget(await detect());
      const installed = (await ollama.installedModels().catch(() => [])).map((x) => x.name);
      // Hugging Face names (hf.co/owner/repo, or a pasted huggingface.co link) are case-sensitive; Ollama library names are not.
      if (isHfModel(raw) || /^(?:https?:\/\/)?(?:www\.)?huggingface\.co\//i.test(raw)) {
        try {
          const r = await listHfVariants(raw, { budget, installed, fetchImpl: registryFetch });
          return sendJson(res, 200, { name: `hf.co/${r.repo}`, source: 'huggingface', memory: budget, largeDownloadBytes: LARGE_DOWNLOAD_BYTES, variants: r.variants.map((v) => ({ ...v, toolSupport: toolSupport(v.name) })), unsupported: r.unsupported, recommended: r.recommended, alternative: r.alternative, recommendedForTools: RECOMMENDED_TOOL_MODEL });
        } catch (e) { return sendJson(res, e instanceof HfError ? (e.kind === 'unreachable' ? 502 : e.kind === 'not_found' ? 404 : 422) : 500, { error: e instanceof HfError ? e.message : 'Internal error.' }); }
      }
      const family = raw.toLowerCase();
      try {
        return sendJson(res, 200, { name: family, source: 'ollama', memory: budget, variants: await listVariants(family, { budget, installed, fetchImpl: registryFetch }) });
      } catch (e) { return sendJson(res, e instanceof RegistryError ? 502 : 500, { error: e instanceof RegistryError ? e.message : 'Internal error.' }); }
    }
    // Runtime setup. Install is only offered for the built-in runtime and only when the customer asks for it.
    if (method === 'POST' && p === '/api/runtime/install') {
      if (!installRuntime) return sendJson(res, 409, { error: `${engineName()} is installed from its own website, not from Badgr Local.` });
      try { await installRuntime(); return sendJson(res, 200, { ok: true }); } catch (e) { return sendJson(res, 502, { error: `The runtime could not be installed: ${e.message}` }); }
    }
    if (method === 'GET' && p === '/api/model-recommendations') {
      const task = url.searchParams.get('task');
      if (task !== null && !TASKS.includes(task)) return sendJson(res, 400, { error: 'task must be chat or coding.' });
      const installedNow = await ollama.installedModels().catch(() => []);
      return sendJson(res, 200, { ...(await recommend({ machine: await detect(), installed: installedNow, task, preferInstalled: task !== null })), task });
    }
    // Use this computer from the owner's other devices (see relay.js). Management API only: loopback + x-badgr-local.
    if (p === '/api/relay' && method === 'GET') return sendJson(res, 200, relay.info());
    if (p === '/api/relay' && method === 'POST') {
      const body = await readJson(req);
      try { return sendJson(res, 200, body.enabled === false ? relay.disable() : await relay.enable({ token: body.token, baseUrl: body.baseUrl })); } catch (e) { return sendJson(res, 400, { error: e.message }); }
    }
    // The task check and the saved working setup (see taskCheck.js). One check at a time; only a passing check is saved.
    if (method === 'GET' && p === '/api/local-test') {
      const taskQ = url.searchParams.get('task');
      const task = TASKS.includes(taskQ) ? taskQ : settings.get().task;
      const { profiles: all, error } = profiles.readAll();
      const profile = all[task] ?? null;
      const machine = profile ? await detect().catch(() => null) : null;
      const loaded = await ollama.loadedModels().catch(() => []);
      const summary = Object.fromEntries(Object.entries(all).map(([t, q]) => [t, { model: q.model, quantization: q.quantization, passed: q.results.passed, total: q.results.total, testedAt: q.testedAt }]));
      return sendJson(res, 200, { task, profile: profile && { ...profile, hardwareChanged: hardwareChanged(profile, machine) }, profiles: summary, profileError: error, runningModel: loaded[0]?.name ?? null, codingCheckAvailable: await sandbox.available('python') });
    }
    // One other setup worth trying for this task: it fits this computer and is not the saved or running model. Offers only; nothing downloads here.
    if (method === 'GET' && p === '/api/local-test/alternative') {
      const task = url.searchParams.get('task');
      if (!TASKS.includes(task)) return sendJson(res, 400, { error: 'Choose Chat or Coding.' });
      const saved = profiles.read(task).profile;
      const loaded = await ollama.loadedModels().catch(() => []);
      const skip = new Set([saved?.model, loaded[0]?.name].filter(Boolean));
      const recs = await recommend({ machine: await detect(), installed: await ollama.installedModels().catch(() => []), task });
      const pick = recs.models.find((m) => m.fit === 'fits' && !skip.has(m.name));
      if (!pick) return sendJson(res, 200, { task, alternative: null, reason: recs.offline ? 'The model list could not be reached. Try again when this computer is online.' : 'No other model that fits this computer comfortably was found for this task.' });
      return sendJson(res, 200, { task, alternative: { name: pick.name, title: pick.title, quantization: pick.quantization, sizeBytes: pick.sizeBytes, installed: pick.installed, fit: pick.fit }, previous: saved && { model: saved.model, quantization: saved.quantization } });
    }
    // The shareable result image for one task's saved setup. Drawn here from the saved profile; nothing is uploaded.
    if (method === 'GET' && p === '/api/local-test/share') {
      const task = url.searchParams.get('task');
      if (!TASKS.includes(task)) return sendJson(res, 400, { error: 'Choose Chat or Coding.' });
      const { profile } = profiles.read(task);
      if (!profile) return sendJson(res, 404, { error: 'No saved setup for this task yet. Run the check first.' });
      res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(shareSvg(profile));
    }
    if (method === 'POST' && p === '/api/local-test') {
      const body = await readJson(req);
      if (!TASKS.includes(body.task)) return sendJson(res, 400, { error: 'Choose Chat or Coding.' });
      if (checkRunning) return sendJson(res, 409, { error: 'A check is already running. Wait for it to finish.', code: 'busy' });
      checkRunning = true;   // claimed before any await, so two requests arriving together cannot both start
      try {
        const loaded = await ollama.loadedModels().catch(() => []);
        const model = loaded[0]?.name;
        if (!model) return sendJson(res, 409, { error: 'No model is running. Start a model on the Models page, then run the check.', code: 'no_model' });
        if (body.task === 'coding') {   // the portable Python runtime downloads only after the person approved it
          const a = await sandbox.available('python');
          if (a.needsDownload) {
            if (body.approved !== true) return sendJson(res, 409, { error: 'Approve the one-time download of the Python runtime first.', code: 'needs_runtime', needsApproval: true, sizeBytes: a.sizeBytes });
            try { await sandbox.installPortable(); } catch (e) { return sendJson(res, 502, { error: e.message, code: e.code ?? 'runtime_download_failed' }); }
          }
        }
        const { machine, ...result } = await runTaskCheck({ task: body.task, model, ollama, detect, sandbox, now });
        let profile = null; let saved = false; let saveError = null; let comparison = null;
        const previous = body.compare === true ? profiles.read(body.task).profile : null;
        const fair = previous && previous.checkVersion === result.checkVersion && previous.model !== model;   // only the same check version is compared; the same model is just a re-run
        if (fair) {
          const side = (m, passed, total, tps) => ({ model: m, passed, total, decodeTokensPerSecond: tps ?? null });
          const winner = result.status === 'passed' ? compareSetups({ passed: previous.results.passed, tokensPerSecond: previous.measured?.decodeTokensPerSecond }, { passed: result.passed, tokensPerSecond: result.measured?.decodeTokensPerSecond }) : 'previous';
          comparison = { winner: winner === 'new' ? 'new' : 'previous', tie: winner === 'tie', previous: side(previous.model, previous.results.passed, previous.results.total, previous.measured?.decodeTokensPerSecond), current: side(model, result.passed ?? 0, result.total ?? 3, result.measured?.decodeTokensPerSecond) };
        }
        if (result.status === 'passed' && (!comparison || comparison.winner === 'new')) {
          try {
            const quantization = (await ollama.installedModels().catch(() => [])).find((m) => m.name === model)?.quantization ?? null;
            profile = profiles.save({ result: { ...result, machine }, runtime: engineName(), quantization });
            saved = true; remember(model);
          } catch (e) { saveError = `The result could not be saved: ${e.message}`; }
        }
        try { settings.update({ task: body.task }); } catch { /* the choice is only a convenience */ }
        return sendJson(res, 200, { result, saved, saveError, comparison, profile: profile && { ...profile, hardwareChanged: false } });
      } catch (e) {
        if (e instanceof CheckError) return sendJson(res, e.code === 'timeout' ? 504 : 502, { error: e.message, code: e.code });
        throw e;
      } finally { checkRunning = false; }
    }
    // One click first run: install the runtime if missing, download the chosen model, start it. Progress is in /api/overview.
    if (method === 'POST' && p === '/api/setup') {
      const body = await readJson(req);
      if (!isValidModelName(body.model) || !isHfModel(body.model) || !body.model.includes(':')) return sendJson(res, 400, { error: 'Choose a Hugging Face model with a quantisation, for example hf.co/owner/repo:Q4_K_M.' });
      if (setup.busy()) return sendJson(res, 409, { error: 'Setup is already running.' });
      let size;
      try { size = await hfVariantSize(body.model, { fetchImpl: registryFetch }); } catch (e) {
        if (e instanceof HfError) return sendJson(res, e.kind === 'unreachable' ? 502 : e.kind === 'not_found' ? 404 : 422, { error: e.message });
        throw e;
      }
      const fit = planModel(await detect(), size).fit;
      if (fit === 'too_large' && body.force !== true) return sendJson(res, 409, { error: 'This model needs more memory than is free on this computer right now, so it was not downloaded.', fit, sizeBytes: size });
      if (body.approved !== true) return sendJson(res, 409, { error: 'Approve the download first.', needsApproval: true, fit, sizeBytes: size });
      setup.start(body.model);
      return sendJson(res, 202, { ok: true, sizeBytes: size, fit });
    }
    // Zero configuration: the same single setup job, choosing the model itself. Safe to call again; it joins the running job.
    if (method === 'POST' && p === '/api/setup/auto') {
      const joined = setup.busy();
      const body = await readJson(req).catch(() => ({}));
      autoSetup(body.propose === true ? { download: false, propose: true } : { download: true, largeRuntime: body.largeRuntime === true });   // true only from a screen that showed its size
      return sendJson(res, 202, { ok: true, joined });
    }
    if (method === 'POST' && p === '/api/models/pull') {
      const body = await readJson(req);
      if (!isValidModelName(body.name) || !body.name.includes(':')) return sendJson(res, 400, { error: 'Choose a model with a tag, for example llama3.2:3b.' });
      const hf = isHfModel(body.name);
      let size;
      if (hf) {
        // Size is read before anything is downloaded, so a model that is unsupported, too large or not approved never starts.
        try { size = await hfVariantSize(body.name, { fetchImpl: registryFetch }); } catch (e) {
          if (e instanceof HfError) return sendJson(res, e.kind === 'unreachable' ? 502 : e.kind === 'not_found' ? 404 : e.kind === 'invalid' ? 400 : 422, { error: e.message });
          throw e;
        }
      } else {
        const [family, ...rest] = body.name.split(':');
        size = await tagSize(family, rest.join(':'), registryFetch).catch(() => null);
      }
      const fit = planModel(await detect(), size).fit;
      if (fit === 'too_large' && body.force !== true) return sendJson(res, 409, { error: 'This model needs more memory than is free on this computer right now, so it was not downloaded.', fit, sizeBytes: size });
      if (hf && body.approved !== true && (size === null || size >= LARGE_DOWNLOAD_BYTES)) {
        return sendJson(res, 409, { error: size === null ? 'The download size could not be read, so it needs your approval first.' : 'This is a large download and needs your approval first.', needsApproval: true, fit, sizeBytes: size });
      }
      try { await ollama.pull(body.name); return sendJson(res, 200, { ok: true, fit, sizeBytes: size }); } catch (e) {
        if (e instanceof OllamaError && e.code === 'not_found') return sendJson(res, 404, { error: ollama.runtime === 'llama.cpp' ? e.message : 'Ollama does not have a model with that name.' });
        // Ollama keeps what it already downloaded and continues from there on the next pull.
        return sendJson(res, 502, { error: hf ? `The download did not finish (${e.message}). Nothing is lost: start it again and ${engineName()} continues from where it stopped.` : e.message });
      }
    }
    // Try a task with the turned-on skills, through the same managed flow the gateway uses. It never uses the paid backup.
    if (method === 'POST' && p === '/api/skills/test') {
      const body = await readJson(req);
      if (!isValidModelName(body.model) || body.model === BACKUP_MODEL) return sendJson(res, 400, { error: 'Choose an installed model.' });
      const prompt = String(body.prompt ?? '').trim().slice(0, 2000);
      if (!prompt) return sendJson(res, 400, { error: 'Enter a task to try.' });
      await extensionsLoaded;
      if (runner.enabledCaps().length === 0) return sendJson(res, 409, { error: 'Turn on at least one tool first.' });
      const tracked = log.begin({ client: 'Badgr Local tools test', model: body.model });
      const r = await runner.run({ body: { model: body.model, messages: [{ role: 'user', content: prompt }] }, optOut: true, useCapabilities: true });
      tracked.finish({ ok: r.status < 400, httpStatus: r.status, inputTokens: r.tokens?.input ?? null, outputTokens: r.tokens?.output ?? null, errorCategory: r.errorCategory, route: r.route, toolCalls: r.toolCalls, costUsd: r.costUsd });
      if (r.status >= 400) return sendJson(res, r.status, { error: r.json?.error?.message ?? 'The test failed.', code: r.json?.error?.code ?? r.errorCategory ?? null });
      return sendJson(res, 200, { reply: r.json?.choices?.[0]?.message?.content ?? '', skills: r.json?.badgr?.tools ?? [], toolCalls: r.toolCalls ?? 0, inputTokens: r.tokens?.input ?? null, outputTokens: r.tokens?.output ?? null });
    }
    // Hosted tools: status, a manual refresh of the approved catalogue, and the optional signed-in token. The token is never returned.
    if (method === 'GET' && p === '/api/hosted') return sendJson(res, 200, { ...hosted.view(), capabilities: registry.list().filter((c) => c.source === 'hosted').map((c) => c.id) });
    if (method === 'POST' && p === '/api/hosted/refresh') {
      if (!hosted.configured) return sendJson(res, 409, { error: 'Turn on hosted tools and set their address first.', code: 'hosted_off' });
      const r = await syncHosted();
      return sendJson(res, r.ok ? 200 : 502, { ...hosted.view(), capabilities: registry.list().filter((c) => c.source === 'hosted').map((c) => c.id), ...(r.ok ? {} : { error: 'The hosted tools could not be reached. Local use is not affected.', code: r.code }) });
    }
    if (method === 'PUT' && p === '/api/hosted/account-token') {
      const body = await readJson(req);
      try { hostedStore.setAccountToken(body.token); } catch (e) { return sendJson(res, 400, { error: e.message }); }
      hosted.state.signInRequired = false;
      return sendJson(res, 200, hosted.view());
    }
    // Browser sign-in: this starts it (the page opens the returned address), and /oauth/callback finishes it when the browser comes back.
    if (method === 'POST' && p === '/api/hosted/sign-in') {
      const r = await hosted.startSignIn(`http://${req.headers.host}`);
      return sendJson(res, r.ok ? 200 : 502, r.ok ? { url: r.url } : { error: r.message, code: r.code });
    }
    if (method === 'GET' && p === '/oauth/callback') {
      const r = await hosted.finishSignIn({ code: url.searchParams.get('code'), state: url.searchParams.get('state'), error: url.searchParams.get('error') });
      const text = r.ok ? 'You are signed in. Hosted tools can now keep running. You can close this tab.' : r.message;
      res.writeHead(r.ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
      return res.end(`<!doctype html><meta charset="utf-8"><title>Badgr Local</title><body style="font:16px system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1 style="font-size:1.2rem">Badgr Local</h1><p>${text}</p><p><a href="/">Back to Badgr Local</a></p>`);
    }
    if (method === 'DELETE' && p === '/api/hosted/account-token') { hostedStore.clearAccountToken(); return sendJson(res, 200, hosted.view()); }
    // Playground: chat with a local model, optionally with web search or research. Always this computer, never the paid
    // backup. The toggles only choose which already-turned-on skills this one request may use; they never change grants.
    if (method === 'POST' && p === '/api/playground') {
      if (benchmark.running()) return sendJson(res, 503, { error: BENCHMARKING });
      const body = await readJson(req);
      if (!isValidModelName(body.model) || body.model === BACKUP_MODEL) return sendJson(res, 400, { error: 'Choose an installed model.' });
      // Newest turns first, within the model's own context window when the runtime reports it (a fixed budget otherwise), so a follow-up keeps its context.
      let contextTokens = null;
      try { contextTokens = (await ollama.loadedModels()).find((l) => l.name === body.model)?.contextLength ?? null; } catch { /* the fixed budget is used */ }
      const { messages, oversized } = fitPlaygroundHistory(body.messages, historyLimitsFor(contextTokens));
      if (oversized) return sendJson(res, 413, { error: `That message is ${oversized.chars.toLocaleString('en-US')} characters, more than this model can read at once (about ${oversized.limit.toLocaleString('en-US')}). Shorten it or split it into parts. Nothing was cut.`, code: 'message_too_long', characters: oversized.chars, limit: oversized.limit });
      if (messages.length === 0 || messages[messages.length - 1].role !== 'user') return sendJson(res, 400, { error: 'Enter a message.' });
      const research = body.research === true;
      await extensionsLoaded;
      const autoMode = !research && body.search !== true && settings.get().automaticCapabilities && automaticToolsAllowed(body.model);   // the same policy as an API request
      if (autoMode) refreshHostedInBackground();
      else if ((research || body.search === true) && hostedIsStale()) await syncHosted().catch(() => {});   // the user asked for search or research, so wait for its tools; an outage never blocks a local answer
      let ids = null;
      if (research || body.search === true) {
        const sets = research ? PLAYGROUND_RESEARCH_SETS : PLAYGROUND_SEARCH_SETS;
        ids = sets.find((set) => set.every((id) => registry.get(id) && grants.isEnabled(id))) ?? null;
        if (!ids) {
          const offer = sets.find((set) => set.every((id) => registry.get(id))) ?? sets[0];
          const missing = offer.find((id) => !registry.get(id) || !grants.isEnabled(id));
          if (!registry.get(missing)) return sendJson(res, 409, { error: `${research ? 'Research' : 'Search'} is not available on this computer.`, code: 'capability_missing', capability: missing });
          return sendJson(res, 409, { error: `Turn on ${PLAYGROUND_SKILL_NAMES[missing] ?? missing} first.`, code: 'capability_off', capability: missing, options: sets.filter((set) => set.every((id) => registry.get(id))) });
        }
      }
      const sent = research ? [{ role: 'system', content: PLAYGROUND_RESEARCH_PROMPT }, ...messages] : messages;
      const tracked = log.begin({ client: 'Badgr Local Playground', model: body.model });
      // Leaving the page or pressing Stop ends the work; a request that runs past the deadline is stopped with a clear message.
      const stop = new AbortController();
      let timedOut = false;
      res.on('close', () => { if (!res.writableEnded) stop.abort(); });
      const deadline = setTimeout(() => { timedOut = true; stop.abort(); }, playgroundDeadlineMs);
      const began = Date.now();
      // Streaming: words reach the page as they are generated; the last event carries the skills that ran and their sources.
      // If nothing was sent yet (for example the model could not use tools) the buffered path below answers instead.
      if (body.stream === true) {
        const sbody = { model: body.model, messages: sent, stream: true, stream_options: { include_usage: true } };
        let sr = { started: false };
        try {
          sr = ids !== null || autoMode ? await runner.runStream({ body: sbody, res, signal: stop.signal, capabilityIds: ids, forceSearch: body.search === true && !research, onFirstToken: () => tracked.mark() }) : { skipped: true };
          if (sr.skipped) sr = await streamPlain({ body: sbody, res, signal: stop.signal, onFirstToken: () => tracked.mark() });
        } finally { if (sr.started || stop.signal.aborted) clearTimeout(deadline); }
        if (sr.started) { tracked.finish({ ok: sr.ok, httpStatus: sr.status, inputTokens: sr.tokens?.input ?? null, outputTokens: sr.tokens?.output ?? null, errorCategory: sr.errorCategory ?? null, route: 'local', toolCalls: sr.toolCalls ?? 0, costUsd: null }); return; }
        if (stop.signal.aborted) { clearTimeout(deadline); tracked.finish({ ok: false, errorCategory: timedOut ? 'local_timeout' : 'cancelled', httpStatus: timedOut ? 504 : 499 }); return; }
      }
      let r;
      try { r = await runner.run({ body: { model: body.model, messages: sent }, optOut: true, useCapabilities: ids !== null || autoMode, capabilityIds: ids, auto: autoMode, forceSearch: body.search === true && !research, signal: stop.signal }); } finally { clearTimeout(deadline); }
      const latencyMs = Date.now() - began;
      if (r.errorCategory === 'cancelled') {
        tracked.finish({ ok: false, errorCategory: timedOut ? 'local_timeout' : 'cancelled', httpStatus: timedOut ? 504 : 499 });
        if (timedOut) return sendJson(res, 504, { error: `This took longer than ${Math.round(playgroundDeadlineMs / 60000)} minutes, so it was stopped. Try again, ask for something shorter, or pick a smaller model.`, code: 'playground_timeout' });
        return;   // the page went away or pressed Stop: nothing to send
      }
      tracked.finish({ ok: r.status < 400, httpStatus: r.status, inputTokens: r.tokens?.input ?? null, outputTokens: r.tokens?.output ?? null, errorCategory: r.errorCategory, route: r.route, toolCalls: r.toolCalls, costUsd: r.costUsd });
      if (r.status >= 400) return sendJson(res, r.status, { error: r.json?.error?.message ?? 'The message could not be answered.', code: r.json?.error?.code ?? r.errorCategory ?? null });
      return sendJson(res, 200, { reply: r.json?.choices?.[0]?.message?.content ?? '', route: 'local', costUsd: 0, capabilities: r.json?.badgr?.capabilities ?? null, perf: { latencyMs, outputTokens: r.tokens?.output ?? null, tokensPerSecond: r.tokens?.output && latencyMs > 0 ? Math.round((r.tokens.output / (latencyMs / 1000)) * 10) / 10 : null }, model: body.model, skills: r.json?.badgr?.tools ?? [], sources: r.json?.badgr?.sources ?? [], unlistedLinks: r.json?.badgr?.unlistedLinks ?? [], toolCalls: r.toolCalls ?? 0, inputTokens: r.tokens?.input ?? null, outputTokens: r.tokens?.output ?? null, hosted: { callsThisTask: (r.json?.badgr?.tools ?? []).filter((k) => String(k.name).startsWith('hosted_')).length, maxCallsPerTask: settings.get().hosted.maxCallsPerTask, allowance: hosted.state.allowance, signInRequired: hosted.state.signInRequired } });
    }
    if (method === 'POST' && p === '/api/test') {
      const body = await readJson(req);
      if (!isValidModelName(body.model)) return sendJson(res, 400, { error: 'Choose an installed model.' });
      const prompt = String(body.prompt ?? 'Say hello in five words.').slice(0, 2000);
      const tracked = log.begin({ client: 'Badgr Local test', model: body.model });
      try {
        const out = await ollama.request('/api/chat', { method: 'POST', body: { model: body.model, stream: false, messages: [{ role: 'user', content: prompt }] }, timeoutMs: 120000 });
        tracked.finish({ ok: true, httpStatus: 200, inputTokens: out.prompt_eval_count ?? null, outputTokens: out.eval_count ?? null });
        return sendJson(res, 200, { reply: out.message?.content ?? '', inputTokens: out.prompt_eval_count ?? null, outputTokens: out.eval_count ?? null });
      } catch (e) {
        tracked.finish({ ok: false, httpStatus: e.status ?? 502, errorCategory: e.code === 'unreachable' ? 'ollama_unreachable' : e.code === 'not_found' ? 'model_not_found' : 'ollama_error' });
        return sendJson(res, e.code === 'not_found' ? 404 : 502, { error: e.message });
      }
    }

    if (method === 'POST' && p === '/api/devices') return sendJson(res, 200, await devices());
    if (method === 'GET' && p === '/api/byo') return sendJson(res, 200, await byo.eligibility(await detect()));
    if (method === 'POST' && p === '/api/byo/connect') {
      const r = await byo.connect(await detect());
      return sendJson(res, r.refused ? 409 : r.ok ? 200 : 502, r);
    }
    if (method === 'POST' && p === '/api/byo/disconnect') {
      const r = await byo.disconnect((await readJson(req)).nodeId);
      return sendJson(res, r.refused ? 400 : r.ok ? 200 : 502, r);
    }
    return sendJson(res, 404, { error: 'Not found.' });
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const run = url.pathname.startsWith('/v1/') ? gateway : management;
    run(req, res, url).catch((e) => {
      if (res.headersSent) return res.end();
      sendJson(res, e instanceof HttpError ? e.status : 500, { error: e instanceof HttpError ? e.message : 'Internal error.' });
    });
  });

  return {
    server,
    settings,
    benchmark,
    clients,
    relay,
    registry,
    ledger,
    log,
    /** Binds to loopback unless remote access was turned on in settings. */
    async listen(port = settings.get().port) {
      await extensionsLoaded;
      const host = settings.get().remoteAccess ? '0.0.0.0' : '127.0.0.1';
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => { resolve({ host, port: server.address().port }); relay.resume(); guard?.start(); if (searchHealthOnStart) searchHealth.check().catch(() => {}); startSearxng(); if (autoStart && (uncensored || ollama.runtime === 'llama.cpp')) autoSetup({ download: false, propose: true }); });
      });
    },
    /** Starts (or joins) the zero-configuration setup. Tests and the dashboard use the same call. */
    autoSetup,
    close: async () => { guard?.stop(); await benchmark.cancel(); relay.stop(true); await new Promise((resolve) => server.close(() => resolve())); await searxng?.stop(); await ollama.stop?.(); },   // stops only the llama-server this gateway started; an Ollama or other service is never touched
  };
}
