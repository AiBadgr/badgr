import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { localCommand, findBadgrLocalBin } from '../src/commands/local.js';

const chalk = { red: (s) => s };

describe('badgr local', () => {
  it('hands all arguments to the bundled badgr-local bin and mirrors its exit code', async () => {
    const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
    const spawn = vi.fn(() => child);
    const exit = vi.fn();
    await localCommand(['--port', '4000'], chalk, { find: () => '/x/badgr-local.js', spawn, exit });
    expect(spawn).toHaveBeenCalledWith(process.execPath, ['/x/badgr-local.js', '--port', '4000'], { stdio: 'inherit' });
    child.emit('exit', 3);
    expect(exit).toHaveBeenCalledWith(3);
  });
  it('explains and exits 1 when Badgr Local is not bundled', async () => {
    const err = vi.fn(); const exit = vi.fn(); const spawn = vi.fn();
    await localCommand([], chalk, { find: () => null, spawn, exit, err });
    expect(spawn).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
    expect(err.mock.calls[0][0]).toMatch(/npm install -g badgr-cli/);
  });
  it('finds the checkout copy when not bundled, and null when absent', () => {
    const notBundled = { resolve: () => { throw new Error('nope'); } };
    expect(findBadgrLocalBin(notBundled, () => true)).toMatch(/badgr-local[\\/]bin[\\/]badgr-local\.js$/);
    expect(findBadgrLocalBin(notBundled, () => false)).toBeNull();
  });
});
