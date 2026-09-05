/**
 * workload.yml parsing/validation for `badgr batch`.
 *
 * Deliberately generic — not robotics-specific. Physical-AI is just one
 * workload that happens to use this schema, not a special case of it.
 *
 * Schema:
 *   name: <string>                    required
 *   image: <string>                   required
 *   command: [<string>, ...]          required
 *   inputs: ["<local>:<container abs path>", ...]   optional
 *   outputs: ["<container abs path>", ...]          optional
 *   env: {KEY: value}                 optional
 *   max_cost: <number>                required
 *   max_runtime_minutes: <number>     required
 *   success_metric:                   optional
 *     file: <container abs path>
 *     key: <string>
 *     higher_is_better: <bool>
 */
import { readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import yaml from 'js-yaml';

export class WorkloadSpecError extends Error {}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

/**
 * Parse a single "local:containerPath" inputs entry. containerPath must be
 * an absolute path (workload.yml is container-path-oriented for inputs);
 * splitting on the *last* colon so Windows-style local paths with a drive
 * letter don't break parsing.
 */
export function parseInputEntry(entry) {
  const idx = entry.lastIndexOf(':');
  if (idx <= 0 || idx === entry.length - 1) {
    throw new WorkloadSpecError(`inputs entry must be "<local path>:<container path>": ${entry}`);
  }
  const localPath = entry.slice(0, idx);
  const containerPath = entry.slice(idx + 1);
  if (!containerPath.startsWith('/')) {
    throw new WorkloadSpecError(`inputs entry's container path must be absolute: ${entry}`);
  }
  return { localPath, containerPath };
}

export function validateWorkloadSpec(raw) {
  const errors = [];
  if (!isNonEmptyString(raw?.name)) errors.push('name is required');
  if (!isNonEmptyString(raw?.image)) errors.push('image is required');
  if (!Array.isArray(raw?.command) || raw.command.length === 0) errors.push('command is required and must be a non-empty list');
  if (raw?.max_cost == null || typeof raw.max_cost !== 'number' || raw.max_cost <= 0) errors.push('max_cost is required and must be a positive number');
  if (raw?.max_runtime_minutes == null || typeof raw.max_runtime_minutes !== 'number' || raw.max_runtime_minutes <= 0) errors.push('max_runtime_minutes is required and must be a positive number');

  if (raw?.inputs !== undefined) {
    if (!Array.isArray(raw.inputs)) {
      errors.push('inputs must be a list');
    } else {
      for (const entry of raw.inputs) {
        try { parseInputEntry(entry); } catch (err) { errors.push(err.message); }
      }
    }
  }
  if (raw?.outputs !== undefined) {
    if (!Array.isArray(raw.outputs) || raw.outputs.some(p => typeof p !== 'string' || !p.startsWith('/'))) {
      errors.push('outputs must be a list of absolute container paths');
    }
  }
  if (raw?.success_metric !== undefined) {
    const sm = raw.success_metric;
    if (!sm || !isNonEmptyString(sm.file) || !sm.file.startsWith('/')) errors.push('success_metric.file must be an absolute container path');
    if (!isNonEmptyString(sm?.key)) errors.push('success_metric.key is required when success_metric is set');
    if (sm?.higher_is_better !== undefined && typeof sm.higher_is_better !== 'boolean') errors.push('success_metric.higher_is_better must be a boolean');
  }
  return errors;
}

/**
 * Load and validate a workload.yml file. Returns a normalized spec object.
 * Throws WorkloadSpecError with all validation problems on failure.
 */
export function parseWorkloadYaml(path) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    throw new WorkloadSpecError(`Could not read ${path}: ${err.message}`);
  }
  let doc;
  try {
    doc = yaml.load(raw);
  } catch (err) {
    throw new WorkloadSpecError(`Invalid YAML in ${path}: ${err.message}`);
  }
  const errors = validateWorkloadSpec(doc);
  if (errors.length > 0) {
    throw new WorkloadSpecError(`Invalid workload.yml:\n${errors.map(e => `  - ${e}`).join('\n')}`);
  }

  const baseDir = dirname(resolve(path));
  const inputs = (doc.inputs ?? []).map(entry => {
    const { localPath, containerPath } = parseInputEntry(entry);
    return { localPath: resolve(baseDir, localPath), containerPath };
  });

  return {
    name: doc.name,
    image: doc.image,
    command: doc.command,
    inputs,
    outputs: doc.outputs ?? [],
    env: doc.env ?? {},
    maxCost: doc.max_cost,
    maxRuntimeMinutes: doc.max_runtime_minutes,
    successMetric: doc.success_metric
      ? {
          file: doc.success_metric.file,
          key: doc.success_metric.key,
          higherIsBetter: doc.success_metric.higher_is_better ?? true,
        }
      : null,
  };
}
