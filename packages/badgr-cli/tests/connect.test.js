import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const store = {};
vi.mock('../src/credentials.js', () => ({
  KNOWN_PROVIDERS: ['anthropic', 'openai'],
  getCredential: vi.fn(provider => store[provider] ?? null),
  setCredential: vi.fn((provider, value) => { store[provider] = value; }),
  removeCredential: vi.fn(provider => {
    if (!(provider in store)) return false;
    delete store[provider];
    return true;
  }),
  listCredentials: vi.fn(() => Object.keys(store)),
  CREDENTIALS_FILE: '/home/test/.badgr/credentials.json',
}));

const { connectCommand } = await import('../src/commands/connect.js');

const chalk = { red: s => s, dim: s => s, green: s => s, bold: s => s, yellow: s => s, cyan: s => s };

describe('connectCommand', () => {
  beforeEach(() => {
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const k of Object.keys(store)) delete store[k];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it('lists nothing connected when the store is empty', async () => {
    await connectCommand([], chalk);
    const logged = console.log.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('No providers connected');
  });

  it('rejects an unknown provider', async () => {
    await connectCommand(['aws'], chalk);
    expect(process.exitCode).toBe(1);
  });

  it('stores a credential with --key non-interactively', async () => {
    await connectCommand(['anthropic', '--key', 'sk-ant-fake'], chalk);
    expect(process.exitCode).toBeUndefined();
    expect(store.anthropic).toBe('sk-ant-fake');
    const logged = console.log.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('Connected anthropic');
  });

  it('lists a connected provider', async () => {
    await connectCommand(['anthropic', '--key', 'sk-ant-fake'], chalk);
    await connectCommand([], chalk);
    const logged = console.log.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('anthropic');
  });

  it('removes a stored credential with --remove', async () => {
    await connectCommand(['anthropic', '--key', 'sk-ant-fake'], chalk);
    await connectCommand(['anthropic', '--remove'], chalk);
    expect(store.anthropic).toBeUndefined();
  });

  it('`badgr connect list` lists connected providers instead of erroring as an unknown provider', async () => {
    await connectCommand(['anthropic', '--key', 'sk-ant-fake'], chalk);
    await connectCommand(['list'], chalk);
    expect(process.exitCode).toBeUndefined();
    const logged = console.log.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('anthropic');
  });

  it('requires --key when not running in an interactive TTY', async () => {
    await connectCommand(['anthropic'], chalk);
    expect(process.exitCode).toBe(1);
  });

  it('rejects an empty --key', async () => {
    await connectCommand(['anthropic', '--key', '   '], chalk);
    expect(process.exitCode).toBe(1);
  });
});
