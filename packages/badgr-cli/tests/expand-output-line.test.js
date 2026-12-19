import { describe, it, expect } from 'vitest';
import { expandOutputLine } from '../src/deploymentLog.js';

describe('expandOutputLine', () => {
  it('decodes the stdout tail a run reports with its completion', () => {
    const b64 = Buffer.from('hello\nSMOKE ok\n').toString('base64');
    const out = expandOutputLine(`[dep-1] BADGR_TRACE: wrapper_started|user_command_exit=0|BADGR_STDOUT_B64: ${b64}`);
    expect(out[0]).toContain('user_command_exit=0');
    expect(out).toContain('Output (last 2KB):');
    expect(out).toContain('  hello');
    expect(out).toContain('  SMOKE ok');
  });
  it('leaves an ordinary log line untouched', () => {
    expect(expandOutputLine('Job accepted')).toEqual(['Job accepted']);
  });
  it('keeps the line when there is no output data', () => {
    expect(expandOutputLine('[d] BADGR_TRACE: a|b|BADGR_STDOUT_B64: ')[0]).toBe('[d] BADGR_TRACE: a|b|BADGR_STDOUT_B64: ');
  });
});
