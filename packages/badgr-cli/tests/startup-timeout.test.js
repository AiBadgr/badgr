import { describe, it, expect } from 'vitest';
import { startupTimeoutError } from '../src/startupTimeout.js';

describe('--startup-timeout (minutes, 1-60)', () => {
  it('accepts unset and in-range values', () => {
    expect(startupTimeoutError(undefined)).toBeNull();
    expect(startupTimeoutError(1)).toBeNull();
    expect(startupTimeoutError(60)).toBeNull();
  });
  it('rejects out-of-range and non-numeric values with the unit spelled out', () => {
    for (const bad of [0, 61, 1800, -5, NaN]) {
      expect(startupTimeoutError(bad)).toBe('startup-timeout must be between 1 and 60 minutes');
    }
  });
});
