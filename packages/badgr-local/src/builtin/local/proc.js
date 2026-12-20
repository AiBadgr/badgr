/**
 * Offline programs a skill may run (PDF text, text recognition, speech). A fixed list of program names, found on PATH; arguments are
 * passed as a list (never through a shell), with a small environment, a time limit and a cap on what they print.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PROGRAMS = {
  pdftotext: ['pdftotext'], pdftoppm: ['pdftoppm'], tesseract: ['tesseract'], ffmpeg: ['ffmpeg'],
  whisper: ['whisper-cli', 'whisper-cpp', 'whisper'], piper: ['piper'], espeak: ['espeak-ng', 'espeak'], say: ['say'],
};

export function createProc({ pathDirs = null, whisperModel = () => null, piperVoice = () => null } = {}) {
  const dirs = () => pathDirs ?? (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const cache = new Map();
  function find(name) {
    const names = PROGRAMS[name];
    if (!names) return null;
    for (const d of dirs()) for (const n of names) { const f = path.join(d, n); try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) return f; } catch { /* next */ } }
    return null;
  }
  const have = (name) => { if (!cache.has(name)) cache.set(name, find(name)); return cache.get(name); };

  /** Runs a found program. Returns {code, stdout: Buffer, stderr: string, timedOut}. Never throws. */
  function run(name, args, { timeoutMs = 60000, maxBytes = 4 * 1024 * 1024, cwd = os.tmpdir(), input } = {}) {
    const exe = have(name);
    if (!exe) return Promise.resolve({ code: null, stdout: Buffer.alloc(0), stderr: 'not installed', timedOut: false, missing: true });
    return new Promise((resolve) => {
      const chunks = []; let size = 0; let err = ''; let timedOut = false;
      const child = spawn(exe, args, { cwd, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: os.tmpdir(), LANG: 'C.UTF-8' }, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], shell: false });
      if (input !== undefined) { child.stdin.on('error', () => {}); child.stdin.end(input); }
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
      child.stdout.on('data', (b) => { size += b.length; if (size <= maxBytes) chunks.push(b); else child.kill('SIGKILL'); });
      child.stderr.on('data', (b) => { if (err.length < 4000) err += b.toString('utf8'); });
      child.on('error', () => { clearTimeout(timer); resolve({ code: null, stdout: Buffer.alloc(0), stderr: 'could not start', timedOut: false, missing: true }); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout: Buffer.concat(chunks), stderr: err, timedOut }); });
    });
  }

  /** A fresh private folder for a program's temporary files. */
  const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-proc-'));
  return { find: have, run, temp, whisperModel, piperVoice };
}
