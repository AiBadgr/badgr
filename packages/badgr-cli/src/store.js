/**
 * Local deployment state — persisted to ~/.badgr/deployments.json.
 *
 * Tracks what `gpu up` has provisioned so `gpu down/status/logs/receipts`
 * have something to work with before a backend deployments API exists.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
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

export function saveStore(store, storeFile = STORE_FILE) {
  mkdirSync(dirname(storeFile), { recursive: true });
  writeFileSync(storeFile, JSON.stringify(store, null, 2));
}

export function addDeployment(dep, storeFile = STORE_FILE) {
  const store = loadStore(storeFile);
  store.deployments.push(dep);
  saveStore(store, storeFile);
  return dep;
}

export function updateDeployment(idOrName, updates, storeFile = STORE_FILE) {
  const store = loadStore(storeFile);
  const idx = store.deployments.findIndex(
    d => d.id === idOrName || d.name === idOrName
  );
  if (idx === -1) return null;
  store.deployments[idx] = { ...store.deployments[idx], ...updates };
  saveStore(store, storeFile);
  return store.deployments[idx];
}

export function removeDeployment(idOrName, storeFile = STORE_FILE) {
  const store = loadStore(storeFile);
  const idx = store.deployments.findIndex(
    d => d.id === idOrName || d.name === idOrName
  );
  if (idx === -1) return null;
  const [removed] = store.deployments.splice(idx, 1);
  saveStore(store, storeFile);
  return removed;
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
  const store = loadStore(storeFile);
  store.receipts.unshift(receipt); // newest first
  if (store.receipts.length > 200) store.receipts.length = 200; // cap
  saveStore(store, storeFile);
  return receipt;
}

export function updateReceipt(receiptId, updates, storeFile = STORE_FILE) {
  const store = loadStore(storeFile);
  const idx = store.receipts.findIndex(r => r.receiptId === receiptId);
  if (idx === -1) return null;
  store.receipts[idx] = { ...store.receipts[idx], ...updates };
  saveStore(store, storeFile);
  return store.receipts[idx];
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
