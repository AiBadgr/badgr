/**
 * badgr launch — the task must reach the agent as a real argument array
 * (opts.cmdArgv), never a shell string. Covers the exact tricky-task list
 * from the "fix multi-word tasks permanently" spec: spaces, apostrophes,
 * embedded quotes, `--`, Unicode, and shell metacharacters must all survive
 * as exactly one array element, since there's no shell in this path at all.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../src/credentials.js', async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    getCredential: vi.fn(() => 'stored-credential'),
    setCredential: vi.fn(),
  };
});

const runCommandMock = vi.fn();
vi.mock('../src/commands/run.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, runCommand: (...args) => runCommandMock(...args) };
});

const { launchCommand } = await import('../src/commands/launch.js');

const chalk = { red: s => s, dim: s => s, green: s => s, bold: s => s, yellow: s => s, cyan: s => s };
const config = { apiKey: 'test-key', baseUrl: 'https://example.test/v1' };

const TRICKY_TASKS = [
  'Fix the checkout bug',
  "Fix John's checkout bug",
  'Fix "checkout" validation',
  'Fix checkout -- do not modify billing',
  'Fix café checkout',
  'Fix $(echo dangerous)',
  'Fix checkout; rm -rf something',
];

beforeEach(() => {
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  runCommandMock.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('badgr launch <agent> "<task>" — task transport', () => {
  for (const task of TRICKY_TASKS) {
    it(`claude: passes ${JSON.stringify(task)} through as one argv element, not a shell string`, async () => {
      await launchCommand(config, ['claude', task], chalk);

      expect(runCommandMock).toHaveBeenCalledTimes(1);
      const [, , , opts] = runCommandMock.mock.calls[0];
      expect(opts.cmdArgv).toEqual(['badgr-claude-run', task]);
    });

    it(`codex: passes ${JSON.stringify(task)} through as one argv element, not a shell string`, async () => {
      await launchCommand(config, ['codex', task], chalk);

      const [, , , opts] = runCommandMock.mock.calls[0];
      expect(opts.cmdArgv).toEqual(['badgr-codex-run', task]);
    });

    it(`cline: passes ${JSON.stringify(task)} through as one argv element, not a shell string`, async () => {
      await launchCommand(config, ['cline', task], chalk);

      const [, , , opts] = runCommandMock.mock.calls[0];
      expect(opts.cmdArgv).toEqual(['badgr-cline-run', task]);
    });
  }

  it('single-word tasks continue working', async () => {
    await launchCommand(config, ['claude', 'hello'], chalk);
    const [, , , opts] = runCommandMock.mock.calls[0];
    expect(opts.cmdArgv).toEqual(['badgr-claude-run', 'hello']);
  });

  it('explicit `-- <command>` form passes the real array through, not a joined string', async () => {
    await launchCommand(config, ['.', '--', 'codex', 'exec', 'Fix the checkout bug'], chalk);

    expect(runCommandMock).toHaveBeenCalledTimes(1);
    const [, , , opts] = runCommandMock.mock.calls[0];
    expect(opts.cmdArgv).toEqual(['codex', 'exec', 'Fix the checkout bug']);
  });

  it('playwright (no natural-language task) still launches via an argv array', async () => {
    await launchCommand(config, ['playwright'], chalk);
    const [, , , opts] = runCommandMock.mock.calls[0];
    expect(opts.cmdArgv).toEqual(['npx', 'playwright', 'test', '--reporter=line,html', '--trace=retain-on-failure']);
  });
});
