import { describe, it, expect } from 'vitest';
import { pickGgufFile, looksLikeGgufRepo } from '../src/ggufPick.js';

describe('pickGgufFile', () => {
  it('prefers Q4_K_M and skips projectors and shards', () => {
    expect(pickGgufFile(['README.md', 'm-Q8_0.gguf', 'm-Q4_K_M.gguf', 'mmproj-F16.gguf'])).toBe('m-Q4_K_M.gguf');
    expect(pickGgufFile(['m-Q4_K_M-00001-of-00003.gguf', 'm-Q8_0.gguf'])).toBe('m-Q8_0.gguf');
  });
  it('falls back to the first loadable file and returns null when there is none', () => {
    expect(pickGgufFile(['odd-IQ2_XS.gguf'])).toBe('odd-IQ2_XS.gguf');
    expect(pickGgufFile(['README.md', 'm-Q4_K_M-00001-of-00002.gguf'])).toBeNull();
  });
});

describe('looksLikeGgufRepo', () => {
  it('matches org/name-GGUF only', () => {
    expect(looksLikeGgufRepo('openjev/openjev-GGUF')).toBe(true);
    expect(looksLikeGgufRepo('meta-llama/Llama-3.1-8B-Instruct')).toBe(false);
    expect(looksLikeGgufRepo('qwen-7b')).toBe(false);
  });
});
