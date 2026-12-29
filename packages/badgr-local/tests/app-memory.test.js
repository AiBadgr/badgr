/** Which apps are offered and how they are closed, with injected process lists; a real process on Linux; and the two API routes. */
import './helpers/configDir.js';
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createApps, parsePs, parseWindowsProcesses } from '../src/appMemory.js';
import { createLocalServer } from '../src/server.js';

const KB = 1024 * 1024;   // ps reports kilobytes: this is 1 GB
const ps = (pid, ppid, uid, rss, file, start = 'Sat Dec 26 10:00:00 2026') => `  ${pid} ${ppid} ${uid} ${rss} ${start} ${file}`;
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BASE = [
  ps(100, 1, 501, KB / 2, '/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal'),
  ps(200, 100, 501, KB / 4, '/usr/local/bin/node'),
  ps(210, 200, 501, KB * 4, '/Users/a/.badgr/runtime/llama-server'),
  ps(400, 1, 0, KB * 3, '/Applications/OtherUser.app/Contents/MacOS/OtherUser'),
  ps(500, 1, 501, KB * 3, '/System/Library/CoreServices/Finder.app/Contents/MacOS/Finder'),
  ps(600, 1, 501, 1000, '/Applications/Tiny.app/Contents/MacOS/Tiny'),
];
const CHROME_ROWS = [ps(300, 1, 501, KB * 2, CHROME), ps(301, 300, 501, KB, '/Applications/Google Chrome.app/Contents/Frameworks/x/Helpers/Google Chrome Helper.app/Contents/MacOS/Helper')];

/** A fake Mac: `state.rows` is what ps shows, `onQuit` is what the app does when asked. */
function mac(rows = [...BASE, ...CHROME_ROWS], onQuit = () => {}) {
  const state = { rows, quits: [] };
  state.apps = createApps({ platform: 'darwin', selfPid: 200, wait: async () => {}, exec: async (f, a) => {
    if (f.endsWith('osascript')) { state.quits.push(a[1]); onQuit(state); return ''; }
    if (state.broken) throw new Error('ps failed');
    return state.rows.join('\n');
  } });
  return state;
}

describe('listing apps', () => {
  it('groups an app, and leaves out Badgr, what it started, what it runs in, system and other users', async () => {
    expect(await mac().apps.list()).toEqual([{ id: 'Google Chrome', name: 'Google Chrome', bytes: 3 * 1024 ** 3, processes: 2, closable: true, ticket: expect.any(String) }]);
  });
  it('offers nothing when it cannot find itself', async () => {
    expect(await createApps({ platform: 'darwin', selfPid: 999, exec: async () => BASE.join('\n') }).list()).toEqual([]);
    expect(parsePs('garbage')).toEqual([]);
  });
  it('gives a Mac program that is not an app no Close action', async () => {
    const m = mac([...BASE, ps(700, 1, 501, KB, '/opt/homebrew/bin/ffmpeg')]);
    const rows = await m.apps.list();
    expect(rows).toMatchObject([{ name: 'ffmpeg', closable: false }]);
    expect(await m.apps.close('ffmpeg', rows[0].ticket)).toMatchObject({ ok: false, code: 'manual' });
    expect(m.quits).toEqual([]);
  });
});

describe('closing and verifying', () => {
  const closeAfterList = async (m, options) => { const [row] = await m.apps.list(); return m.apps.close('Google Chrome', row.ticket, options); };
  it('asks a Mac app to quit and confirms its processes exited', async () => {
    const m = mac(undefined, (s) => { s.rows = BASE; });
    expect(await closeAfterList(m)).toMatchObject({ ok: true });
    expect(m.quits).toEqual(['tell application "Google Chrome" to quit']);
  });
  it('reports an app that refuses, for example while asking to save, as still open', async () => {
    expect(await closeAfterList(mac())).toMatchObject({ ok: false, code: 'still_open' });
  });
  it('does not call an app closed because it dropped out of the list', async () => {
    const m = mac(undefined, (s) => { s.rows = [...BASE, ps(300, 1, 501, 10, CHROME)]; });   // still running, now tiny
    expect(await closeAfterList(m)).toMatchObject({ code: 'still_open' });
  });
  it('never reports success when it cannot check', async () => {
    expect(await closeAfterList(mac(undefined, (s) => { s.broken = true; }))).toMatchObject({ ok: false, code: 'unverified' });
  });
  const RESTARTED = [...BASE, ps(300, 1, 501, KB * 2, CHROME, 'Sat Dec 26 11:00:00 2026')];
  it('refuses the original approval after the app was replaced, even once the list has refreshed', async () => {
    const m = mac();
    const [approved] = await m.apps.list();
    m.rows = RESTARTED;
    const [refreshed] = await m.apps.list();   // what dashboard polling does while the user is confirming
    expect(refreshed.ticket).not.toBe(approved.ticket);
    expect(await m.apps.close('Google Chrome', approved.ticket)).toMatchObject({ ok: false, code: 'changed' });
    expect(m.quits).toEqual([]);
  });
  it('refuses when a second copy started, since quitting by name would close it too', async () => {
    const m = mac();
    const [approved] = await m.apps.list();
    m.rows = [...m.rows, ps(900, 1, 501, KB, CHROME, 'Sat Dec 26 11:00:00 2026')];
    expect(await m.apps.close('Google Chrome', approved.ticket)).toMatchObject({ code: 'changed' });
    expect(m.quits).toEqual([]);
  });
  it('keeps an approval valid while helper processes come and go', async () => {
    const m = mac(undefined, (st) => { st.rows = BASE; });
    const [approved] = await m.apps.list();
    m.rows = [...BASE, CHROME_ROWS[0], ps(302, 300, 501, KB, '/Applications/Google Chrome.app/Contents/Frameworks/x/Helpers/Google Chrome Helper.app/Contents/MacOS/Helper', 'Sat Dec 26 11:00:00 2026')];
    expect(await m.apps.close('Google Chrome', approved.ticket)).toMatchObject({ ok: true });
  });
  it('refuses a missing or made-up approval, and protected apps', async () => {
    const m = mac();
    await m.apps.list();
    expect(await m.apps.close('Google Chrome', '')).toMatchObject({ code: 'changed' });
    expect(await m.apps.close('Google Chrome', 'f'.repeat(64))).toMatchObject({ code: 'changed' });
    expect(await m.apps.close('Finder', 'x')).toMatchObject({ code: 'not_listed' });
    expect(m.quits).toEqual([]);
  });
  it('sends nothing when the memory alert has expired', async () => {
    for (const options of [{ confirm: async () => false }, { stillWanted: () => false }]) {
      const m = mac();
      expect(await closeAfterList(m, options)).toMatchObject({ code: 'expired' });
      expect(m.quits).toEqual([]);
    }
  });
});

describe('Windows', () => {
  const row = (ProcessId, ParentProcessId, Name, gib, SessionId = 1) => ({ ProcessId, ParentProcessId, Name, WorkingSetSize: gib * 1024 ** 3, SessionId, Started: '639000000000000001' });
  const json = JSON.stringify([row(10, 1, 'node.exe', 1), row(20, 1, 'explorer.exe', 2), row(30, 1, 'chrome.exe', 3), row(40, 1, 'service.exe', 3, 0)]);
  it('protects the desktop and asks windows to close without forcing', async () => {
    expect(parseWindowsProcesses(json)[0]).toMatchObject({ pid: 10, name: 'node', start: '639000000000000001' });
    const calls = [];
    const apps = createApps({ platform: 'win32', selfPid: 10, wait: async () => {}, exec: async (f, a) => { if (f === 'taskkill.exe') { calls.push(a); return ''; } return calls.length ? JSON.stringify([row(10, 1, 'node.exe', 1)]) : json; } });
    const rows = await apps.list();
    expect(rows.map((a) => a.name)).toEqual(['chrome']);
    expect(await apps.close('chrome', rows[0].ticket)).toMatchObject({ ok: true });
    expect(calls).toEqual([['/PID', '30']]);   // never /F
  });
});

describe.runIf(process.platform === 'linux')('a real process on Linux', () => {
  it('is listed for the user to close, and is never signalled', async () => {
    const copy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-app-')), 'badgr-hog');
    fs.copyFileSync(process.execPath, copy); fs.chmodSync(copy, 0o755);
    const pidFile = `${copy}.pid`;
    // Started through a shell that exits, so it is not a child of this process (which would rightly protect it).
    const sh = spawn('sh', ['-c', `"${copy}" -e "globalThis.b=Buffer.alloc(200*1024*1024,1);setInterval(()=>{},1000)" >/dev/null 2>&1 & echo $! > "${pidFile}"`]);
    await new Promise((r) => sh.on('exit', r));
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    try {
      const apps = createApps();
      let found;
      for (let i = 0; i < 50 && !found; i += 1) { found = (await apps.list()).find((a) => a.name === 'badgr-hog'); if (!found) await new Promise((r) => setTimeout(r, 100)); }
      expect(found).toMatchObject({ closable: false });
      expect(await apps.close('badgr-hog', found.ticket)).toMatchObject({ ok: false, code: 'manual' });
      expect(() => process.kill(pid, 0)).not.toThrow();
    } finally { process.kill(pid, 'SIGKILL'); }
  }, 20000);
});

describe('API', () => {
  it('lists and closes only during a low-memory alert, and only from the Badgr page', async () => {
    let active = false;
    const closed = [];
    const app = createLocalServer({ configDir: fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-mem-')), searchHealthOnStart: false,
      memoryGuard: { status: () => ({ active, why: 'w', since: 1 }), confirm: async () => active, start() {}, stop() {} },
      apps: { list: async () => [{ id: 'x', name: 'x', bytes: 1, processes: 1 }], close: async (id, ticket) => { closed.push([id, ticket]); return { ok: true, message: 'x closed.' }; } } });
    const { port } = await app.listen(0, '127.0.0.1');
    const base = `http://127.0.0.1:${port}`;
    const close = (headers = { 'x-badgr-local': '1' }) => fetch(`${base}/api/memory/close`, { method: 'POST', headers, body: JSON.stringify({ id: 'x', ticket: 't' }) });
    try {
      expect((await (await fetch(`${base}/api/memory`)).json()).apps).toEqual([]);
      expect((await close()).status).toBe(409);
      active = true;
      expect((await (await fetch(`${base}/api/memory`)).json()).apps).toHaveLength(1);
      expect((await close({})).status).toBe(403);
      expect((await close()).status).toBe(200);
      expect(closed).toEqual([['x', 't']]);
    } finally { await app.close(); }
  });
});
