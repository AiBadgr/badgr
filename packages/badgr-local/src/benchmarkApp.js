/**
 * `badgr benchmark` in a desktop terminal: opens the Benchmark screen in the browser, ready to run. Nothing is looked for,
 * downloaded or measured until the person presses Run benchmark there.
 */
import { createLocalServer } from './server.js';
import { openUrl } from './openUrl.js';
import { OllamaClient, resolveOllamaBase } from './ollama.js';
import { detectExistingOllama } from './launch.js';

export async function benchmarkInApp(o, { configDir, say, signal, open = openUrl, createServer = createLocalServer, ollamaBase = resolveOllamaBase(), hasOllama = detectExistingOllama }) {
  // The same engine choice as opening Badgr Local, so "Use this model" runs a winner where it was measured.
  const app = createServer((await hasOllama(ollamaBase)) ? { configDir, ollama: new OllamaClient(ollamaBase) } : { configDir });
  try {
    let port;
    try { ({ port } = await app.listen()); } catch (e) {
      if (e?.code !== 'EADDRINUSE') throw e;
      const at = `http://127.0.0.1:${app.settings.get().port}`;
      const running = await fetch(`${at}/api/summary`, { signal: AbortSignal.timeout(2000) }).then((r) => r.json()).catch(() => null);
      if (running?.app === 'badgr-local') {
        say(`Badgr Local is already running. Benchmark is open at ${at}/#benchmark`);
        if (o.max !== null && o.max !== undefined || o.select || o.fresh || o.download === false) say('Your options were not passed to the copy that is already running. Choose them on the screen, or use --no-open to run here.');
        open(`${at}/#benchmark`);
        return 0;
      }
      ({ port } = await app.listen(0));
    }
    const url = `http://127.0.0.1:${port}/#benchmark`;
    app.benchmark.setDefaults({ max: o.max ?? null, select: o.select === true, download: o.download !== false, fresh: o.fresh === true, onLine: say });
    say(`Benchmark is ready at ${url}. Press "Run benchmark" there. Press Ctrl+C to close.`);
    open(url);
    await new Promise((r) => { if (signal.aborted) r(); else signal.addEventListener('abort', r, { once: true }); });
    await app.benchmark.cancel();
    const { out } = app.benchmark.result();
    if (out) say(o.report(out));
    return 0;
  } finally { await app.close().catch(() => {}); }
}
