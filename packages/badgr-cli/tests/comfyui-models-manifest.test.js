/**
 * badgr comfyui run --models manifest.json -- client-side manifest checks.
 *
 * The manifest is validated here before anything is provisioned and then sent
 * to the backend as `comfy_models` (the request-body contract is covered in
 * comfyui-run-body.test.js); the backend builds the cache-aware bootstrap
 * (backend/test_comfyui_models_manifest_serve.py).
 *
 * Covers:
 *   - validateModelManifest: rejects a non-object, an empty object, a
 *     non-https URL, an absolute or '..'-containing path, too many entries
 *   - estimateModelManifestDiskGb: HEAD Content-Length sum with 15% headroom
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { validateModelManifest, estimateModelManifestDiskGb } from '../src/commands/comfyui.js';

describe('validateModelManifest', () => {
  it('accepts a well-formed manifest', () => {
    expect(validateModelManifest({
      'checkpoints/foo.safetensors': 'https://huggingface.co/org/repo/resolve/main/foo.safetensors',
    })).toEqual([]);
  });

  it('rejects a non-object', () => {
    expect(validateModelManifest(['a', 'b'])).toHaveLength(1);
    expect(validateModelManifest('a string')).toHaveLength(1);
    expect(validateModelManifest(null)).toHaveLength(1);
  });

  it('rejects an empty manifest', () => {
    expect(validateModelManifest({})).toEqual(['--models file has no entries']);
  });

  it('rejects more than the max entry count', () => {
    const manifest = {};
    for (let i = 0; i < 25; i++) manifest[`checkpoints/m${i}.safetensors`] = 'https://example.com/m.safetensors';
    const errors = validateModelManifest(manifest);
    expect(errors.some(e => e.includes('max'))).toBe(true);
  });

  it('rejects a non-https URL', () => {
    const errors = validateModelManifest({ 'checkpoints/foo.safetensors': 'http://example.com/foo.safetensors' });
    expect(errors.some(e => e.includes('https://'))).toBe(true);
  });

  it('rejects an absolute model path', () => {
    const errors = validateModelManifest({ '/etc/passwd': 'https://example.com/x' });
    expect(errors.some(e => e.includes('relative'))).toBe(true);
  });

  it('rejects a path-traversal model path', () => {
    const errors = validateModelManifest({ '../../etc/passwd': 'https://example.com/x' });
    expect(errors.some(e => e.includes('relative'))).toBe(true);
  });

  it('reports every problem, not just the first', () => {
    const errors = validateModelManifest({
      '/abs/path': 'ftp://example.com/x',
      'ok/path.safetensors': 'https://example.com/ok.safetensors',
    });
    expect(errors.length).toBeGreaterThanOrEqual(2);
  });
});

describe('estimateModelManifestDiskGb', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sums each URL\'s Content-Length and applies 15% headroom, rounded up', async () => {
    // 20GB + 10GB = 30GB raw -> *1.15 = 34.5 -> ceil -> 35
    const sizes = { 'a.safetensors': 20 * 1024 ** 3, 'b.safetensors': 10 * 1024 ** 3 };
    vi.stubGlobal('fetch', vi.fn(async (url) => ({
      headers: { get: (h) => (h === 'content-length' ? String(sizes[url.split('/').pop()]) : null) },
    })));
    const gb = await estimateModelManifestDiskGb({
      'checkpoints/a.safetensors': 'https://example.com/a.safetensors',
      'checkpoints/b.safetensors': 'https://example.com/b.safetensors',
    });
    expect(gb).toBe(35);
  });

  it('treats a failed HEAD request as 0 bytes rather than throwing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network error'); }));
    const gb = await estimateModelManifestDiskGb({ 'checkpoints/a.safetensors': 'https://example.com/a.safetensors' });
    expect(gb).toBe(0);
  });

  it('treats a missing Content-Length header as 0 bytes for that entry', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ headers: { get: () => null } })));
    const gb = await estimateModelManifestDiskGb({ 'checkpoints/a.safetensors': 'https://example.com/a.safetensors' });
    expect(gb).toBe(0);
  });
});
