// Runs INSIDE the restricted child process (see extensionHost.js). It imports one extension file and talks to the parent
// over the IPC channel only. Under the Node permission model this process cannot read other files, start programs or
// spawn workers, and it starts with an empty environment. Badgr Local's keys and memory are not here.
import { pathToFileURL } from 'node:url';

const send = (m) => process.send(m);
// Removes the easy network path. It is not a security boundary: Node 22 cannot yet deny network access to a process.
for (const g of ['fetch', 'WebSocket', 'EventSource']) delete globalThis[g];

let cap;
try {
  const mod = await import(pathToFileURL(process.argv[2]).href);
  cap = [].concat(mod.default ?? [])[0];
  if (!cap) throw new Error('The extension has no default export.');
} catch (e) {
  send({ type: 'error', message: String(e?.message ?? e).slice(0, 200) });
  process.exit(0);
}

const pending = new Map();
let seq = 0;
const rpc = (url, opts) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); send({ type: 'http', id, url, opts }); });

process.on('message', async (m) => {
  if (m.type === 'http-result') {
    const p = pending.get(m.id);
    pending.delete(m.id);
    if (!p) return;
    if (m.ok) p.resolve(m.res);
    else p.reject(Object.assign(new Error(m.error.message), { code: m.error.code }));
  } else if (m.type === 'manifest') {
    send({ type: 'manifest', cap: { id: cap.id, description: cap.description, inputSchema: cap.inputSchema, permissions: cap.permissions } });
  } else if (m.type === 'exec') {
    const ctx = { config: m.config ?? {}, run: {}, ...(cap.permissions?.includes('network:http') ? { http: { get: rpc } } : {}) };
    let value;
    try { value = await cap.execute(m.args, ctx); } catch (e) { value = { ok: false, error: { code: typeof e?.code === 'string' ? e.code : 'capability_failed', message: 'The extension failed.' } }; }
    send({ type: 'result', value });
  }
});
send({ type: 'ready' });
