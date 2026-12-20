import { execFileSync } from 'node:child_process';

/** Best-effort open of a local address in the default browser. argv array, no shell; never throws (the address is also printed). */
export function openUrl(url, platform = process.platform) {
  try {
    if (platform === 'darwin') execFileSync('open', [url]);
    else if (platform === 'win32') execFileSync('cmd', ['/c', 'start', '', url]);
    else execFileSync('xdg-open', [url]);
  } catch { /* the caller prints the address */ }
}
