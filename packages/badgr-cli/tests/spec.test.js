import { describe, it, expect } from 'vitest';
import { parseSpec, validateSpec, specLines, parseFlags, normalizeGpuType, VM_CLASSES, LAUNCH_VM_SIZES, vmClassForWorkload, parseGbSize } from '../src/spec.js';

describe('vmClassForWorkload — deterministic workload → VM class table', () => {
  it('maps playwright to browser', () => expect(vmClassForWorkload('playwright')).toBe('browser'));
  it('maps cline/claude/codex to small', () => {
    expect(vmClassForWorkload('cline')).toBe('small');
    expect(vmClassForWorkload('claude')).toBe('small');
    expect(vmClassForWorkload('codex')).toBe('small');
  });
  it('defaults an unknown/explicit-form workload (null) to small', () => {
    expect(vmClassForWorkload(null)).toBe('small');
  });
  it('every LAUNCH_VM_SIZES entry has a VM_CLASSES definition', () => {
    for (const size of LAUNCH_VM_SIZES) expect(VM_CLASSES[size]).toBeTruthy();
  });
});

describe('normalizeGpuType', () => {
  it('maps RTX-4090 to RTX_4090', () => expect(normalizeGpuType('RTX-4090')).toBe('RTX_4090'));
  it('maps rtx4090 to RTX_4090', ()  => expect(normalizeGpuType('rtx4090')).toBe('RTX_4090'));
  it('maps 4090 to RTX_4090', ()     => expect(normalizeGpuType('4090')).toBe('RTX_4090'));
  it('maps h100 to H100', ()         => expect(normalizeGpuType('h100')).toBe('H100'));
  it('maps a100 to A100', ()         => expect(normalizeGpuType('a100')).toBe('A100'));
  it('defaults null to RTX_4090', () => expect(normalizeGpuType(null)).toBe('RTX_4090'));
  it('uppercases unknown types', ()  => expect(normalizeGpuType('l40s')).toBe('L40S'));
});

describe('parseFlags', () => {
  it('parses --key value pairs', () => {
    const f = parseFlags(['--model', 'llama-3', '--gpu', 'RTX_4090']);
    expect(f.model).toBe('llama-3');
    expect(f.gpu).toBe('RTX_4090');
  });

  it('parses boolean flags', () => {
    const f = parseFlags(['--dry-run']);
    expect(f['dry-run']).toBe(true);
  });

  it('handles mixed flags and values', () => {
    const f = parseFlags(['--model', 'gpt2', '--dry-run', '--count', '2']);
    expect(f.model).toBe('gpt2');
    expect(f['dry-run']).toBe(true);
    expect(f.count).toBe('2');
  });
});

describe('parseSpec', () => {
  it('defaults to endpoint type with default model', () => {
    const spec = parseSpec([]);
    expect(spec.type).toBe('endpoint');
    expect(spec.model).toBeTruthy();
    expect(spec.count).toBe(1);
    expect(spec.region).toBe('US');
  });

  it('infers job type from --image', () => {
    const spec = parseSpec(['--image', 'vllm/vllm-openai:latest']);
    expect(spec.type).toBe('job');
    expect(spec.image).toBe('vllm/vllm-openai:latest');
  });

  it('respects explicit --type', () => {
    const spec = parseSpec(['--type', 'job', '--image', 'myimg:latest']);
    expect(spec.type).toBe('job');
  });

  it('parses all flags', () => {
    const spec = parseSpec([
      '--model', 'llama-3',
      '--gpu', 'H100',
      '--count', '2',
      '--region', 'EU',
      '--max-price', '3.00',
      '--name', 'my-deploy',
    ]);
    expect(spec.model).toBe('llama-3');
    expect(spec.gpu).toBe('H100');
    expect(spec.count).toBe(2);
    expect(spec.region).toBe('EU');
    expect(spec.maxPrice).toBe(3.00);
    expect(spec.name).toBe('my-deploy');
  });

  it('sets dryRun when --dry-run present', () => {
    const spec = parseSpec(['--dry-run']);
    expect(spec.dryRun).toBe(true);
  });

  it('normalizes GPU type', () => {
    const spec = parseSpec(['--gpu', 'rtx-4090']);
    expect(spec.gpu).toBe('RTX_4090');
  });

  it('--endpoint shorthand sets type to endpoint', () => {
    const spec = parseSpec(['--endpoint', '--model', 'X']);
    expect(spec.type).toBe('endpoint');
  });

  it('--job shorthand sets type to job', () => {
    const spec = parseSpec(['--job', '--image', 'myimg:latest']);
    expect(spec.type).toBe('job');
  });

  it('--type takes precedence over shorthands', () => {
    const spec = parseSpec(['--type', 'job', '--endpoint']);
    expect(spec.type).toBe('job');
  });

  it('parses L40S gpu', () => {
    const spec = parseSpec(['--endpoint', '--model', 'X', '--gpu', 'L40S']);
    expect(spec.gpu).toBe('L40S');
  });
});

describe('validateSpec', () => {
  it('returns no errors for valid endpoint spec', () => {
    const spec = parseSpec(['--model', 'llama-3', '--gpu', 'RTX_4090']);
    expect(validateSpec(spec)).toEqual([]);
  });

  it('returns error for invalid type', () => {
    const spec = { ...parseSpec([]), type: 'invalid' };
    const errors = validateSpec(spec);
    expect(errors.some(e => e.includes('type'))).toBe(true);
  });

  it('returns error for count out of range', () => {
    const spec = { ...parseSpec([]), count: 0 };
    expect(validateSpec(spec).some(e => e.includes('count'))).toBe(true);
  });

  it('returns error for invalid region', () => {
    const spec = { ...parseSpec([]), region: 'MARS' };
    expect(validateSpec(spec).some(e => e.includes('region'))).toBe(true);
  });
});

describe('specLines', () => {
  it('includes type and gpu', () => {
    const spec = parseSpec(['--model', 'llama-3', '--gpu', 'RTX_4090']);
    const lines = specLines(spec);
    expect(lines.some(l => l.includes('endpoint'))).toBe(true);
    expect(lines.some(l => l.includes('RTX_4090'))).toBe(true);
  });

  it('includes model when present', () => {
    const spec = parseSpec(['--model', 'llama-3']);
    expect(specLines(spec).some(l => l.includes('llama-3'))).toBe(true);
  });

  it('omits null fields', () => {
    const spec = { ...parseSpec([]), maxPrice: null, name: null };
    const lines = specLines(spec);
    expect(lines.every(l => l !== null)).toBe(true);
  });
});


describe('CPU compute sizing', () => {
  it('selects CPU compute and heuristic size for agent tasks', async () => {
    const { parseSpec } = await import('../src/spec.js');
    const spec = parseSpec(['--type', 'job', '--compute', 'cpu', '--agent', 'claude', '--task', 'run e2e tests']);
    expect(spec.compute).toBe('cpu');
    expect(spec.gpu).toBe('CPU');
    expect(spec.cpuSize).toBe('large');
  });
});

describe('parseGbSize', () => {
  it('parses a plain GB suffix', () => {
    expect(parseGbSize('64GB')).toBe(64);
    expect(parseGbSize('64G')).toBe(64);
  });

  it('parses MB/TB/KB and converts to GB', () => {
    expect(parseGbSize('65536MB')).toBeCloseTo(64);
    expect(parseGbSize('1TB')).toBe(1024);
    expect(parseGbSize('1048576KB')).toBeCloseTo(1);
  });

  it('is case-insensitive', () => {
    expect(parseGbSize('24gb')).toBe(24);
  });

  it('defaults a bare number to GB unless bareUnit overrides it', () => {
    expect(parseGbSize('24')).toBe(24);
    expect(parseGbSize('2048', { bareUnit: 'M' })).toBe(2);
  });

  it('accepts a number input directly', () => {
    expect(parseGbSize(32)).toBe(32);
  });

  it('returns null for unparseable input', () => {
    expect(parseGbSize('not-a-size')).toBeNull();
    expect(parseGbSize(null)).toBeNull();
    expect(parseGbSize(undefined)).toBeNull();
  });
});
