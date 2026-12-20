import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LOCAL_SKILLS } from '../../src/builtin/local/skills.js';

/** The grants file of an existing install whose user switched every local skill off themselves. */
export const NO_LOCAL_SKILLS = JSON.stringify(Object.fromEntries(LOCAL_SKILLS.map((c) => [c.id, { permissions: [], declined: true }])));

/** A new config folder where no capability has been switched on yet (a brand-new install would switch the built-in web skills on by default). */
export function emptyGrantsDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  // An existing install whose user switched every local skill off: tests that are about other things start from "nothing local is on".
  fs.writeFileSync(path.join(dir, 'capabilities.json'), NO_LOCAL_SKILLS);
  return dir;
}
