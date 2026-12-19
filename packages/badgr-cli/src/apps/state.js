/**
 * Badgr Apps: minimal deployment metadata, saved to ~/.badgr/apps.json (owner-only file).
 *
 * Holds ids, state, URLs and a hash of the owning account. Never holds credentials: generated secrets live in a
 * separate owner-only file per local app, and cloud endpoint keys stay with the existing deployment store.
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { createHash, randomBytes } from 'crypto';
import { CONFIG_DIR } from '../config.js';
import { saveStore, withStoreLock } from '../store.js';
import { AppsError } from './plan.js';

export const APPS_FILE = join(CONFIG_DIR, 'apps.json');
export const APPS_DIR = join(CONFIG_DIR, 'apps');

// A record in these states blocks a second identical deployment (duplicate-request protection).
const BLOCKING = new Set(['deploying', 'running', 'stopped']);

export function newLocalId() {
  return `app-${randomBytes(4).toString('hex')}`;
}

export function ownerOf(apiKey) {
  return apiKey ? createHash('sha256').update(apiKey).digest('hex').slice(0, 16) : null;
}

export function loadApps(file = APPS_FILE) {
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(parsed.apps) ? parsed.apps : [];
  } catch {
    return [];
  }
}

function mutate(file, fn) {
  return withStoreLock(file, () => {
    const apps = loadApps(file);
    const result = fn(apps);
    saveStore({ version: 1, apps }, file);
    return result;
  });
}

/** Atomically add a record, refusing when an equivalent deployment is already active. */
export function claimApp(record, file = APPS_FILE, { ignoreModel = false } = {}) {
  return mutate(file, (apps) => {
    const twin = apps.find((a) =>
      a.app === record.app && a.target === record.target && (ignoreModel || (a.model ?? null) === (record.model ?? null)) && BLOCKING.has(a.state),
    );
    if (twin) {
      const hint = twin.state === 'stopped' ? `Start it with: badgr apps start ${twin.id}` : `Use it, or remove it first with: badgr apps down ${twin.id}`;
      throw new AppsError('DUPLICATE', `${record.app} is already deployed on ${record.target} as ${twin.id} (${twin.state}). ${hint}`);
    }
    apps.push(record);
    return record;
  });
}

export function updateApp(id, updates, file = APPS_FILE) {
  return mutate(file, (apps) => {
    const idx = apps.findIndex((a) => a.id === id);
    if (idx === -1) return null;
    apps[idx] = { ...apps[idx], ...updates };
    return apps[idx];
  });
}

export function removeApp(id, file = APPS_FILE) {
  return mutate(file, (apps) => {
    const idx = apps.findIndex((a) => a.id === id);
    if (idx === -1) return false;
    apps.splice(idx, 1);
    return true;
  });
}

export function findApp(id, file = APPS_FILE) {
  return loadApps(file).find((a) => a.id === id) ?? null;
}
