import { existsSync, statSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { CONFIG_DIR, CONFIG_FILE } from './config.js';

/**
 * Repo resolution for `badgr launch "<task>"` (bare-task form, spec §28):
 *
 *   1. Explicit --repo <path-or-url>
 *   2. Current local git repo (walk up from cwd looking for a `.git` dir)
 *   3. The active/last-remembered Badgr launch repo (persisted in the same
 *      `~/.badgr/config.json` store `config.js`/`credentials.js` already use
 *      — no second store).
 *   4. Otherwise unresolved (caller must ask for --repo).
 *
 * A remote URL (https://... or git@...) is never walked as a local git
 * root and is never treated as a candidate for setup-evidence file reads
 * done directly off disk — callers should treat `isRemote` accordingly.
 */

export function isRemoteRepoRef(ref) {
  if (!ref) return false;
  return /^https?:\/\//i.test(ref) || ref.startsWith('git@');
}

/** Walk up from `startDir` looking for a `.git` entry. Returns the repo root
 * path, or null if none is found before the filesystem root. */
export function findGitRoot(startDir) {
  let dir = resolve(startDir);
  // Bound the walk — a real filesystem root is reached in well under this
  // many hops; this just guards against a pathological loop.
  for (let i = 0; i < 64; i += 1) {
    const gitPath = join(dir, '.git');
    if (existsSync(gitPath)) {
      try {
        // `.git` is usually a directory, but a worktree/submodule checkout
        // uses a `.git` *file* pointing at the real gitdir — either counts.
        statSync(gitPath);
        return dir;
      } catch {
        // fall through to parent walk
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

function readLaunchMemory() {
  if (!existsSync(CONFIG_FILE)) return {};
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
    return parsed?.launch || {};
  } catch {
    return {};
  }
}

/** Returns { path, source, isRemote }.
 *  source is one of 'explicit' | 'git-root' | 'remembered' | null. */
export function resolveLaunchRepo({ explicitRepo, cwd = process.cwd() } = {}) {
  if (explicitRepo) {
    return { path: explicitRepo, source: 'explicit', isRemote: isRemoteRepoRef(explicitRepo) };
  }
  const gitRoot = findGitRoot(cwd);
  if (gitRoot) {
    return { path: gitRoot, source: 'git-root', isRemote: false };
  }
  const remembered = readLaunchMemory().lastRepo;
  if (remembered) {
    return { path: remembered, source: 'remembered', isRemote: isRemoteRepoRef(remembered) };
  }
  return { path: null, source: null, isRemote: false };
}

/** Best-effort, non-blocking: remember a repo path/URL for the next launch
 * with no explicit --repo and no current git repo. Never throws — a
 * failure to persist memory should never fail the launch itself. */
export function rememberLaunchRepo(repoPath) {
  if (!repoPath) return;
  try {
    let existing = {};
    if (existsSync(CONFIG_FILE)) {
      try { existing = JSON.parse(readFileSync(CONFIG_FILE, 'utf8')); } catch { existing = {}; }
    }
    const merged = { ...existing, launch: { ...(existing.launch || {}), lastRepo: repoPath } };
    mkdirSync(CONFIG_DIR, { recursive: true });
    writeFileSync(CONFIG_FILE, JSON.stringify(merged, null, 2));
  } catch {
    // best-effort memory only — never blocks a launch
  }
}
