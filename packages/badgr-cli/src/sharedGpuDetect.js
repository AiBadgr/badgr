// Cross-vendor GPU detection lives once, in badgr-local/src/gpuDetect.js (bundled inside this package). The nvidia-smi and rocm-smi
// probes in gpuDoctor/gpuInfo.js decide what a GPU worker can use; this only names every adapter that is in the computer.
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// The badgr-local bundled with this CLI, or this repository's packages folder when run from a checkout. Null when neither loads:
// this only names GPUs, so it must never stop the CLI from starting.
async function loadDetector() {
  try {
    let file;
    try { file = pathToFileURL(createRequire(import.meta.url).resolve('badgr-local/src/gpuDetect.js')); } catch { file = new URL('../../badgr-local/src/gpuDetect.js', import.meta.url); }
    return await import(file.href);
  } catch { return null; }
}

const owner = await loadDetector();
export const macDisplays = (profile) => owner?.macDisplays(profile) ?? [];

const exec = (file, args, { timeout = 4000 } = {}) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
});

/** Every GPU in this computer, any vendor. Empty when it cannot be read. */
export async function listAdapters(platform) {
  return owner ? owner.detectAdapters({ platform, exec }).catch(() => []) : [];
}
