import { describe, it, expect } from 'vitest';
import {
  findById, findByCanonical, findCheapest, listAll,
  estimateCost,
  GPU_CATALOG,
} from '../src/router.js';

// getRoutePlan and PROVIDER_CATALOG have been removed from the CLI.
// Provider routing is now server-side only. Tests below cover the
// remaining local GPU catalog helpers.

describe('findById', () => {
  it('finds GPU by id', () => {
    expect(findById('rtx-4090').name).toContain('4090');
  });

  it('returns null for unknown id', () => {
    expect(findById('rtx-9999')).toBeNull();
  });
});

describe('findByCanonical', () => {
  it('finds GPU by canonical name', () => {
    expect(findByCanonical('RTX_4090').id).toBe('rtx-4090');
  });

  it('returns null for unknown canonical', () => {
    expect(findByCanonical('RTX_9999')).toBeNull();
  });
});

describe('findCheapest', () => {
  it('returns a GPU with no requirements', () => {
    expect(findCheapest()).not.toBeNull();
  });

  it('returns the cheapest overall', () => {
    const gpu = findCheapest();
    const allRates = GPU_CATALOG.map(g => g.ratePerHour);
    expect(gpu.ratePerHour).toBe(Math.min(...allRates));
  });

  it('filters by minVramGb', () => {
    const gpu = findCheapest({ minVramGb: 40 });
    expect(gpu.vramGb).toBeGreaterThanOrEqual(40);
  });

  it('filters by tag', () => {
    const gpu = findCheapest({ tag: 'large-model' });
    expect(gpu.tags).toContain('large-model');
  });

  it('returns null when no match', () => {
    expect(findCheapest({ minVramGb: 999 })).toBeNull();
  });
});

describe('listAll', () => {
  it('returns all GPUs sorted by rate ascending', () => {
    const gpus = listAll();
    expect(gpus.length).toBe(GPU_CATALOG.length);
    for (let i = 1; i < gpus.length; i++) {
      expect(gpus[i].ratePerHour).toBeGreaterThanOrEqual(gpus[i - 1].ratePerHour);
    }
  });

  it('does not mutate the original catalog', () => {
    const before = GPU_CATALOG.map(g => g.ratePerHour);
    listAll();
    expect(GPU_CATALOG.map(g => g.ratePerHour)).toEqual(before);
  });
});

describe('estimateCost', () => {
  it('calculates cost for 60 minutes = 1 hour', () => {
    expect(estimateCost(1.10, 60)).toBeCloseTo(1.10, 5);
  });

  it('calculates cost for 30 minutes = half rate', () => {
    expect(estimateCost(2.00, 30)).toBeCloseTo(1.00, 5);
  });

  it('returns 0 for 0 minutes', () => {
    expect(estimateCost(3.50, 0)).toBe(0);
  });
});

describe('L40S', () => {
  it('exists in GPU_CATALOG', () => {
    expect(findById('l40s')).not.toBeNull();
    expect(findByCanonical('L40S').vramGb).toBe(48);
  });

  it('has no PROVIDER_CATALOG (provider routing is server-side)', async () => {
    const mod = await import('../src/router.js');
    expect(mod.PROVIDER_CATALOG).toBeUndefined();
  });
});
