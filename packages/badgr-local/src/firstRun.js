/**
 * What `badgr local` tells the user once the server is up: setup progress, then (only after a real completion succeeded) the model,
 * the API address and key, and the real search status. It reuses the existing setup and management API; it starts nothing itself.
 */
import { describeCompute } from './machine.js';
import fs from 'node:fs';
import path from 'node:path';

import { gb } from './units.js';

const HEADERS = { 'x-badgr-local': '1', 'content-type': 'application/json' };

/** A local API key for connecting apps: reuse the one saved earlier if it still works, else create a new one (existing keys are never touched). */
export async function ensureApiKey({ base, configDir, fetchImpl = fetch }) {
  const file = path.join(configDir, 'local-api-key');
  let saved = '';
  try { saved = fs.readFileSync(file, 'utf8').trim(); } catch { /* none yet */ }
  if (saved) {
    const r = await fetchImpl(`${base}/v1/models`, { headers: { authorization: `Bearer ${saved}` }, signal: AbortSignal.timeout(5000) }).catch(() => null);
    if (r?.ok) return { key: saved, created: false };
  }
  // Other keys may exist (they are left alone); a key is shown only once, so a missing or invalid saved one is replaced by a new managed key.
  const made = await (await fetchImpl(`${base}/api/clients`, { method: 'POST', headers: HEADERS, body: JSON.stringify({ label: 'Badgr local' }) })).json();
  try { fs.mkdirSync(configDir, { recursive: true, mode: 0o700 }); fs.writeFileSync(file, made.key, { mode: 0o600 }); } catch { /* the key is still printed once */ }
  return { key: made.key, created: true };
}

/**
 * Follows setup until it finishes, then proves the model answers before saying it is ready. Returns {ok, model?, error?}.
 * `say` prints a line; progress lines print only when the step changes.
 */
export async function announceReady({ base, configDir, say, confirm = null, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollMs = 1500, timeoutMs = 60 * 60 * 1000 }) {
  const mgmt = (p, init = {}) => fetchImpl(`${base}${p}`, { ...init, headers: HEADERS, signal: AbortSignal.timeout(180000) });
  const overview = () => mgmt('/api/overview').then((r) => r.json()).catch(() => null);
  let lastStep = '';
  let kicked = false;
  for (const start = Date.now(); Date.now() - start < timeoutMs; await sleep(pollMs)) {
    const o = await overview();
    if (!o) continue;
    const s = o.runtime?.setup ?? {};
    if (s.phase === 'approval') {
      const what = `${s.model}${s.sizeBytes ? ` (about ${gb(s.sizeBytes)})` : ''}${s.runtimeBytes ? ` and the CUDA GPU runtime (about ${gb(s.runtimeBytes)})` : ''}`;
      if (!confirm || !(await confirm(`Download ${what} to start chatting?`))) { say(`\n  Nothing has been downloaded. To start chatting, press Download on the page: ${what}. Or run "badgr benchmark" to compare models first.`); return { ok: false, error: 'approval' }; }
      await mgmt('/api/setup/auto', { method: 'POST', body: JSON.stringify({ largeRuntime: Boolean(s.runtimeBytes) }) }).catch(() => {});
      confirm = null;
      continue;
    }
    if (s.phase === 'failed') { say(`\n  Setup could not finish: ${s.error}`); return { ok: false, error: s.error }; }
    const text = s.step ? `${s.step}${s.model ? ` (${s.model})` : ''}` : '';
    if (text && text !== lastStep) { say(`  ${text}...`); lastStep = text; }
    const loaded = o.ollama?.loaded?.[0]?.name;
    if (s.phase === 'ready' || (o.runtime?.apiReady && s.phase === 'idle')) {
      const model = s.model || loaded;
      if (!model) continue;
      const proof = await mgmt('/api/playground', { method: 'POST', body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with one word.' }] }) }).catch(() => null);
      const body = await proof?.json().catch(() => null);
      if (!proof?.ok || !String(body?.reply ?? '').trim()) {
        const why = body?.error ?? 'the model did not answer a test request';
        say(`\n  The model is loaded but is not answering yet: ${why}`);
        return { ok: false, error: why };
      }
      const api = await ensureApiKey({ base, configDir, fetchImpl }).catch(() => ({ key: null, created: false }));
      const search = await mgmt('/api/search/check', { method: 'POST' }).then((r) => r.json()).catch(() => null);
      say(`\n  Ready. ${model} answered a real request on this computer.`);
      const now = await mgmt('/api/overview').then((r) => r.json()).catch(() => null);
      if (now?.machine?.gpus) say(`  ${describeCompute(now.machine)}`);
      say(`  API:     ${base}/v1`);
      say(api.created ? `  API key: ${api.key}   (saved to ${path.join(configDir, 'local-api-key')})` : api.key ? `  API key: ${api.key}` : '  API key: use one from Settings in the control panel.');
      if (search) {
        say(`  ${search.line.text}`);
        say(`  ${search.builtinHost ? `Search queries go to ${search.builtinHost} when built-in search is used. ` : ''}Search tries the private search engine on this computer first. Jarvoss hosted search is the backup if local search fails, and only the search words are sent to it.`);
      }
      return { ok: true, model };
    }
    if (!kicked && s.phase === 'idle' && o.runtime?.apiReady === false && !s.step) { kicked = true; await mgmt('/api/setup/auto', { method: 'POST', body: JSON.stringify({ propose: true }) }).catch(() => {}); }
  }
  say('\n  Setup is taking longer than expected. It keeps going; open the page to follow it.');
  return { ok: false, error: 'timeout' };
}
