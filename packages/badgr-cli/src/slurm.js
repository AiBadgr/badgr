/**
 * Slurm batch-script translation — `badgr sbatch job.slurm`.
 *
 * Not full Slurm compatibility. Parses the common 20% of #SBATCH directives
 * (per the workload-primitives spec: CPU, memory, GPU count, time limit,
 * job arrays, environment variables, the command line, output logs) and
 * translates them into the same normalized job shape `badgr run`/`badgr
 * batch` already submit to /run — no new execution backend, just another
 * entry point into it.
 *
 * Unrecognized #SBATCH directives are collected and surfaced as warnings
 * rather than silently dropped or hard failures — obscure scheduler
 * features are out of scope until users demand them, but users should know
 * what got ignored.
 */
import { readFileSync } from 'fs';
import { basename } from 'path';
import { parseGbSize } from './spec.js';

export class SlurmParseError extends Error {}

// Directives we understand and translate. Everything else in an #SBATCH
// line is reported as an "ignored directive" warning, not an error — Slurm
// scripts commonly carry cluster-specific flags (--partition, --qos,
// --account, --mail-user, ...) that have no meaning for a single-provider
// GPU marketplace and are safe to no-op.
const KNOWN_DIRECTIVE_RE = new RegExp(
  '^(job-name|cpus-per-task|mem|mem-per-cpu|gres|gpus|gpus-per-task|array|time|output|error|export)$',
);

// Slurm's own convention: a bare --mem value with no suffix means MB.
function parseMemToGb(raw) {
  return parseGbSize(raw, { bareUnit: 'M' });
}

function parseTimeToMinutes(raw) {
  // Slurm --time formats: "minutes", "minutes:seconds", "hours:minutes:seconds",
  // "days-hours", "days-hours:minutes", "days-hours:minutes:seconds"
  const t = raw.trim();
  let days = 0;
  let rest = t;
  if (t.includes('-')) {
    [days, rest] = t.split('-');
    days = parseInt(days, 10);
  }
  const parts = rest.split(':').map(Number);
  let h = 0, m = 0, s = 0;
  if (parts.length === 1) [m] = parts;
  else if (parts.length === 2) [m, s] = parts;
  else if (parts.length === 3) [h, m, s] = parts;
  if (parts.some(Number.isNaN)) return null;
  return days * 24 * 60 + h * 60 + m + Math.ceil(s / 60);
}

function parseArrayRange(raw) {
  // Supports "1-100", "1-100:5" (step), "1,3,5-8" (list + ranges), "1-10%4" (throttle, ignored)
  const throttleIdx = raw.indexOf('%');
  const spec = throttleIdx === -1 ? raw : raw.slice(0, throttleIdx);
  const indices = new Set();
  for (const part of spec.split(',')) {
    const stepIdx = part.indexOf(':');
    const rangePart = stepIdx === -1 ? part : part.slice(0, stepIdx);
    const step = stepIdx === -1 ? 1 : parseInt(part.slice(stepIdx + 1), 10) || 1;
    if (rangePart.includes('-')) {
      const [start, end] = rangePart.split('-').map(Number);
      if (Number.isNaN(start) || Number.isNaN(end)) continue;
      for (let i = start; i <= end; i += step) indices.add(i);
    } else {
      const n = Number(rangePart);
      if (!Number.isNaN(n)) indices.add(n);
    }
  }
  return [...indices].sort((a, b) => a - b);
}

function parseGres(raw) {
  // "gpu:2", "gpu:a100:2", "gpu:1"
  const parts = raw.split(':');
  if (parts[0] !== 'gpu') return { gpuCount: 0, gpuType: null };
  if (parts.length === 2) return { gpuCount: parseInt(parts[1], 10) || 1, gpuType: null };
  if (parts.length >= 3) return { gpuCount: parseInt(parts[2], 10) || 1, gpuType: parts[1] };
  return { gpuCount: 1, gpuType: null };
}

/**
 * Parse a Slurm batch script into a normalized job spec.
 * Throws SlurmParseError if there is no runnable command line.
 */
export function parseSlurmScript(text, { filename = 'job.slurm' } = {}) {
  const lines = text.split('\n');
  const directives = {};
  const ignoredDirectives = [];
  const exportEnv = {};
  const scriptLines = [];

  for (const line of lines) {
    const trimmed = line.trim();
    const sbatchMatch = /^#SBATCH\s+(.*)$/.exec(trimmed);
    if (sbatchMatch) {
      const body = sbatchMatch[1].trim();
      const eqMatch = /^--?([\w-]+)(?:[=\s]+(.*))?$/.exec(body);
      if (!eqMatch) continue;
      const key = eqMatch[1];
      const value = (eqMatch[2] ?? '').trim();
      if (!KNOWN_DIRECTIVE_RE.test(key)) {
        ignoredDirectives.push(body);
        continue;
      }
      directives[key] = value;
      continue;
    }
    if (trimmed.startsWith('#!') || trimmed.startsWith('#')) continue; // shebang/comment
    if (trimmed === '') continue;
    // "export KEY=VALUE" lines in the script body, in addition to --export=
    const exportMatch = /^export\s+([\w]+)=(.*)$/.exec(trimmed);
    if (exportMatch) {
      exportEnv[exportMatch[1]] = exportMatch[2].replace(/^["']|["']$/g, '');
      continue;
    }
    scriptLines.push(line);
  }

  if (scriptLines.length === 0) {
    throw new SlurmParseError(`No command found in ${filename} — a Slurm script needs at least one non-#SBATCH, non-comment line to run.`);
  }

  if (directives.export) {
    for (const kv of directives.export.split(',')) {
      const idx = kv.indexOf('=');
      if (idx > 0) exportEnv[kv.slice(0, idx).trim()] = kv.slice(idx + 1).trim();
    }
  }

  const cpus = directives['cpus-per-task'] ? parseInt(directives['cpus-per-task'], 10) : null;

  let memGb = null;
  if (directives.mem) {
    memGb = parseMemToGb(directives.mem);
  } else if (directives['mem-per-cpu'] && cpus) {
    const perCpu = parseMemToGb(directives['mem-per-cpu']);
    memGb = perCpu != null ? perCpu * cpus : null;
  }

  let gpuCount = 0;
  let gpuType = null;
  if (directives.gres) {
    ({ gpuCount, gpuType } = parseGres(directives.gres));
  } else if (directives.gpus || directives['gpus-per-task']) {
    const raw = directives.gpus ?? directives['gpus-per-task'];
    gpuCount = parseInt(raw, 10) || (raw.includes(':') ? parseInt(raw.split(':')[1], 10) : 1) || 1;
  }

  const timeMinutes = directives.time ? parseTimeToMinutes(directives.time) : null;
  const arrayIndices = directives.array ? parseArrayRange(directives.array) : [];

  return {
    name: directives['job-name'] || basename(filename).replace(/\.slurm$|\.sbatch$/i, ''),
    command: scriptLines.join('\n'),
    cpus,
    memGb,
    gpuCount,
    gpuType,
    timeMinutes,
    arrayIndices, // empty = not a job array
    env: exportEnv,
    outputPattern: directives.output || null,
    errorPattern: directives.error || null,
    ignoredDirectives,
  };
}

export function loadSlurmScript(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new SlurmParseError(`Could not read ${path}: ${err.message}`);
  }
  return parseSlurmScript(text, { filename: basename(path) });
}

/**
 * Substitute Slurm's %a (array task id) / %A (array job id) / %j (job id)
 * placeholders in --output/--error patterns, and expose SLURM_ARRAY_TASK_ID
 * the way a real Slurm runtime would for scripts that read it themselves.
 */
export function envForArrayTask(baseEnv, taskId, arrayJobId) {
  return {
    ...baseEnv,
    ...(taskId != null ? { SLURM_ARRAY_TASK_ID: String(taskId) } : {}),
    ...(arrayJobId != null ? { SLURM_ARRAY_JOB_ID: String(arrayJobId) } : {}),
  };
}
