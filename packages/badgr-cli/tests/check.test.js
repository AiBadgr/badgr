import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import chalk from 'chalk';

// checkCommand always calls the real runGpuDoctor({}, {}) (no injectable deps
// from the caller — see check.js), which spawns nvidia-smi/rocm-smi/python3
// via execFileSync. None of these tests assert on the resulting GPU verdict
// (only workload/detect parsing), so mock it out — a real subprocess spawn
// here is pure incidental latency/flakiness (python3 startup alone can run
// past vitest's 5s default on a slower or first-run machine), not something
// under test.
vi.mock('../src/gpuDoctor/doctor.js', () => ({
  runGpuDoctor: vi.fn().mockResolvedValue({ verdictSlug: 'stub-not-under-test' }),
}));

import { checkCommand } from '../src/commands/check.js';

let tmpRoot;
let logs;
let logSpy;
let exitCodeBefore;

function project(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-check-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  tmpRoot.push(dir);
  return dir;
}

beforeEach(() => {
  tmpRoot = [];
  logs = [];
  logSpy = vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(msg));
  exitCodeBefore = process.exitCode;
  process.exitCode = undefined;
});

afterEach(() => {
  logSpy.mockRestore();
  process.exitCode = exitCodeBefore;
  for (const dir of tmpRoot) fs.rmSync(dir, { recursive: true, force: true });
});

describe('checkCommand — workload.yaml', () => {
  it('reports a valid workload.yaml and suggests badgr batch run', async () => {
    const dir = project({
      'workload.yaml': `
name: my-job
image: python:3.11
command: ["python", "train.py"]
max_cost: 5
max_runtime_minutes: 30
`,
    });
    const file = path.join(dir, 'workload.yaml');

    const result = await checkCommand({}, [file, '--json'], chalk);

    expect(result.errors).toEqual([]);
    expect(result.kind).toBe('workload-yaml');
    expect(result.workload.name).toBe('my-job');
    expect(result.workload.maxCost).toBe(5);
    expect(result.workload.maxRuntimeMinutes).toBe(30);
    expect(result.nextCommand).toMatch(/badgr batch run/);
    expect(process.exitCode).toBeUndefined();
  });

  it('reports validation errors for a malformed workload.yaml without throwing', async () => {
    const dir = project({ 'workload.yaml': `name: my-job\n` });
    const file = path.join(dir, 'workload.yaml');

    const result = await checkCommand({}, [file, '--json'], chalk);

    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.nextCommand).toBeNull();
    expect(process.exitCode).toBe(1);
  });
});

describe('checkCommand — project directory', () => {
  it('detects a plain project and suggests a badgr run command', async () => {
    const dir = project({
      'train.py': `import torch\nmodel = torch.load("model.pt")\n`,
      'requirements.txt': 'torch\n',
    });

    const result = await checkCommand({}, [dir, '--json'], chalk);

    expect(result.kind).toBe('project');
    expect(result.errors).toEqual([]);
    expect(result.nextCommand).toMatch(/badgr run/);
  });

  it('reports an error for a missing directory without throwing', async () => {
    const result = await checkCommand({}, ['/nonexistent/badgr-check-fixture', '--json'], chalk);

    expect(result.errors.length).toBeGreaterThan(0);
    expect(process.exitCode).toBe(1);
  });
});

describe('checkCommand — text output', () => {
  it('prints a report without --json', async () => {
    const dir = project({ 'train.py': 'print("hi")\n' });

    await checkCommand({}, [dir], chalk);

    expect(logs.join('\n')).toMatch(/Workload:|Next step:/);
  });
});
