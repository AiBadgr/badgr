/**
 * Test doubles for the EXISTING commands that `badgr apps` cloud delegates to: serve, down, restart, logs, and the
 * local deployment store they write. Nothing here provisions anything.
 */
import { vi } from 'vitest';

export function cloudFakes({ rate = 0.6, url = 'https://dep-launch1.example.com/v1', depId = 'dep-launch1', failServe = false, createOnFail = false, failDown = false, previewFails = false } = {}) {
  const local = [];
  const api = {
    getCapacityPreview: vi.fn(async () => {
      if (previewFails) throw new Error('capacity lookup failed');
      return { routes: rate ? [{ price_per_hour: rate }] : [] };
    }),
    getDeployment: vi.fn(async () => ({ status: 'stopped' })),
  };
  // Mirrors the real serveCommand: it prints its own errors, signals failure with process.exitCode, and records what
  // it created in the local deployment store.
  const serve = vi.fn(async () => {
    if (failServe) {
      process.exitCode = 1;
      if (createOnFail) local.push({ id: depId, endpointUrl: url });
      return;
    }
    local.push({ id: depId, endpointUrl: url });
  });
  const down = vi.fn(async (config, args) => {
    if (failDown) { process.exitCode = 1; return; }
    const i = local.findIndex((d) => d.id === args[0]);
    if (i >= 0) local.splice(i, 1);
  });
  const restart = vi.fn(async () => { local.push({ id: 'dep-restarted1', endpointUrl: 'https://dep-restarted1.example.com/v1' }); });
  const logs = vi.fn(async () => {});
  return { api, serve, down, restart, logs, listLocal: () => [...local], local };
}
