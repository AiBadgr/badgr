import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const root = resolve(import.meta.dirname, '../../..');

describe('Phase 1 agent runtime images', () => {
  it.each([
    ['claude', 'images/badgr-agent-claude/Dockerfile', '@anthropic-ai/claude-code'],
    ['codex', 'images/badgr-agent-codex/Dockerfile', '@openai/codex'],
    ['opencode', 'images/badgr-agent-opencode/Dockerfile', 'opencode-ai'],
    ['commandcode', 'images/badgr-agent-commandcode/Dockerfile', 'command-code'],
  ])('%s image extends the Badgr job runner and installs the CLI', (_name, file, pkg) => {
    const text = readFileSync(resolve(root, file), 'utf8');
    expect(text).toContain('badgr-job-runner');
    expect(text).toContain(pkg);
  });
});
