import { describe, it, expect } from 'vitest';
import { extractServeAttemptsBlock, isMetaLogLine, expandOutputLine, collapseCarriageReturns } from '../src/deploymentLog.js';

describe('extractServeAttemptsBlock', () => {
  it('extracts the "Could not start endpoint" block bounded by the next meta-line', () => {
    const lines = [
      'Job accepted',
      'Could not start endpoint',
      '',
      'Attempts:',
      '  1. FAILED — quota_unavailable',
      '  2. FAILED — capacity_unavailable',
      '',
      'Result:',
      '  CAPACITY_EXHAUSTED',
      '  Attempts: 2',
      '  Spend: $0.00',
      '  Teardown: confirmed',
      '[dep-abc] status=failed',
      '[dep-abc] gpu=L40Sx1 region=US',
    ];
    const block = extractServeAttemptsBlock(lines);
    expect(block[0]).toBe('Could not start endpoint');
    expect(block).toContain('  1. FAILED — quota_unavailable');
    expect(block).toContain('  Teardown: confirmed');
    expect(block.some(l => l.startsWith('[dep-'))).toBe(false);
  });

  it('returns null when no attempts block was ever recorded', () => {
    const lines = ['Job accepted', '[dep-abc] status=running'];
    expect(extractServeAttemptsBlock(lines)).toBeNull();
  });

  it('never includes a provider-status meta-line inside the extracted block', () => {
    const lines = ['Could not start endpoint', '', 'Result:', '  RUNTIME_FAILED', '[dep-x] provider_status=exited'];
    const block = extractServeAttemptsBlock(lines);
    expect(block.every(l => !isMetaLogLine(l))).toBe(true);
  });
});

describe('carriage-return progress collapsing', () => {
  it('keeps only the final state of a \\r-redrawn progress bar', () => {
    const bar = 'Downloading  10%\rDownloading  55%\rDownloading 100%';
    expect(collapseCarriageReturns(bar)).toBe('Downloading 100%');
  });

  it('keeps the result output around the progress spam', () => {
    const decodedText = 'pulling 1%\rpulling 99%\rpulling 100%\nRESULT: accuracy=0.93\n';
    const line = `exit 0 | BADGR_STDOUT_B64: ${Buffer.from(decodedText).toString('base64')}`;
    const out = expandOutputLine(line).join('\n');
    expect(out).toContain('RESULT: accuracy=0.93');
    expect(out).toContain('pulling 100%');
    expect(out).not.toContain('pulling 1%');
  });

  it('leaves lines without carriage returns untouched', () => {
    expect(collapseCarriageReturns('plain line')).toBe('plain line');
    expect(expandOutputLine('plain line')).toEqual(['plain line']);
  });
});
