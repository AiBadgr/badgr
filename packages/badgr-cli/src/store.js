/**
 * Local deployment state — persisted to ~/.badgr/deployments.json.
 *
 * Tracks what `gpu up` has provisioned so `gpu down/status/logs/receipts`
 * have something to work with before a backend deployments API exists.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, rmSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { CONFIG_DIR } from './config.js';
import { randomUUID } from 'crypto';

export const STORE_FILE = join(CONFIG_DIR, 'deployments.json');

export function generateDeploymentId() {
  return `dep-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
}

export function generateReceiptId() {
  return `rcpt-${randomUUID().replace(/-/g, '').slice(0, 10)}`;
}

export function loadStore(storeFile = STORE_FILE) {
  if (!existsSync(storeFile)) return { deployments: [], receipts: [] };
  try {
    const parsed = JSON.parse(readFileSync(storeFile, 'utf8'));
    return {
      deployments: parsed.deployments ?? [],
      receipts: parsed.receipts ?? [],
    };
  } catch {
    return { deployments: [], receipts: [] };
  }
}

// Concurrent CLI processes (several `badgr run --detach` at once) all read-modify-write this one file.
// Without a lock the last writer silently drops the others' records, and a reader that catches a
// half-written file sees it as empty and then saves that emptiness back. So writes are atomic
// (temp file + rename) and every read-modify-write holds a lock directory.
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 15_000;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function withStoreLock(storeFile, fn) {
  const lockDir = `${storeFile}.lock`;
  mkdirSync(dirname(storeFile), { recursive: true });
  const started = Date.now();
  for (;;) {
    try {
      mkdirSync(lockDir);
      break;
    } catch (err) {
      // Windows reports EPERM or EACCES, not EEXIST, while another process is deleting the lock folder, so those mean "busy, try again" there.
      const busy = err.code === 'EEXIST' || (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EACCES'));
      if (!busy) throw err;
      try {
        if (Date.now() - statSync(lockDir).mtimeMs > LOCK_STALE_MS) { rmSync(lockDir, { recursive: true, force: true }); continue; }
      } catch { continue; }
      if (Date.now() - started > LOCK_WAIT_MS) throw new Error(`Timed out waiting for the local state lock (${lockDir})`);
      sleepSync(15 + Math.floor(Math.random() * 25));
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

export function saveStore(store, storeFile = STORE_FILE) {
  mkdirSync(dirname(storeFile), { recursive: true });
  const tmp = `${storeFile}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  // Owner-only: the store can hold a saved endpoint key (see `badgr key`).
  writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
  renameSync(tmp, storeFile);
}

function mutateStore(storeFile, mutate) {
  return withStoreLock(storeFile, () => {
    const store = loadStore(storeFile);
    const result = mutate(store);
    if (result?.skipSave) return result.value;
    saveStore(store, storeFile);
    return result?.value;
  });
}

export function addDeployment(dep, storeFile = STORE_FILE) {
  mutateStore(storeFile, (store) => { store.deployments.push(dep); });
  return dep;
}

export function updateDeployment(idOrName, updates, storeFile = STORE_FILE) {
  return mutateStore(storeFile, (store) => {
    const idx = store.deployments.findIndex(d => d.id === idOrName || d.name === idOrName);
    if (idx === -1) return { skipSave: true, value: null };
    store.deployments[idx] = { ...store.deployments[idx], ...updates };
    return { value: store.deployments[idx] };
  });
}

export function removeDeployment(idOrName, storeFile = STORE_FILE) {
  return mutateStore(storeFile, (store) => {
    const idx = store.deployments.findIndex(d => d.id === idOrName || d.name === idOrName);
    if (idx === -1) return { skipSave: true, value: null };
    const [removed] = store.deployments.splice(idx, 1);
    return { value: removed };
  });
}

export function findDeployment(idOrName, storeFile = STORE_FILE) {
  const { deployments } = loadStore(storeFile);
  return deployments.find(d => d.id === idOrName || d.name === idOrName) ?? null;
}

export function listDeployments(storeFile = STORE_FILE) {
  return loadStore(storeFile).deployments;
}

/**
 * The "what did we actually provision" half of a receipt's compute record —
 * shared by every command that writes a receipt after a /run response
 * (badgr run, badgr sbatch, badgr batch run, badgr batch run --fan-out) so
 * the shape can't drift between them.
 */
export function selectedComputeFromDeployment(dep) {
  return {
    gpu: dep.gpu_type ?? null,
    gpuCount: dep.gpu_count ?? null,
    vcpus: dep.selected_vcpus ?? null,
    ramGb: dep.selected_ram_gb ?? null,
    vramGb: dep.selected_vram_gb ?? null,
  };
}

export function addReceipt(receipt, storeFile = STORE_FILE) {
  mutateStore(storeFile, (store) => {
    store.receipts.unshift(receipt); // newest first
    if (store.receipts.length > 200) store.receipts.length = 200; // cap
  });
  return receipt;
}

export function updateReceipt(receiptId, updates, storeFile = STORE_FILE) {
  return mutateStore(storeFile, (store) => {
    const idx = store.receipts.findIndex(r => r.receiptId === receiptId);
    if (idx === -1) return { skipSave: true, value: null };
    store.receipts[idx] = { ...store.receipts[idx], ...updates };
    return { value: store.receipts[idx] };
  });
}

export function listReceipts(limit = 20, storeFile = STORE_FILE) {
  return loadStore(storeFile).receipts.slice(0, limit);
}

// Local receipt IDs (rcpt-...) are minted client-side by job-family commands
// (badgr comfyui batch, badgr train lora, ...) and are never registered with
// the backend — they exist only to point back at the job_id that made them.
// `badgr receipts <id>` needs this lookup so it can fetch the *job's* status
// instead of hitting the backend's unrelated /v1/receipts (LLM inference
// receipt ledger), which has never heard of a locally-minted rcpt- id.
export function findReceipt(idOrJobId, storeFile = STORE_FILE) {
  const { receipts } = loadStore(storeFile);
  return receipts.find(r => r.receiptId === idOrJobId || r.job_id === idOrJobId) ?? null;
}

// ---------------------------------------------------------------------------
// Upload cache — content-hash → upload_id, so re-running the same dataset
// (e.g. `badgr train lora` reruns, iterating on a config) skips re-uploading
// unchanged files. Persisted to ~/.badgr/upload-cache.json.
// ---------------------------------------------------------------------------
export const UPLOAD_CACHE_FILE = join(CONFIG_DIR, 'upload-cache.json');

export function loadUploadCache(cacheFile = UPLOAD_CACHE_FILE) {
  if (!existsSync(cacheFile)) return {};
  try {
    return JSON.parse(readFileSync(cacheFile, 'utf8'));
  } catch {
    return {};
  }
}

export function getCachedUploadId(contentHash, cacheFile = UPLOAD_CACHE_FILE) {
  return loadUploadCache(cacheFile)[contentHash]?.uploadId ?? null;
}

export function setCachedUploadId(contentHash, uploadId, meta = {}, cacheFile = UPLOAD_CACHE_FILE) {
  const cache = loadUploadCache(cacheFile);
  cache[contentHash] = { uploadId, cachedAt: new Date().toISOString(), ...meta };
  mkdirSync(dirname(cacheFile), { recursive: true });
  writeFileSync(cacheFile, JSON.stringify(cache, null, 2));
}
