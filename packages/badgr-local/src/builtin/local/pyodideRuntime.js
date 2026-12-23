/**
 * The portable Python runtime (Pyodide, Python in WebAssembly) used for the coding check where the native Linux sandbox does
 * not exist. It is not bundled: it is downloaded once, only after the person approves, from a pinned address, and every file is
 * checked against a pinned SHA-256 and size before it is kept, and checked again (by SHA-256) before every use. The folder is built aside and renamed into place, so a failed or
 * interrupted download never leaves a half-installed runtime that could be used.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const PYODIDE_VERSION = '314.0.8';
const BASE_URL = `https://cdn.jsdelivr.net/npm/pyodide@${PYODIDE_VERSION}/`;
export const RUNTIME_FILES = Object.freeze([
  { name: 'pyodide.mjs', bytes: 17758, sha256: '1bb8cc14f9405aaa7cd4e00c12edd0a8539de9cc026618d6ee5a9663f367dc70' },
  { name: 'pyodide.asm.mjs', bytes: 1250259, sha256: '22514b8be6980e28a02c8b1d6387ce8dfe666fc4edf8d547cff5dce29ff4d972' },
  { name: 'pyodide.asm.wasm', bytes: 9597892, sha256: 'e14d49ceca9b4a0e274ea918f3a898de2d3880b6e5573a6cfe1a2267ecc70329' },
  { name: 'python_stdlib.zip', bytes: 2545550, sha256: '2bd3394a145bfbbe5bbc9d9d6ab9136abbb986c6fef6c142b3a2962227aa5c28' },
  { name: 'pyodide-lock.json', bytes: 119077, sha256: '5dc2fc119108bc148c7457dc86e7675b5c87e1cafd420b9c34c1eaef7b36c010' },
]);
export const RUNTIME_BYTES = RUNTIME_FILES.reduce((s, f) => s + f.bytes, 0);

export class RuntimeDownloadError extends Error {
  constructor(message) { super(message); this.code = 'runtime_download_failed'; }
}

export function createPyodideRuntime({ dir, fetchImpl = globalThis.fetch, timeoutMs = 180000, files = RUNTIME_FILES }) {   // files: tests only (small fake files with their own checksums)
  const home = path.join(dir, 'pyodide');
  const target = path.join(home, PYODIDE_VERSION);
  let inflight = null;

  const hashFile = (file) => new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
  // A file's SHA-256 is recomputed whenever its size, modified time, change time (which a file's owner cannot set back) or inode
  // differ from the last time it matched, so an edited file of the same size is found, and an unchanged one is not re-read.
  const good = new Map();
  const stamp = (st) => `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}`;

  /** The runtime folder when every file is present and matches its pinned SHA-256, otherwise null. */
  async function verified() {
    try {
      for (const f of files) {
        const file = path.join(target, f.name);
        const st = fs.statSync(file);
        if (st.size !== f.bytes) return null;
        if (good.get(f.name) === stamp(st)) continue;
        if (await hashFile(file) !== f.sha256) { good.delete(f.name); return null; }
        const after = fs.statSync(file);
        if (stamp(after) !== stamp(st)) return null;   // changed while it was being read
        good.set(f.name, stamp(after));
      }
      return target;
    } catch { return null; }
  }

  async function download() {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    const work = fs.mkdtempSync(path.join(home, '.download-'));
    try {
      for (const f of files) {
        let res;
        try { res = await fetchImpl(BASE_URL + f.name, { signal: AbortSignal.timeout(timeoutMs) }); } catch { throw new RuntimeDownloadError('The Python runtime could not be downloaded. Check the internet connection and try again.'); }
        if (!res.ok) throw new RuntimeDownloadError(`The Python runtime could not be downloaded (the server answered ${res.status}).`);
        let body;
        try { body = Buffer.from(await res.arrayBuffer()); } catch { throw new RuntimeDownloadError('The Python runtime download was interrupted. Try again.'); }
        if (body.length !== f.bytes || crypto.createHash('sha256').update(body).digest('hex') !== f.sha256) throw new RuntimeDownloadError(`The downloaded file ${f.name} did not match the expected checksum, so it was not kept.`);
        fs.writeFileSync(path.join(work, f.name), body, { mode: 0o600 });
      }
      fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(work, target);
      return target;
    } catch (e) {
      fs.rmSync(work, { recursive: true, force: true });
      throw e;
    }
  }

  /** Downloads and keeps the runtime (once at a time). Only call after the person approved. Resolves to the runtime folder. */
  const install = async () => (await verified()) ?? (inflight ??= download().finally(() => { inflight = null; }));

  return { verified, install, bytes: RUNTIME_BYTES };
}
