import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// A function declared twice at the top level of the page script silently replaces the first one. That once made the first-run
// setup progress card call the "Your local AI setup" card with the wrong arguments, so it is checked here.
describe('page script', () => {
  it('declares each top-level function once', () => {
    const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/ui.html'), 'utf8');
    const names = [...html.matchAll(/^  function (\w+)\(/gm)].map((m) => m[1]);
    const dupes = names.filter((n, i) => names.indexOf(n) !== i);
    expect(dupes).toEqual([]);
    expect(names.length).toBeGreaterThan(50);
  });

  // The same applies to variables: a second TASK_LABEL for the Benchmark tab once left the Chat button on the setup card blank.
  it('declares each top-level variable once', () => {
    const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/ui.html'), 'utf8');
    const names = [...html.matchAll(/^  var (\w+)/gm)].map((m) => m[1]);
    expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
    expect(names).toContain('TASK_LABEL');
  });
});
