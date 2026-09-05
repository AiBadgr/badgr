import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

describe('badgr secrets (removed)', () => {
  it('no longer ships commands/secrets.js', () => {
    const file = path.join(__dirname, '../src/commands/secrets.js');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('badgr.js has no case for the secrets command', async () => {
    const badgrSrc = fs.readFileSync(path.join(__dirname, '../src/badgr.js'), 'utf8');
    expect(badgrSrc).not.toMatch(/case 'secrets'/);
    expect(badgrSrc).not.toContain('commands/secrets.js');
  });
});
