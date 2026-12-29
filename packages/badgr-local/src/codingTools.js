/**
 * `badgr local connect <tool>` and `badgr local work`: point an existing coding tool at the model already running on this
 * computer. They talk to the running Badgr Local over its own local API, with a key that can only ever reach local models.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { SettingsStore, defaultConfigDir } from './config.js';
import { runWorkloads } from './workloads.js';
import { createSandbox } from './builtin/local/sandbox.js';
import { createPyodideRuntime } from './builtin/local/pyodideRuntime.js';

/** A coding tool sends its instructions and tool list with every request (about 12,000 tokens for OpenCode). */
export const MIN_TOOL_CONTEXT = 16384;
export const TOOLS = Object.freeze(['opencode', 'cline']);
const KEY_LABELS = Object.freeze({ opencode: 'OpenCode (local only)', cline: 'Cline (local only)', work: 'Badgr workload check' });
const TOOL_TIMEOUT_MS = 20 * 60 * 1000;
const REPLY_TIMEOUT_MS = 10 * 60 * 1000;

export class ConnectError extends Error {}

export const USAGE = `Usage: badgr local connect <opencode|cline> [--port <n>]
       badgr local work [--opencode] [--yes] [--watts <n> --price-per-kwh <n>] [--paid-input <n> --paid-output <n>] [--port <n>]

connect  Points a coding tool at the model running in Badgr Local, with a key that only uses models on this computer.
work     Runs three small coding jobs on that model, checks each with tests or a schema, and reports time and tokens.
         --opencode runs them through OpenCode. Electricity and paid-model figures are estimates, worked out only from
         the numbers you give (price per kWh in your currency; paid prices in USD per million tokens).
--yes approves the one-time download of the isolated Python runtime used to check code, where one is needed.`;

export function parseToolArgs(command, args) {
  const o = { tool: null, opencode: false, yes: false, port: null, watts: null, pricePerKwh: null, paidInputUsdPerMTok: null, paidOutputUsdPerMTok: null, help: false };
  const numbers = { '--watts': 'watts', '--price-per-kwh': 'pricePerKwh', '--paid-input': 'paidInputUsdPerMTok', '--paid-output': 'paidOutputUsdPerMTok', '--port': 'port' };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--opencode' && command === 'work') o.opencode = true;
    else if (a === '--yes' && command === 'work') o.yes = true;
    else if (Object.hasOwn(numbers, a) && (command === 'work' || a === '--port')) {
      const n = Number(args[i += 1]);
      if (args[i] === undefined || !Number.isFinite(n) || n < 0) return { error: `${a} needs a number.` };
      o[numbers[a]] = n;
    } else if (command === 'connect' && !o.tool && !a.startsWith('-')) o.tool = a.toLowerCase();
    else return { error: `Unknown option: ${a}` };
  }
  if (command === 'connect' && !o.help && !TOOLS.includes(o.tool)) return { error: o.tool ? `${o.tool} is not supported. Choose opencode or cline.` : 'Choose a coding tool: opencode or cline.' };
  return o;
}

/** The running Badgr Local, spoken to the same way its own page does. */
export function localApi(base, fetchImpl = globalThis.fetch) {
  return async (p, { method = 'GET', body } = {}) => {
    let res;
    try {
      res = await fetchImpl(`${base}${p}`, { method, headers: { 'x-badgr-local': '1', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
    } catch { throw new ConnectError(`Badgr Local is not running at ${base}. Start it with "badgr local", then run this again.`); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ConnectError(typeof data.error === 'string' ? data.error : data.error?.message ?? `Badgr Local answered HTTP ${res.status}.`);
    return data;
  };
}

/** The running model and what the benchmark on this computer says about it. Throws when nothing usable is running. */
export async function activeModel(api, { needsTools = true } = {}) {
  const overview = await api('/api/overview');
  const name = overview.runtime.activeModel;
  if (!name) throw new ConnectError('No model is running. Run "badgr bench" and press Use this model, or start one in Models.');
  // `overview.ollama` describes whichever runtime is active, llama.cpp included. The monitor adds what the running server
  // itself reports (llama.cpp's own context size), which wins over the size it was started with.
  const monitor = await api('/api/monitor').catch(() => null);
  const contextTokens = monitor?.contextLength ?? overview.ollama.loaded?.find((m) => m.name === name)?.contextLength ?? null;
  if (needsTools && contextTokens === null) {
    throw new ConnectError(`The runtime does not report the context size ${name} is running with, so a coding tool cannot be set up safely. Update Ollama, or run "badgr local --runtime llama.cpp".`);
  }
  if (needsTools && contextTokens < MIN_TOOL_CONTEXT) {
    throw new ConnectError(`${name} is running with a context of ${contextTokens} tokens. A coding tool needs at least ${MIN_TOOL_CONTEXT}. Choose a model that your benchmark shows can load a longer context, or a smaller model.`);
  }
  const bench = await api('/api/benchmark').catch(() => null);
  const tested = bench?.results?.find((r) => r.status === 'complete' && r.model.toLowerCase() === name.toLowerCase()) ?? null;
  const winner = bench?.winners?.coding ?? null;
  const notes = [];
  if (!tested) notes.push(`${name} has not been benchmarked on this computer. Run "badgr bench" to see whether it suits coding.`);
  if (winner && winner.model.toLowerCase() !== name.toLowerCase()) notes.push(`Your benchmark recommends ${winner.model} for coding (${winner.correct} of ${winner.of}).`);
  else if (tested && !winner) notes.push('No model in your benchmark met the bar for coding, so treat its code with care.');
  return { name, contextTokens, baseUrl: overview.gateway.baseUrl, quantization: overview.ollama.installed?.find((m) => m.name === name)?.quantization ?? null, tested: Boolean(tested), recommended: Boolean(winner && winner.model.toLowerCase() === name.toLowerCase()), notes };
}

/** A new local-only key. An earlier one with the same name is revoked, so keys do not pile up. */
async function freshKey(api, label) {
  const { clients } = await api('/api/clients');
  for (const c of clients.filter((x) => x.label === label && x.localOnly)) await api(`/api/clients/${c.id}`, { method: 'DELETE' });
  return api('/api/clients', { method: 'POST', body: { label, localOnly: true } });
}

/**
 * OpenCode's configuration for this model. Only the Badgr provider is enabled, so it cannot quietly pick a paid one, and
 * sharing is off. Thinking is off, as it is when the benchmark measures a model. `restricted` is for the unattended jobs: no shell, web or files outside the job's folder.
 */
export function openCodeConfig({ baseUrl, key, model, contextTokens, restricted = false }) {
  const id = `badgr/${model}`;
  if (!Number.isFinite(contextTokens)) throw new ConnectError('The context size of the running model is unknown.');
  const context = contextTokens;
  return {
    $schema: 'https://opencode.ai/config.json', share: 'disabled', autoupdate: false, enabled_providers: ['badgr'], model: id, small_model: id,
    provider: { badgr: { npm: '@ai-sdk/openai-compatible', name: 'Badgr Local', options: { baseURL: baseUrl, apiKey: key }, models: { [model]: { name: model, tool_call: true, options: { chat_template_kwargs: { enable_thinking: false } }, limit: { context, output: Math.min(2048, Math.floor(context / 8)) } } } } },
    // `steps` stops a model that cannot use the tool's tools from retrying until the time limit.
    ...(restricted ? { mcp: {}, plugin: [], permission: { edit: 'allow', bash: 'deny', webfetch: 'deny', websearch: 'deny', glob: 'deny', grep: 'deny', external_directory: 'deny', task: 'deny', todowrite: 'deny', skill: 'deny' }, agent: { build: { steps: 8 } } } : {}),
  };
}

function writeConfig(file, config) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 });
}

/** The command that starts OpenCode on this configuration. The model is named, so a project's own settings cannot pick another. */
const startCommand = (file, model, platform) => (platform === 'win32'
  ? `$env:OPENCODE_CONFIG="${file}"; opencode --model "badgr/${model}"`
  : `OPENCODE_CONFIG='${file.replaceAll("'", "'\\''")}' opencode --model 'badgr/${model}'`);

export async function connectTool({ tool, api, configDir, platform = process.platform, say }) {
  const model = await activeModel(api);
  const { key } = await freshKey(api, KEY_LABELS[tool]);
  if (tool === 'opencode') {
    // Not named opencode.json: OpenCode reads that name from every folder below, over the settings it was given.
    const file = path.join(configDir, 'badgr-opencode.json');
    writeConfig(file, openCodeConfig({ baseUrl: model.baseUrl, key, model: model.name, contextTokens: model.contextTokens }));
    say(`OpenCode is set up to use ${model.name} on this computer.\n\nIn your project folder, run:\n  ${startCommand(file, model.name, platform)}\n\nYour own OpenCode settings were not changed. Install OpenCode with "npm install -g opencode-ai" if you do not have it.\nIf it says the context is too small, your Claude Code skills may be filling it: set OPENCODE_DISABLE_CLAUDE_CODE=1.`);
  } else {
    say(`In Cline, open settings and choose the API provider "OpenAI Compatible", then enter:\n  Base URL:        ${model.baseUrl}\n  API key:         ${key}\n  Model ID:        ${model.name}\n  Context window:  ${model.contextTokens}\n\nThe key is shown once. It only uses models on this computer. Badgr has not tested Cline itself.`);
  }
  for (const note of model.notes) say(`\nNote: ${note}`);
  return 0;
}

const KEPT_ENV = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'TERM']);

/**
 * The environment of an unattended job. Nothing of the person's own setup reaches it: only what is needed to start a
 * program is kept (no API keys, tokens or the person's proxy), and OpenCode gets an empty home folder, so their global
 * settings, plugins, MCP servers, sign-ins and skills do not exist for it. Interactive OpenCode is not affected.
 */
export function isolatedEnv({ home, dir, configFile, env = process.env }) {
  const kept = Object.fromEntries(Object.entries(env).filter(([k]) => KEPT_ENV.has(k.toUpperCase())));
  return {
    // OpenCode tries to fetch packages for an empty home folder. A dead proxy stops that: nothing is downloaded unasked.
    ...kept, PWD: dir, NO_PROXY: '127.0.0.1,localhost', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9',
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'appdata'), LOCALAPPDATA: path.join(home, 'localappdata'),
    XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'), XDG_CACHE_HOME: path.join(home, 'cache'), XDG_STATE_HOME: path.join(home, 'state'),
    OPENCODE_CONFIG: configFile, OPENCODE_PURE: '1', OPENCODE_DISABLE_DEFAULT_PLUGINS: '1', OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: '1', OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
  };
}

/** Runs OpenCode once in `dir` and returns what it wrote to the job's file. The prompt goes in on stdin, never a shell line. */
export function runOpenCode({ command, model, configFile, home, dir, file, prompt, signal, env = process.env, platform = process.platform, spawnImpl = spawn, timeoutMs = TOOL_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    // OpenCode takes its folder from PWD, not from the process's working folder, so both are set. Without this it would
    // work in, and edit, whatever folder the person ran the command from.
    const child = spawnImpl(command, ['run', '--pure', '--model', `badgr/${model}`, '--dir', platform === 'win32' ? `"${dir}"` : dir], { cwd: dir, env: isolatedEnv({ home, dir, configFile, env }), stdio: ['pipe', 'ignore', 'ignore'], shell: platform === 'win32', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
    child.on('error', (e) => reject(new ConnectError(e.code === 'ENOENT' ? 'OpenCode is not installed. Run "npm install -g opencode-ai", then try again.' : e.name === 'AbortError' ? 'OpenCode was stopped or ran out of time.' : `OpenCode could not be run: ${e.message}`)));
    child.on('close', (code) => {
      let text = '';
      try { text = fs.readFileSync(path.join(dir, file), 'utf8'); } catch { /* reported below */ }
      if (text) resolve(text);
      else reject(new ConnectError(code === 0 ? `OpenCode finished but did not create ${file}.` : `OpenCode stopped with exit code ${code}.`));
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(prompt);
  });
}

/** One reply from the local model through the gateway. A dropped connection or restarting runtime is retried once. */
export async function askGateway({ baseUrl, key, model, prompt, signal, fetchImpl = globalThis.fetch }) {
  for (let attempt = 1; ; attempt += 1) {
    let res = null;
    try {
      res = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model, temperature: 0, max_tokens: 1500, messages: [{ role: 'user', content: prompt }], chat_template_kwargs: { enable_thinking: false } }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REPLY_TIMEOUT_MS)]) : AbortSignal.timeout(REPLY_TIMEOUT_MS),
      });
    } catch (e) {
      if (signal?.aborted || e.name === 'TimeoutError' || attempt >= 2) throw new ConnectError('The local model did not answer.');
      continue;
    }
    if ((res.status === 502 || res.status === 503) && attempt < 2) continue;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ConnectError(data.error?.message ?? `The local model answered HTTP ${res.status}.`);
    return data.choices?.[0]?.message?.content ?? '';
  }
}

export function formatReport(report, { pricePerKwh = null } = {}) {
  const t = report.totals;
  const known = (v, unit = '') => (v === null ? 'unknown' : `${v}${unit}`);
  return [
    '',
    `${t.passed} of ${t.of} jobs verified${report.cancelled ? ' (cancelled)' : ''}, using ${report.model}${report.quantization ? ` (${report.quantization})` : ''}${report.contextTokens ? `, context ${report.contextTokens}` : ''}, ${report.via === 'opencode' ? 'through OpenCode' : 'through the local API'}.`,
    `Measured: ${t.seconds}s, ${known(t.inputTokens)} input tokens, ${known(t.outputTokens)} output tokens.`,
    'Paid AI charges: none. The key used here can only reach models on this computer.',
    `Electricity (estimate from your figures): ${t.electricityEstimate === null || pricePerKwh === null ? 'unknown (give --watts and --price-per-kwh)' : `${t.electricityEstimate} in your currency`}.`,
    `The same tokens at your paid prices (estimate): ${t.paidEquivalentUsdEstimate === null ? 'unknown (give --paid-input and --paid-output)' : `$${t.paidEquivalentUsdEstimate}`}. A fixed subscription costs the same however few tokens you use.`,
  ].join('\n');
}

/** `badgr local connect ...` and `badgr local work ...`. Returns the exit code. */
export async function toolsCli(command, args, { env = process.env, say = (l) => console.log(l), fetchImpl = globalThis.fetch, spawnImpl = spawn, sandbox = null, signals = process, confirm = null } = {}) {
  const o = parseToolArgs(command, args);
  if (o.error) { say(`${o.error}\n\n${USAGE}`); return 1; }
  if (o.help) { say(USAGE); return 0; }
  const configDir = defaultConfigDir(env);
  const port = o.port ?? new SettingsStore(configDir).get().port;
  const api = localApi(`http://127.0.0.1:${port}`, fetchImpl);
  try {
    if (command === 'connect') return await connectTool({ tool: o.tool, api, configDir, say });
    const model = await activeModel(api, { needsTools: o.opencode });
    for (const note of model.notes) say(`Note: ${note}`);
    const checker = sandbox ?? createSandbox({ runtime: createPyodideRuntime({ dir: configDir }) });
    const python = await checker.available('python');
    // Checking code on macOS and Windows needs the isolated Python runtime, downloaded only with approval.
    if (python.needsDownload) {
      const ok = o.yes || (confirm ? await confirm(`Checking the code needs a one-time ${Math.ceil(python.sizeBytes / 1e6)} MB download of the isolated Python runtime. Download it?`) : false);
      if (ok) await checker.installPortable().catch((e) => say(`The Python runtime was not installed: ${e.message}`));
      else say('Without it, code cannot be checked and is reported as not verified. Add --yes to download it.');
    }
    const { client, key } = await freshKey(api, KEY_LABELS.work);
    const abort = new AbortController();
    const stop = () => { say('Stopping. Finished results are kept.'); abort.abort(); };
    signals.once('SIGINT', stop);
    const dir = path.join(configDir, 'workloads', new Date().toISOString().replace(/[:.]/g, '-'));
    const configFile = path.join(dir, 'job-settings.json');
    const home = path.join(dir, 'opencode-home');
    try {
      if (o.opencode) writeConfig(configFile, openCodeConfig({ baseUrl: model.baseUrl, key, model: model.name, contextTokens: model.contextTokens, restricted: true }));
      let seen = new Set();
      const usage = async () => {
        const { entries } = await api(`/api/requests?clientId=${client.id}&limit=200`);
        const fresh = entries.filter((e) => !seen.has(e.id) && e.status !== 'active');
        seen = new Set(entries.map((e) => e.id));
        const sum = (k) => (fresh.length && fresh.every((e) => Number.isFinite(e[k])) ? fresh.reduce((s, e) => s + e[k], 0) : null);
        return { inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens') };
      };
      const generate = o.opencode
        ? (w, work, signal) => runOpenCode({ command: env.BADGR_OPENCODE || 'opencode', model: model.name, configFile, home, env, dir: work, file: w.file, prompt: `${w.prompt}\n\nSave the result to the file ${w.file} in the current folder. Do nothing else.`, signal, spawnImpl })
        : (w, _work, signal) => askGateway({ baseUrl: model.baseUrl, key, model: model.name, prompt: `${w.prompt}\n\nReply with only the ${w.data ? 'JSON' : 'Python code'}.`, signal, fetchImpl });
      const report = await runWorkloads({
        dir, generate, usage, say, signal: abort.signal,
        sandbox: checker,
        meta: { via: o.opencode ? 'opencode' : 'api', model: model.name, quantization: model.quantization, contextTokens: model.contextTokens, benchmarked: model.tested, recommendedForCoding: model.recommended },
        prices: o,
      });
      say(formatReport(report, o));
      say(`Outputs and report: ${dir}`);
      return abort.signal.aborted ? 130 : report.totals.passed === report.totals.of ? 0 : 1;
    } finally {
      signals.removeListener?.('SIGINT', stop);
      fs.rmSync(configFile, { force: true });
      fs.rmSync(home, { recursive: true, force: true });
      await api(`/api/clients/${client.id}`, { method: 'DELETE' }).catch(() => {});
    }
  } catch (e) {
    if (!(e instanceof ConnectError)) throw e;
    say(e.message);
    return 1;
  }
}
