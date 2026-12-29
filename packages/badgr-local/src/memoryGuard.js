/**
 * Keeps the computer from freezing when memory runs out, whichever apps are using it. While Badgr Local runs, memory is read
 * every few seconds:
 *  - low: the user is told, and the dashboard lists the apps using the most (see appMemory.js). Nothing is closed by itself.
 *  - critical: Badgr Local's own model is unloaded as well. No other app is ever stopped without the user asking.
 *
 * macOS: the kernel's own memory pressure level. Linux: MemAvailable. Windows: os.freemem() (which is available memory there).
 * A reading that cannot be taken is never treated as low. Graphics card memory is not watched.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { parseMeminfoAvailable } from './machine.js';
import { gb } from './units.js';

const MIB = 1024 ** 2;
export const GUARD_INTERVAL_MS = 2000;
export const GUARD_SAMPLES = 3;            // one short spike does nothing
export const GUARD_COOLDOWN_MS = 60000;    // an app that retries at once must not start the model straight back up
export const NOTIFY_EVERY_MS = 5 * 60000;  // memory hovering around the line must not flood the desktop with notifications

/** Below this much available memory the computer is close to swapping itself to a halt: 4% of RAM, from 400 MB to 1.5 GB. */
export const criticalFloorBytes = (totalBytes) => Math.min(Math.max(totalBytes * 0.04, 400 * MIB), 1536 * MIB);
/** The warning comes at twice that, so there is time to choose what to close. */
export const lowFloorBytes = (totalBytes) => criticalFloorBytes(totalBytes) * 2;

const defaultExec = (file, args) => new Promise((res, rej) => execFile(file, args, { timeout: 5000, windowsHide: true }, (e, out) => (e ? rej(e) : res(out))));

/** null when memory is fine or cannot be read, else {level: 'low'|'critical', why}. */
export async function readMemory({ osModule = os, exec = defaultExec, readFile = (f) => fs.readFile(f, 'utf8') } = {}) {
  try {
    const platform = osModule.platform();
    if (platform === 'darwin') {
      const pressure = Number(await exec('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']));
      return pressure >= 4 ? { level: 'critical', why: 'macOS reports critical memory pressure' } : pressure >= 2 ? { level: 'low', why: 'macOS reports memory pressure' } : null;
    }
    const free = platform === 'linux' ? parseMeminfoAvailable(await readFile('/proc/meminfo')) : osModule.freemem();
    const total = osModule.totalmem();
    if (!Number.isFinite(free) || free === null || free >= lowFloorBytes(total)) return null;
    return { level: free < criticalFloorBytes(total) ? 'critical' : 'low', why: `only ${gb(free)} of memory is left` };
  } catch { return null; }
}

/** A desktop notification through what each system already has. Silent when it is not there; the dashboard shows the alert anyway. */
export function notify(message, { platform = os.platform(), run = (f, a) => execFile(f, a, { timeout: 15000, windowsHide: true }, () => {}) } = {}) {
  const text = message.replace(/["'\\`$\r\n]/g, ' ');
  if (platform === 'darwin') run('/usr/bin/osascript', ['-e', `display notification "${text}" with title "Badgr"`]);
  else if (platform === 'win32') run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Warning; $n.Visible = $true; $n.ShowBalloonTip(10000, 'Badgr', '${text}', 'Warning'); Start-Sleep -Seconds 10; $n.Dispose()`]);
  else run('notify-send', ['-u', 'critical', 'Badgr', text]);
}

export function createMemoryGuard({ runtime = null, read = readMemory, intervalMs = GUARD_INTERVAL_MS, samples = GUARD_SAMPLES, cooldownMs = GUARD_COOLDOWN_MS, say = () => {}, alert = () => {}, now = () => Date.now() }) {
  let timer = null;
  let low = 0;
  let critical = 0;
  let calm = 0;
  let notifiedAt = -Infinity;
  let state = { active: false, why: null, since: null };
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const reading = await read();
      low = reading ? low + 1 : 0;
      critical = reading?.level === 'critical' ? critical + 1 : 0;
      calm = reading ? 0 : calm + 1;
      if (calm >= samples) state = { active: false, why: null, since: null };
      if (low < samples) return;
      const first = !state.active;
      state = { active: true, why: reading.why, since: state.since ?? now() };
      if (first && now() - notifiedAt >= NOTIFY_EVERY_MS) { notifiedAt = now(); alert(reading.why); }
      const model = runtime?.current?.name;
      if (critical < samples || !model) return;
      critical = 0;
      const message = `Badgr Local stopped ${model} to protect this computer: ${reading.why}. Close other apps or choose a smaller model, then start it again.`;
      await runtime.stopForMemory(message, cooldownMs);
      say(message);
    } finally { busy = false; }
  };
  return {
    tick,
    status: () => ({ ...state }),
    /** A fresh reading, for the moment before something is closed: true only while an alert is active and memory is still low. */
    async confirm() { return state.active && Boolean(await read()); },
    start() { timer ??= setInterval(() => { tick().catch(() => {}); }, intervalMs); timer.unref?.(); },
    stop() { clearInterval(timer); timer = null; },
  };
}
