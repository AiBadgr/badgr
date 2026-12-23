// Shared conservative --max-cost default so `badgr run`/`badgr serve` never
// hard-require the flag or block on an interactive prompt. These rates are
// intentionally at the high end of real market pricing — a safety ceiling,
// not a price quote — so a computed default doesn't kill a job partway
// through because the actual provider/GPU costs more than assumed. An
// explicit --max-cost always overrides this.
export const GPU_RATE_CEILING_USD_PER_HR = {
  RTX_3080: 1.0,
  RTX_3090: 1.25,
  RTX_4090: 1.5,
  A6000: 2.0,
  L40S: 2.5,
  A100: 4.0,
  H100: 6.5,
};

// Used when the GPU tier isn't known yet (AUTO, or not resolved until the
// server ranks candidates) — a mid-tier assumption, not a guess at the
// cheapest or priciest option.
export const DEFAULT_GPU_RATE_CEILING_USD_PER_HR = 2.5;

// Mirrors `badgr launch`'s existing $2 default for CPU-only workloads.
export const CPU_DEFAULT_MAX_COST_USD = 2.0;

const SAFETY_MARGIN = 1.5;
const MIN_DEFAULT_MAX_COST_USD = 1.0;

function normalizeGpuTier(gpuTier) {
  if (!gpuTier || typeof gpuTier !== 'string') return null;
  return gpuTier.toUpperCase().replace(/[-\s]/g, '_');
}

/**
 * Computes a conservative default --max-cost when the user didn't pass one.
 * @param {object} opts
 * @param {string|null} [opts.gpuTier] - explicit --gpu value, if any (e.g. "RTX_4090", "AUTO", or unset)
 * @param {number} [opts.maxRuntimeMinutes] - the effective max-runtime in minutes (already defaulted)
 * @param {boolean} [opts.noGpu] - true for CPU-only workloads (--no-gpu / CPU launches)
 * @returns {number} a positive dollar amount, rounded up to the nearest $0.50
 */
export function computeDefaultMaxCost({ gpuTier, maxRuntimeMinutes, noGpu } = {}) {
  if (noGpu) return CPU_DEFAULT_MAX_COST_USD;

  const normalized = normalizeGpuTier(gpuTier);
  const rate = (normalized && normalized !== 'AUTO' && GPU_RATE_CEILING_USD_PER_HR[normalized]) || DEFAULT_GPU_RATE_CEILING_USD_PER_HR;
  const hours = Math.max(Number(maxRuntimeMinutes) || 60, 1) / 60;
  const raw = rate * hours * SAFETY_MARGIN;
  return Math.max(MIN_DEFAULT_MAX_COST_USD, Math.ceil(raw * 2) / 2);
}
