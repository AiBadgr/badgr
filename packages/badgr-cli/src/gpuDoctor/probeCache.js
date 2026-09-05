import fs from 'fs';
import os from 'os';
import path from 'path';

// Short-lived, best-effort cache for the expensive nvidia-smi / python-torch
// probes so repeated `badgr doctor` runs (e.g. while iterating on a fix)
// don't re-pay a multi-second `python -c "import torch"` cost every time.
// Never required for correctness: any read/write failure degrades silently
// to "just run the probe again".

const DEFAULT_CACHE_PATH = path.join(os.tmpdir(), 'badgr-doctor-probe-cache.json');
const DEFAULT_TTL_MS = 10_000;

export function readProbeCache(key, { ttlMs = DEFAULT_TTL_MS, cachePath = DEFAULT_CACHE_PATH, fsImpl = fs } = {}) {
  try {
    const store = JSON.parse(fsImpl.readFileSync(cachePath, 'utf8'));
    const entry = store[key];
    if (entry && Date.now() - entry.ts < ttlMs) return entry.value;
  } catch {
    // no cache file yet, corrupt contents, or unreadable — treat as a miss
  }
  return undefined;
}

export function writeProbeCache(key, value, { cachePath = DEFAULT_CACHE_PATH, fsImpl = fs } = {}) {
  let store = {};
  try {
    store = JSON.parse(fsImpl.readFileSync(cachePath, 'utf8'));
  } catch {
    // start a fresh store
  }
  store[key] = { ts: Date.now(), value };
  try {
    fsImpl.writeFileSync(cachePath, JSON.stringify(store));
  } catch {
    // best-effort — a failed cache write must never break a diagnosis
  }
}
