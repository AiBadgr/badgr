/**
 * The apps using the most memory, and closing one when the user asks. Nothing here runs on its own: the list is read only
 * while a low-memory alert is active. An app is closed only where the system can ASK it to, so it can offer to save: windows
 * on Windows (taskkill without /F) and .app apps on macOS (quit). No signal is ever sent: Linux and other Mac programs are
 * listed for the user to close themselves. "Closed" means the very processes the user was shown have exited.
 *
 * Never listed: system and desktop processes, other users' processes, Badgr Local, what it started, and any app it is
 * running inside (the terminal or editor), because closing that would close Badgr Local too.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';

const MIN_APP_BYTES = 100 * 1024 ** 2;
const MAX_APPS = 8;
const PROTECTED = {
  linux: /^(systemd.*|gnome-shell|gnome-session.*|plasmashell|kwin.*|Xorg|Xwayland|mutter.*|cinnamon.*|xfce4-session|xfwm4|gdm.*|sddm.*|lightdm|dbus.*|pipewire.*|pulseaudio|wireplumber|sshd|gsd-.*|xdg-.*|ibus.*|at-spi.*)$/i,
  darwin: /^(Finder|Dock|loginwindow|WindowServer|SystemUIServer|ControlCenter|NotificationCenter|Spotlight)$/i,
  win32: /^(explorer|dwm|csrss|winlogon|wininit|services|lsass|smss|svchost|sihost|fontdrvhost|ctfmon|taskhostw|RuntimeBroker|SearchHost|StartMenuExperienceHost|ShellExperienceHost|ShellHost|System|Registry|Memory Compression|conhost|MsMpEng|audiodg|dllhost)$/i,
};
const MAC_SYSTEM_PATH = /^\/(System|usr|sbin|bin|Library\/Apple)\//;
const WINDOWS_LIST = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,SessionId,@{n='Started';e={[string]$_.CreationDate.Ticks}} | ConvertTo-Json -Compress";

const defaultExec = (file, args) => new Promise((res, rej) => execFile(file, args, { timeout: 15000, windowsHide: true, maxBuffer: 16 * 1024 ** 2 }, (e, out) => (e ? rej(e) : res(out))));

async function linuxProcesses(procDir) {
  const out = [];
  for (const pid of (await fs.readdir(procDir)).filter((d) => /^\d+$/.test(d))) {
    try {
      const status = await fs.readFile(path.join(procDir, pid, 'status'), 'utf8');
      const field = (k) => new RegExp(`^${k}:\\s+(\\S+)`, 'm').exec(status)?.[1];
      const stat = await fs.readFile(path.join(procDir, pid, 'stat'), 'utf8');
      const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];   // field 22: when this process started
      const exe = await fs.readlink(path.join(procDir, pid, 'exe')).catch(() => '');
      const name = path.basename(exe.replace(/ \(deleted\)$/, '')) || /^Name:\s+(.+)$/m.exec(status)?.[1];
      out.push({ pid: Number(pid), start, ppid: Number(field('PPid')), owner: Number(field('Uid')), name, bytes: Number(field('VmRSS') ?? 0) * 1024 });
    } catch { /* it exited while being read */ }
  }
  return out;
}

/** ps output: pid ppid uid rss(KB) start-time(five words) full-path. A process inside an .app bundle is grouped under the outermost app's name. */
export function parsePs(text) {
  return String(text).split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.+?)\s*$/.exec(line);
    if (!m) return [];
    const bundle = /\/([^/]+)\.app\//.exec(m[6])?.[1];
    return [{ pid: Number(m[1]), ppid: Number(m[2]), owner: Number(m[3]), bytes: Number(m[4]) * 1024, name: bundle ?? path.posix.basename(m[6]), start: m[5].replace(/\s+/g, ' '), bundle: Boolean(bundle), system: MAC_SYSTEM_PATH.test(m[6]) }];
  });
}

export function parseWindowsProcesses(text) {
  const rows = [].concat(JSON.parse(text));
  return rows.map((r) => ({ pid: r.ProcessId, ppid: r.ParentProcessId, owner: r.SessionId, bytes: Number(r.WorkingSetSize) || 0, name: String(r.Name ?? '').replace(/\.exe$/i, ''), start: String(r.Started ?? '') }));
}

export function createApps({ platform = os.platform(), exec = defaultExec, procDir = '/proc', selfPid = process.pid, wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const processes = async () => {
    if (platform === 'linux') return linuxProcesses(procDir);
    if (platform === 'darwin') return parsePs(await exec('/usr/bin/env', ['LC_ALL=C', '/bin/ps', '-axo', 'pid=,ppid=,uid=,rss=,lstart=,comm=']));
    if (platform === 'win32') return parseWindowsProcesses(await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_LIST]));
    return [];
  };
  const identity = (p) => `${p.pid}:${p.start}`;   // a reused process id has a different start time
  const canAsk = (app) => platform === 'win32' || (platform === 'darwin' && app.bundle && !/["\\]/.test(app.name));
  const secret = crypto.randomBytes(32);
  /**
   * What the user approves: this app, as these running instances. It is made from the app's root processes (those not started
   * by another process of the same app), so helpers coming and going do not change it, but a restart or a second copy does.
   * It travels with each listed row and back with the click, so a later refresh of the list cannot change what was approved.
   */
  const ticketFor = (app) => crypto.createHmac('sha256', secret).update(JSON.stringify([app.id, [...app.roots].sort()])).digest('hex');

  /** Every app that may be offered, whatever its size. */
  async function eligible() {
    const all = await processes();
    const byPid = new Map(all.map((p) => [p.pid, p]));
    const self = byPid.get(selfPid);
    if (!self) return [];                       // without knowing where Badgr Local runs, nothing is safe to offer
    const hosts = new Set([self.name]);
    for (let p = byPid.get(self.ppid), i = 0; p && i < 32; p = byPid.get(p.ppid), i += 1) hosts.add(p.name);
    const startedByUs = (p) => { for (let c = p, i = 0; c && i < 32; c = byPid.get(c.ppid), i += 1) if (c.pid === selfPid) return true; return false; };
    const apps = new Map();
    for (const p of all) {
      if (p.pid <= 4 || p.owner !== self.owner || p.system || !p.name || !p.start) continue;
      if (hosts.has(p.name) || PROTECTED[platform]?.test(p.name) || startedByUs(p)) continue;
      const app = apps.get(p.name) ?? { id: p.name, name: p.name, bytes: 0, pids: [], identities: [], roots: [], bundle: false };
      if (byPid.get(p.ppid)?.name !== p.name) app.roots.push(identity(p));
      app.bytes += p.bytes; app.pids.push(p.pid); app.identities.push(identity(p)); app.bundle ||= Boolean(p.bundle);
      apps.set(p.name, app);
    }
    return [...apps.values()];
  }

  return {
    async list() {
      const top = (await eligible()).filter((a) => a.bytes >= MIN_APP_BYTES).sort((a, b) => b.bytes - a.bytes).slice(0, MAX_APPS);
      return top.map((a) => ({ id: a.id, name: a.name, bytes: a.bytes, processes: a.pids.length, closable: canAsk(a), ticket: ticketFor(a) }));
    },
    /**
     * Asks the app the user approved to close; `ticket` is the one listed with it. `confirm` and `stillWanted` are read
     * immediately before anything is sent. Codes: not_listed, changed, expired, manual, still_open, unverified.
     */
    async close(id, ticket, { confirm = async () => true, stillWanted = () => true } = {}) {
      const app = (await eligible()).find((a) => a.id === id);
      if (!app) return { ok: false, code: 'not_listed', message: 'That app is no longer in the list.' };
      if (ticket !== ticketFor(app)) return { ok: false, code: 'changed', message: `${app.name} has changed since it was listed, so nothing was closed. Check the list and try again.` };
      if (!canAsk(app)) return { ok: false, code: 'manual', message: `Badgr cannot ask ${app.name} to close safely. Close it yourself so you can save your work.` };
      if (!(await confirm()) || !stillWanted()) return { ok: false, code: 'expired', message: 'Memory is no longer low, so nothing was closed.' };
      const targets = app.pids;
      const wanted = new Set(app.identities);
      try {
        if (platform === 'win32') await exec('taskkill.exe', targets.flatMap((p) => ['/PID', String(p)]));   // no /F: windows are asked to close
        else await exec('/usr/bin/osascript', ['-e', `tell application "${app.name}" to quit`]);
      } catch { /* the check below says whether it closed */ }
      let left = null;
      for (let i = 0; i < 5; i += 1) {
        await wait(1000);
        try {
          const all = await processes();
          if (!all.some((p) => p.pid === selfPid)) continue;   // a listing without this process cannot be trusted
          left = all.filter((p) => wanted.has(identity(p))).length;
        } catch { left = null; }
        if (left === 0) return { ok: true, message: `${app.name} closed.` };
      }
      return left === null
        ? { ok: false, code: 'unverified', message: `Badgr could not check whether ${app.name} closed.` }
        : { ok: false, code: 'still_open', message: `${app.name} is still open. It may be asking you to save. Badgr never forces an app to close.` };
    },
  };
}
