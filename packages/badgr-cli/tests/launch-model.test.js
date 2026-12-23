import { describe, it, expect } from 'vitest';
import { parseModelLaunch, modelIdForLaunch, findBadgrLocal, launchModelCommand } from '../src/commands/launchModel.js';

const chalk = { dim: (s) => s };
const none = () => false;

describe('routing: which launches are model launches', () => {
  it('recognises a model with a tag and its flags', () => {
    expect(parseModelLaunch(['qwen3:8b'], none)).toEqual({ model: 'qwen3:8b', yes: false, force: false, open: true, port: undefined });
    expect(parseModelLaunch(['llama3.2:3b-instruct-q4_K_M', '--yes', '--force', '--no-open', '--port', '12000'], none)).toMatchObject({ yes: true, force: true, open: false, port: 12000 });
    expect(modelIdForLaunch(['hf.co/user/model:Q4_K_M'], none)).toBe('hf.co/user/model:Q4_K_M');
  });

  it('recognises Hugging Face GGUF repositories, with or without a quantisation', () => {
    expect(modelIdForLaunch(['hf.co/bartowski/Qwen2.5-7B-Instruct-GGUF'], none)).toBe('hf.co/bartowski/Qwen2.5-7B-Instruct-GGUF');
    expect(modelIdForLaunch(['bartowski/Qwen2.5-7B-Instruct-GGUF:Q4_K_M'], none)).toBe('bartowski/Qwen2.5-7B-Instruct-GGUF:Q4_K_M');
    expect(parseModelLaunch(['some/folder'], none)).toBeNull();   // a plain path-like name is still not a model
  });

  it('leaves apps, coding-agent tasks, paths, URLs and untagged names to the existing launch commands', () => {
    for (const args of [['ollama'], ['open-webui', '--model-endpoint', 'http://x/v1'], ['cline', 'Fix the bug'], ['qwen3'], ['https://x.com:80'], ['--help'], [], ['qwen3:8b', 'extra task words'], ['qwen3:8b', '--bogus']]) {
      expect(parseModelLaunch(args, none), JSON.stringify(args)).toBeNull();
    }
    expect(parseModelLaunch(['qwen3:8b'], () => true)).toBeNull(); // a file or folder with that name wins
  });

  it('rejects a bad port instead of guessing', () => {
    expect(() => parseModelLaunch(['qwen3:8b', '--port', '80'], none)).toThrow(/--port/);
  });
});

describe('finding the bundled badgr-local', () => {
  it('uses the bundled copy first, then this repository, else nothing', () => {
    expect(findBadgrLocal({ resolve: () => '/node_modules/badgr-local/src/launch.js' }, none)).toBe('/node_modules/badgr-local/src/launch.js');
    expect(findBadgrLocal({ resolve: () => { throw new Error('nope'); } }, () => true)).toMatch(/packages[\\/]badgr-local[\\/]src[\\/]launch\.js$/);
    expect(findBadgrLocal({ resolve: () => { throw new Error('nope'); } }, none)).toBeNull();
  });
});

describe('launchModelCommand', () => {
  class LaunchError extends Error {}
  const make = (launchModel, over = {}) => {
    const calls = { out: [], held: 0, opened: [] };
    const deps = { find: () => '/x/launch.js', load: async () => ({ launchModel, LaunchError }), openUrl: (u) => calls.opened.push(u), out: (l) => calls.out.push(l), isInteractive: true, confirm: async () => true, hold: async () => { calls.held += 1; }, ...over };
    return { deps, calls };
  };

  it('passes the CLI prompt and browser opener to badgr-local and holds the process open when it started the gateway', async () => {
    let seen;
    const { deps, calls } = make(async (o) => { seen = o; return { app: {}, url: 'http://127.0.0.1:11435' }; });
    await launchModelCommand({}, ['qwen3:8b', '--yes'], chalk, deps);
    expect(seen).toMatchObject({ model: 'qwen3:8b', yes: true, force: false });
    expect(seen.confirm).toBe(deps.confirm);
    expect(seen.openUrl).toBe(deps.openUrl);
    expect(calls.held).toBe(1);
  });

  it('does not hold the process when it reused a running gateway, and honours --no-open and a non-interactive terminal', async () => {
    let seen;
    const { deps, calls } = make(async (o) => { seen = o; return { app: null }; }, { isInteractive: false });
    await launchModelCommand({}, ['qwen3:8b', '--no-open'], chalk, deps);
    expect(calls.held).toBe(0);
    expect(seen.openUrl).toBeNull();
    expect(seen.confirm).toBeNull();
  });

  it('turns a launch problem into a plain error message and explains a missing badgr-local', async () => {
    const { deps } = make(async () => { throw new LaunchError('Ollama is not running. Install it from https://ollama.com/download'); });
    await expect(launchModelCommand({}, ['qwen3:8b'], chalk, deps)).rejects.toThrow(/ollama\.com\/download/);
    const missing = make(async () => ({}), { find: () => null });
    await expect(launchModelCommand({}, ['qwen3:8b'], chalk, missing.deps)).rejects.toThrow(/Badgr Local is missing from this install.*npm install -g badgr-cli/);
  });

  it('lets unexpected errors through unchanged', async () => {
    const { deps } = make(async () => { throw new TypeError('bug'); });
    await expect(launchModelCommand({}, ['qwen3:8b'], chalk, deps)).rejects.toBeInstanceOf(TypeError);
  });
});
