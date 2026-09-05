/**
 * GPU catalog — static display info only (name, VRAM, tags, indicative rate).
 *
 * ratePerHour values are indicative market averages for reference display.
 * Actual billing is always set by the backend and returned as cost_per_hour
 * on every deployment response. For live rates, use GET /v1/gpus.
 *
 * Provider routing logic lives entirely in the backend.
 */

export const GPU_CATALOG = [
  { id: 'rtx-3080',  canonical: 'RTX_3080',  name: 'NVIDIA RTX 3080',   vramGb: 10, ratePerHour: 0.35, tags: ['inference', 'dev'] },
  { id: 'rtx-3090',  canonical: 'RTX_3090',  name: 'NVIDIA RTX 3090',   vramGb: 24, ratePerHour: 0.60, tags: ['inference', 'dev'] },
  { id: 'a4000',     canonical: 'A4000',      name: 'NVIDIA RTX A4000',  vramGb: 16, ratePerHour: 0.50, tags: ['inference', 'dev'] },
  { id: 'a5000',     canonical: 'A5000',      name: 'NVIDIA RTX A5000',  vramGb: 24, ratePerHour: 0.70, tags: ['inference', 'dev'] },
  { id: 'rtx-4080',  canonical: 'RTX_4080',  name: 'NVIDIA RTX 4080',   vramGb: 16, ratePerHour: 0.75, tags: ['inference', 'dev'] },
  { id: 'rtx-4090',  canonical: 'RTX_4090',  name: 'NVIDIA RTX 4090',   vramGb: 24, ratePerHour: 1.10, tags: ['inference', 'training', 'dev'] },
  { id: 'l40s',      canonical: 'L40S',       name: 'NVIDIA L40S',       vramGb: 48, ratePerHour: 1.40, tags: ['inference', 'training'] },
  { id: 'a6000',     canonical: 'A6000',      name: 'NVIDIA RTX A6000',  vramGb: 48, ratePerHour: 1.60, tags: ['inference', 'training'] },
  { id: 'a100-40gb', canonical: 'A100',       name: 'NVIDIA A100 40GB',  vramGb: 40, ratePerHour: 1.80, tags: ['training', 'inference'] },
  { id: 'a100-80gb', canonical: 'A100_80GB',  name: 'NVIDIA A100 80GB',  vramGb: 80, ratePerHour: 2.50, tags: ['training', 'large-model'] },
  { id: 'h100',      canonical: 'H100',       name: 'NVIDIA H100 80GB',  vramGb: 80, ratePerHour: 3.50, tags: ['training', 'large-model'] },
];

export function findById(id) {
  return GPU_CATALOG.find(g => g.id === id) ?? null;
}

export function findByCanonical(canonical) {
  return GPU_CATALOG.find(g => g.canonical === canonical) ?? null;
}

export function findCheapest(requirements = {}) {
  const { minVramGb = 0, tag = null } = requirements;
  const matches = GPU_CATALOG
    .filter(g => g.vramGb >= minVramGb)
    .filter(g => !tag || g.tags.includes(tag))
    .sort((a, b) => a.ratePerHour - b.ratePerHour);
  return matches[0] ?? null;
}

export function listAll() {
  return [...GPU_CATALOG].sort((a, b) => a.ratePerHour - b.ratePerHour);
}

export function estimateCost(ratePerHour, durationMinutes) {
  return (ratePerHour / 60) * durationMinutes;
}
