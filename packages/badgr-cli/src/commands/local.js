/**
 * badgr local — the simplest entry point to Badgr Local: opens the local control panel and API with no account.
 * Thin wrapper: the bundled badgr-local bin does the work; this only finds it and hands over the arguments.
 * `badgr local serve <model>` is the same as `badgr launch <model>`'s local gateway.
 */
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

/** The badgr-local bin bundled with this CLI, or this repository's packages folder in a checkout. Null when neither exists. */
export function findBadgrLocalBin(require = createRequire(import.meta.url), exists = existsSync) {
  try { return require.resolve('badgr-local/bin/badgr-local.js'); } catch { /* not bundled: running from a checkout */ }
  const repoCopy = fileURLToPath(new URL('../../../badgr-local/bin/badgr-local.js', import.meta.url));
  return exists(repoCopy) ? repoCopy : null;
}

export async function localCommand(args, chalk, deps = {}) {
  const d = { find: findBadgrLocalBin, spawn, exit: (c) => process.exit(c), err: (l) => console.error(l), ...deps };
  const bin = d.find();
  if (!bin) {
    d.err(chalk.red('Badgr Local is not included in this install. Reinstall with: npm install -g badgr-cli'));
    return d.exit(1);
  }
  const child = d.spawn(process.execPath, [bin, ...args], { stdio: 'inherit' });
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => child.kill(sig));
  child.on('exit', (code) => d.exit(code ?? 0));
  return child;
}
