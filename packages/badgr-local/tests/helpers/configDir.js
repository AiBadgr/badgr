import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** A new config folder where no capability has been switched on yet (a brand-new install would switch the built-in web skills on by default). */
export function emptyGrantsDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.writeFileSync(path.join(dir, 'capabilities.json'), '{}');
  return dir;
}
