/**
 * Deployment spec: the single document that describes what `gpu up` should provision.
 * Mirrors the backend's own deployment-dispatch concepts (gpu_type, region, workload type).
 */

export const WORKLOAD_TYPES = ['endpoint', 'job'];
export const CPU_SIZES = ['small', 'medium', 'large'];
export const REGIONS = ['US', 'EU', 'AU'];

// Phase 1 VM class catalogue for `badgr launch <workload>` — deterministic,
// not a dynamic autosizing model. vcpu/ramGb are the stable Badgr-facing
// numbers shown in the pre-launch plan; the exact provider SKU behind each
// class (BADGR_CPU_FLAVOR_<SIZE>) can change without these changing.
export const VM_CLASSES = {
  small:   { vcpu: 2, ramGb: 4, label: 'general coding jobs' },
  medium:  { vcpu: 4, ramGb: 8, label: 'larger repositories and test suites' },
  browser: { vcpu: 4, ramGb: 8, label: 'Chromium and Playwright workloads' },
};

export const LAUNCH_VM_SIZES = Object.keys(VM_CLASSES);

// Deterministic workload → VM class table (Phase 1 rule, not autosizing):
// playwright gets the browser class; every other agent/explicit launch
// gets small. `--size` always overrides this default.
export function vmClassForWorkload(workloadName) {
  return workloadName === 'playwright' ? 'browser' : 'small';
}

// Match canonical GPU IDs used in the backend's own GPU_ALIASES
export const GPU_TYPE_MAP = {
  'rtx-4090': 'RTX_4090',  'rtx4090': 'RTX_4090',  '4090': 'RTX_4090',
  'rtx-3090': 'RTX_3090',  'rtx3090': 'RTX_3090',  '3090': 'RTX_3090',
  'rtx-4080': 'RTX_4080',  'rtx4080': 'RTX_4080',  '4080': 'RTX_4080',
  'rtx-3080': 'RTX_3080',  'rtx3080': 'RTX_3080',  '3080': 'RTX_3080',
  'a6000': 'A6000',
  'h100': 'H100',
  'a100': 'A100',           'a100-80gb': 'A100',    'a100-40gb': 'A100',
  'l40s': 'L40S',
};

export function normalizeCompute(input) {
  const value = String(input || 'gpu').toLowerCase();
  return value === 'cpu' ? 'cpu' : 'gpu';
}

export function selectCpuSize({ agent = null, task = '' } = {}) {
  const text = `${agent || ''} ${task || ''}`.toLowerCase();
  if (/monorepo|large|full repo|e2e|playwright/.test(text)) return 'large';
  if (/test|refactor|build|typecheck/.test(text)) return 'medium';
  return 'small';
}

export function normalizeGpuType(input) {
  if (!input) return 'RTX_4090';
  const lower = input.toLowerCase().replace(/[_\s]/g, '-');
  return GPU_TYPE_MAP[lower] ?? input.toUpperCase().replace(/-/g, '_');
}

export function parseFlags(args) {
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = args[i + 1];
    if (next && !next.startsWith('--')) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

export function parseSpec(args) {
  const flags = parseFlags(args);
  const hasModel = Boolean(flags.model);
  const hasImage = Boolean(flags.image);

  // --endpoint / --job shorthands for --type endpoint|job
  let type = flags.type
    ?? (flags.endpoint ? 'endpoint' : null)
    ?? (flags.job      ? 'job'      : null)
    ?? (hasImage ? 'job' : 'endpoint');

  const compute = normalizeCompute(flags.compute);

  return {
    type,
    compute,
    model:    flags.model ?? (type === 'endpoint' ? 'meta-llama/Llama-3.1-8B-Instruct' : null),
    image:    flags.image ?? (type === 'job' ? 'vllm/vllm-openai:latest' : null),
    gpu:      compute === 'cpu' ? 'CPU' : normalizeGpuType(flags.gpu),
    cpuSize:  compute === 'cpu' ? selectCpuSize({ agent: flags.agent, task: flags.task }) : null,
    count:    Math.max(1, parseInt(flags.count ?? '1', 10)),
    region:   (flags.region ?? 'US').toUpperCase(),
    maxPrice: flags['max-price'] ? parseFloat(flags['max-price']) : null,
    name:     flags.name ?? null,
    dryRun:   flags['dry-run'] === true || flags['dry-run'] === 'true',
  };
}

export function validateSpec(spec) {
  const errors = [];
  if (!WORKLOAD_TYPES.includes(spec.type)) {
    errors.push(`Invalid --type "${spec.type}". Must be: ${WORKLOAD_TYPES.join(', ')}`);
  }
  if (isNaN(spec.count) || spec.count < 1 || spec.count > 8) {
    errors.push('--count must be 1–8');
  }
  if (!REGIONS.includes(spec.region)) {
    errors.push(`Invalid --region "${spec.region}". Must be: ${REGIONS.join(', ')}`);
  }
  return errors;
}

/**
 * Parse a size like "64GB", "64G", "65536MB", "24576" into a GB float.
 * Shared by `badgr run --memory`/`--gpu-memory` and the Slurm `#SBATCH
 * --mem` translator (src/slurm.js) — one parser, two callers, so "64GB"
 * means the same 64 either way.
 * @param {string|number} raw
 * @param {{ bareUnit?: 'K'|'M'|'G'|'T' }} [opts] - unit assumed when no
 *   suffix is given. CLI flags default to GB ("64" -> 64GB); Slurm's own
 *   convention for a bare --mem value is MB, so its caller overrides this.
 * @returns {number|null} GB, or null if unparseable.
 */
export function parseGbSize(raw, { bareUnit = 'G' } = {}) {
  if (raw == null) return null;
  const m = /^(\d+(?:\.\d+)?)\s*([KMGT]?)B?$/i.exec(String(raw).trim());
  if (!m) return null;
  const value = parseFloat(m[1]);
  const unit = (m[2] || bareUnit).toUpperCase();
  const multiplierRelativeToGb = { K: 1 / 1024 / 1024, M: 1 / 1024, G: 1, T: 1024 };
  return value * multiplierRelativeToGb[unit];
}

export function specLines(spec) {
  return [
    `type:    ${spec.type}`,
    spec.model ? `model:   ${spec.model}` : null,
    spec.image ? `image:   ${spec.image}` : null,
    spec.compute === 'cpu' ? `compute: cpu (${spec.cpuSize})` : `gpu:     ${spec.gpu} × ${spec.count}`,
    `region:  ${spec.region}`,
    spec.maxPrice != null ? `max:     $${spec.maxPrice.toFixed(2)}/GPU-hr` : null,
    spec.name ? `name:    ${spec.name}` : null,
  ].filter(Boolean);
}
