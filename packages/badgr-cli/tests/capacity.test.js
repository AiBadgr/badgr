/**
 * badgr capacity — price-cap behavior
 *
 * Regression coverage: `badgr capacity` used to silently default to
 * --max-price 10 and print misleading "under $10.00/hr" messaging even
 * though the user never asked for a cap. It should now omit max_price
 * entirely unless the user passes --max-price, and only mention a price
 * ceiling in output when one was actually requested.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../src/api.js', () => ({
  callApi: vi.fn(),
}));

import * as api from '../src/api.js';
import { capacityCommand } from '../src/commands/capacity.js';

const config = { apiKey: 'test-key', baseUrl: 'https://api.test' };
const chalk = new Proxy({}, { get: () => (s) => s });

function urlParams(callIndex = 0) {
  const url = api.callApi.mock.calls[callIndex][0];
  return new URLSearchParams(url.split('?')[1] ?? '');
}

describe('capacityCommand price cap', () => {
  beforeEach(() => {
    api.callApi.mockReset();
  });

  it('omits max_price from /capacity/auto when --max-price is not passed', async () => {
    api.callApi.mockResolvedValueOnce({ gpu: 'RTX_4090', region: 'US', price: 0.17 });
    await capacityCommand(config, [], chalk);
    expect(urlParams().has('max_price')).toBe(false);
  });

  it('sends max_price on /capacity/auto when --max-price is passed', async () => {
    api.callApi.mockResolvedValueOnce({ gpu: 'RTX_4090', region: 'US', price: 0.17 });
    await capacityCommand(config, ['--max-price', '5'], chalk);
    expect(urlParams().get('max_price')).toBe('5');
  });

  it('omits max_price from /capacity/suggestions when --max-price is not passed', async () => {
    api.callApi.mockResolvedValueOnce({ matches: [], alternatives: [] });
    await capacityCommand(config, ['--gpu', '5090'], chalk);
    expect(urlParams().has('max_price')).toBe(false);
  });

  it('does not mention a price ceiling in the no-match message when none was requested', async () => {
    api.callApi.mockResolvedValueOnce({ matches: [], alternatives: [] });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await capacityCommand(config, ['--gpu', '5090'], chalk);
    const output = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    logSpy.mockRestore();
    expect(output).toContain('No 5090 available right now.');
    expect(output).not.toContain('under $');
  });

  it('mentions the price ceiling in the no-match message when --max-price was passed', async () => {
    api.callApi.mockResolvedValueOnce({ matches: [], alternatives: [] });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await capacityCommand(config, ['--gpu', '5090', '--max-price', '10'], chalk);
    const output = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    logSpy.mockRestore();
    expect(output).toContain('under $10.00/hr');
  });
});
