#!/usr/bin/env node
import { createLocalServer } from '../src/server.js';
import { OllamaClient, resolveOllamaBase } from '../src/ollama.js';
import { detectExistingOllama, isHeadless } from '../src/launch.js';
import { announceReady } from '../src/firstRun.js';
import { openUrl } from '../src/openUrl.js';
import { defaultConfigDir } from '../src/config.js';

const args = process.argv.slice(2);
if (args[0] === 'benchmark' || args[0] === 'bench') {
  const { benchmarkCli } = await import('../src/benchmarkCli.js');
  process.exitCode = await benchmarkCli(args.slice(1));
} else if (args[0] === 'connect' || args[0] === 'work') {
  const { toolsCli } = await import('../src/codingTools.js');
  const confirm = process.stdin.isTTY && process.stdout.isTTY ? async (q) => { const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout }); const a = (await rl.question(`${q} [y/N] `)).trim().toLowerCase(); rl.close(); return a === 'y' || a === 'yes'; } : null;
  process.exitCode = await toolsCli(args[0], args.slice(1), { confirm });
} else if (args[0] === 'serve') {
  const { launchModel, LaunchError } = await import('../src/launch.js');
  const i = args.indexOf('--port');
  try {
    const r = args.indexOf('--runtime');
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    const confirm = interactive ? async (q) => { const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout }); const a = (await rl.question(`${q} [y/N] `)).trim().toLowerCase(); rl.close(); return a === 'y' || a === 'yes'; } : null;
    // Ctrl+C or a stop request, even while the model is still loading, ends this process; its exit also ends the llama-server it started.
    let launched = null;
    for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { (launched?.app ? launched.app.close() : Promise.resolve()).finally(() => process.exit(0)); });
    launched = await launchModel({ model: args[1], port: i >= 0 ? Number(args[i + 1]) : undefined, runtime: r >= 0 ? args[r + 1] : 'auto', yes: args.includes('--yes'), force: args.includes('--force'), confirm, say: (l) => console.log(l) });
  } catch (e) {
    if (!(e instanceof LaunchError)) throw e;
    console.error(e.message);
    process.exit(1);
  }
  // The gateway keeps this process alive; Ctrl+C stops it. A reused gateway leaves nothing to hold open.
} else {
const portArg = args.indexOf('--port');
const port = portArg >= 0 ? Number(args[portArg + 1]) : undefined;
const rtArg = args.indexOf('--runtime');
const requestedRuntime = rtArg >= 0 ? args[rtArg + 1] : process.env.BADGR_LOCAL_RUNTIME;   // unset means: use Ollama if the user already has it, else llama.cpp
const uncensored = args.includes('--uncensored');
let runtimeChoice = String(requestedRuntime ?? 'auto').toLowerCase();
if (args.includes('--help') || args.includes('-h')) {
  console.log('Usage: badgr-local [--uncensored] [--port <1024-65535>] [--runtime auto|llama.cpp|ollama] [--no-open]\n       badgr-local serve <model> [--runtime auto|llamacpp|ollama] [--port <n>] [--yes] [--force]\n       badgr-local benchmark [--yes] [--no-download] [--max <n>]\n       badgr-local connect <opencode|cline>\n       badgr-local work [--opencode]\n\nOpens a private control panel and local API for AI models on this computer. It uses Ollama when you already have it running, otherwise its built-in llama.cpp (--runtime forces one). --uncensored chooses uncensored models instead of the standard ones.');
  process.exit(0);
}
if (port !== undefined && (!Number.isInteger(port) || port < 1024 || port > 65535)) {
  console.error('--port must be a whole number from 1024 to 65535.');
  process.exit(1);
}
if (!['auto', 'llama.cpp', 'llamacpp', 'ollama'].includes(runtimeChoice)) {
  console.error('--runtime must be auto, llama.cpp or ollama.');
  process.exit(1);
}

const base = resolveOllamaBase();
const noOpen = args.includes('--no-open') || isHeadless();
const ask = process.stdin.isTTY && process.stdout.isTTY ? async (q) => { const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout }); const a = (await rl.question(`${q} [y/N] `)).trim().toLowerCase(); rl.close(); return a === 'y' || a === 'yes'; } : null;
const firstRun = (url) => announceReady({ base: url, configDir: defaultConfigDir(), say: (l) => console.log(l), confirm: ask });
// Check what the user already runs first: a reachable Ollama (or one with models already stored) is used as is.
if (runtimeChoice === 'auto') runtimeChoice = (await detectExistingOllama(base)) ? 'ollama' : 'llama.cpp';
const useOllama = runtimeChoice === 'ollama';
// The default engine is llama.cpp and setup is automatic: Badgr Local restores the model that worked last time, or picks, downloads and starts
// one that fits this computer. Nothing else is asked of the user. Ollama stays a manual, optional runtime.
const app = useOllama ? createLocalServer({ ollama: new OllamaClient(base), managedSearch: true, uncensored, autoStart: uncensored }) : createLocalServer({ autoStart: true, uncensored });
let listening;
try {
  listening = await app.listen(port);
} catch (e) {
  if (e?.code !== 'EADDRINUSE') throw e;
  // Launching again must not start a second copy (and a second model process): point at the one that is running.
  const at = `http://127.0.0.1:${port ?? app.settings.get().port}`;
  const running = await fetch(`${at}/api/summary`, { signal: AbortSignal.timeout(2000) }).then((r) => r.json()).catch(() => null);
  if (running?.app === 'badgr-local' && uncensored && !running.uncensored) {
    console.error(`Badgr Local is already running with standard models at ${at}. Stop it (Ctrl+C in its window), then run "badgr local --uncensored" again.`);
    process.exit(1);
  }
  if (running?.app === 'badgr-local') {
    console.log(`\n  Badgr Local is already running: ${at}. Reusing it.`);
    if (!noOpen) openUrl(`${at}/#ai-api/playground`);
    await firstRun(at);
    console.log('');
    // This copy never started serving. Release what it built before exiting: on Windows, exiting with those handles still open can crash
    // Node (exit code 0xC0000409) instead of returning 0.
    await app.close().catch(() => {});
    await new Promise((resolve) => process.stdout.write('', resolve));   // let the last lines reach the pipe before exiting
    await new Promise((resolve) => setTimeout(resolve, 250));            // and let closing handles finish: exiting mid-close aborts Node on Windows
    process.exit(0);
  }
  console.error(`Port ${port ?? app.settings.get().port} is used by another program. Close it or choose another with --port.`);
  process.exit(1);
}
const { host, port: bound } = listening;
console.log(`\n  Badgr Local is running: http://127.0.0.1:${bound}`);
console.log(`  Local API: http://127.0.0.1:${bound}/v1  (a key is created for you below)`);
if (useOllama) {
  const health = await new OllamaClient(base).health();
  console.log(`  Runtime: Ollama ${health.reachable ? `found at ${base} (version ${health.version})` : `not reachable at ${base}. Start Ollama, then reload the page.`}`);
} else {
  console.log('  Getting your local AI ready. The Chat page shows the progress, and this window says when it is ready to chat.');
}
if (host !== '127.0.0.1') console.log(`  Remote access is ON (listening on ${host}). Every request still needs a key.`);
console.log('');
if (!noOpen) openUrl(`http://127.0.0.1:${bound}/#ai-api/playground`);
firstRun(`http://127.0.0.1:${bound}`).catch(() => {});   // reports progress and readiness; the server keeps running whatever it finds
// Stop the one llama-server this process started when the process ends.
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { app.close().finally(() => process.exit(0)); });
}
