/**
 * Duplicate-Serve guard. The server (not the CLI) decides what counts as the same service: it compares the whole
 * launch spec, so two different services on one image are both allowed. The CLI only forwards --yes as
 * allow_duplicate and explains a 409 DUPLICATE_SERVE without retrying it as a capacity failure.
 */
import { describe, it, expect, vi } from 'vitest';
import { isDuplicateServe, printDuplicateServe } from '../src/duplicateServe.js';
import { SERVE_REQUEST_FIELDS } from '../src/serveContract.js';

vi.mock('../src/api.js', () => ({ callApi: vi.fn() }));
import * as api from '../src/api.js';
import { callWithFallback } from '../src/fallback.js';

const chalk = new Proxy({}, { get: () => (s => s) });
const dupErr = () => Object.assign(new Error('POST /serve → HTTP 409'), {
  httpStatus: 409, isDuplicate: true,
  errorData: { code: 'DUPLICATE_SERVE', deployment_id: 'dep-live-1', endpoint_url: 'https://x/s/dep-live-1', status: 'running' },
});

describe('duplicate Serve handling', () => {
  it('allow_duplicate is part of the Serve contract the CLI may send', () => {
    expect(SERVE_REQUEST_FIELDS).toContain('allow_duplicate');
  });

  it('recognises only the server duplicate response', () => {
    expect(isDuplicateServe(dupErr())).toBe(true);
    expect(isDuplicateServe({ httpStatus: 409, errorData: { code: 'OTHER' } })).toBe(false);
    expect(isDuplicateServe({ httpStatus: 503, errorData: { code: 'DUPLICATE_SERVE' } })).toBe(false);
  });

  it('prints the running deployment and the --yes escape hatch', () => {
    const lines = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    printDuplicateServe(dupErr(), chalk);
    spy.mockRestore();
    const text = lines.join('\n');
    expect(text).toContain('dep-live-1');
    expect(text).toContain('https://x/s/dep-live-1');
    expect(text).toContain('badgr down dep-live-1');
    expect(text).toContain('--yes');
  });

  it('a duplicate response is surfaced as is, never retried as a capacity failure', async () => {
    api.callApi.mockReset();
    api.callApi.mockRejectedValue(dupErr());
    await expect(callWithFallback('/serve', { apiKey: 'k', baseUrl: 'https://api.test/v1' }, () => ({}), '1', chalk,
      { thing: 'endpoint', cmd: 'badgr serve' })).rejects.toMatchObject({ isDuplicate: true });
    expect(api.callApi).toHaveBeenCalledTimes(1);
  });
});
