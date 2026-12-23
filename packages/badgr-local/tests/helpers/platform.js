// Windows cannot execute a script by its shebang line, so tests that start the fake llama-server (tests/helpers/fake-llama-server.mjs)
// as a real program cannot run there. The runtime still has Linux and macOS coverage in CI; nothing is skipped on those systems.
export const NO_SHEBANG_EXEC = process.platform === 'win32';

import { spawn } from 'node:child_process';
/** child_process.spawn that can also start the fake llama-server script on Windows, by running it through Node instead of its shebang line. */
export const spawnFake = (bin, args, opts) => (NO_SHEBANG_EXEC && /\.m?js$/.test(bin) ? spawn(process.execPath, [bin, ...args], opts) : spawn(bin, args, opts));
