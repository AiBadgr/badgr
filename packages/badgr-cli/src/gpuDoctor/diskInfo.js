import fs from 'fs';
import os from 'os';
import path from 'path';

function round1(n) {
  return Math.round(n * 10) / 10;
}

/**
 * Read-only disk/cache probe. Never creates or deletes anything.
 */
export function detectDisk(fsImpl = fs) {
  const cachePath = process.env.HF_HOME || process.env.HUGGINGFACE_HUB_CACHE || path.join(os.homedir(), '.cache', 'huggingface');
  const result = {
    cachePath,
    cacheSource: process.env.HF_HOME ? 'HF_HOME' : process.env.HUGGINGFACE_HUB_CACHE ? 'HUGGINGFACE_HUB_CACHE' : 'default (~/.cache/huggingface)',
    cacheExists: false,
    writable: false,
    freeGb: null,
    totalGb: null,
  };

  result.cacheExists = fsImpl.existsSync(cachePath);
  const probePath = result.cacheExists ? cachePath : path.dirname(cachePath);

  try {
    const stat = fsImpl.statfsSync(probePath);
    result.freeGb = round1((stat.bavail * stat.bsize) / 1e9);
    result.totalGb = round1((stat.blocks * stat.bsize) / 1e9);
  } catch {
    // statfs unsupported on this platform — leave free/total unknown
  }

  try {
    fsImpl.accessSync(fsImpl.existsSync(probePath) ? probePath : os.tmpdir(), fs.constants.W_OK);
    result.writable = true;
  } catch {
    result.writable = false;
  }

  return result;
}
