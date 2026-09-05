/**
 * badgr serve's local model-size preview (_extractParamsB / _inferServeProfile)
 * -- the pre-flight "Estimated workload" / "Estimated minimum VRAM" lines
 * printed before `badgr serve` ever calls the backend.
 *
 * Live-diagnosed regression: `badgr serve facebook/opt-125m` (a 125-million-
 * parameter model) printed "inference (7B-8B model)" / "24+ GB" -- the
 * generic fallback -- because the old param-count regex only recognized a
 * "<N>B" (billions) suffix, never "<N>M" (millions), so any sub-1B model
 * name came back with no size hint at all. Mirrors
 * backend/test_workload_profile_sizing.py's coverage of the same fix on the
 * backend side (workload_profile.py's _extract_params_b /
 * infer_profile_from_model) -- keep the two in sync.
 */
import { describe, it, expect } from 'vitest';
import { _extractParamsB, _inferServeProfile } from '../src/commands/serve.js';

describe('_extractParamsB', () => {
  it('parses a billions suffix', () => {
    expect(_extractParamsB('meta-llama/Llama-3.1-8B-Instruct')).toBe(8);
  });

  it('parses a decimal billions suffix without truncating it', () => {
    expect(_extractParamsB('Qwen/Qwen2.5-0.5B-Instruct')).toBe(0.5);
  });

  it('never mistakes a version number for a size hint', () => {
    expect(_extractParamsB('Qwen2.5-Base')).toBeNull();
  });

  it('parses a millions suffix', () => {
    expect(_extractParamsB('facebook/opt-125m')).toBeCloseTo(0.125);
  });

  it('parses a millions suffix case-insensitively', () => {
    expect(_extractParamsB('facebook/opt-125M')).toBeCloseTo(0.125);
  });

  it('multiplies MoE experts by params-per-expert', () => {
    expect(_extractParamsB('Mixtral-8x7B')).toBe(56);
  });

  it('returns null when no size hint is present', () => {
    expect(_extractParamsB('some-custom-model-name')).toBeNull();
  });
});

describe('_inferServeProfile', () => {
  it('routes a tiny (millions-suffix) model to the ≤3B tier, not the 7B-8B default', () => {
    // The exact live-diagnosed case.
    const profile = _inferServeProfile('facebook/opt-125m');
    expect(profile.label).toBe('inference (≤3B model)');
    expect(profile.vram).toBe('8+ GB');
  });

  it('routes a small decimal-billion model to the ≤3B tier', () => {
    const profile = _inferServeProfile('Qwen/Qwen2.5-0.5B-Instruct');
    expect(profile.label).toBe('inference (≤3B model)');
  });

  it('does not default to RTX 4090 first for a tiny model', () => {
    const profile = _inferServeProfile('facebook/opt-125m');
    expect(profile.gpus[0]).not.toBe('RTX 4090');
    // "L4" is not a real GPU type this codebase ever routes to -- the tiny
    // tier's GPU list must only name types the backend actually searches.
    expect(profile.gpus).not.toContain('L4');
  });

  it('routes a 7B model to the 7B-8B tier', () => {
    const profile = _inferServeProfile('meta-llama/Llama-3.1-8B-Instruct');
    expect(profile.label).toBe('inference (7B–8B model)');
    expect(profile.vram).toBe('24+ GB');
  });

  it('routes a 30B model to the 30B-34B tier', () => {
    const profile = _inferServeProfile('some-org/model-30B');
    expect(profile.label).toBe('inference (30B–34B model)');
  });

  it('routes a 70B model to the 70B+ tier', () => {
    const profile = _inferServeProfile('meta-llama/Llama-3.1-70B-Instruct');
    expect(profile.label).toBe('inference (70B+ model)');
  });

  it('keeps the generic 7B-8B default for a name with no size hint at all', () => {
    // No size hint is not evidence the model is small -- must not guess tiny.
    const profile = _inferServeProfile('some-org/custom-model');
    expect(profile.label).toBe('inference (7B–8B model)');
  });
});
