import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'node:url';

/**
 * Everything Connect touches in the outside world, in one injectable object so
 * tests never run launchctl, compilers or system tools.
 */
export function makeContext(overrides = {}) {
  const home = overrides.home || os.homedir();
  const dir = overrides.dir || process.env.BADGR_CONNECT_DIR || path.join(home, '.badgr', 'connect');
  return {
    fs,
    os,
    home,
    dir,
    platform: os.platform(),
    uid: typeof process.getuid === 'function' ? process.getuid() : 0,
    exec(file, args, opts = {}) {
      return execFileSync(file, args, { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    },
    nativeDir: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'native', 'macos'),
    now: () => Date.now(),
    ...overrides,
  };
}

/** Run a command and return stdout, or null when it is missing or fails. Never guesses. */
export function tryExec(ctx, file, args, opts) {
  try {
    return ctx.exec(file, args, opts);
  } catch {
    return null;
  }
}
