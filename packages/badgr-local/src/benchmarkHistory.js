/**
 * Every benchmark run on this computer, newest last, so a later run never erases an earlier one. A run is written again as it
 * progresses (same start time), so an interrupted run is kept with what it had measured.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const MAX_RUNS = 50;
const fileIn = (dir) => path.join(dir, 'benchmark-history.json');

const read = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };

export function readHistory(dir) {
  try { const data = read(fileIn(dir)); return Array.isArray(data?.runs) ? data.runs : []; } catch { return []; }
}

export function recordRun(dir, run) {
  const file = fileIn(dir);
  let runs;
  try { runs = read(file)?.runs ?? []; } catch { fs.renameSync(file, `${file}.unreadable`); runs = []; }   // kept, never overwritten
  runs = [...runs.filter((r) => r.testedAt !== run.testedAt), run].slice(-MAX_RUNS);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, runs }), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
