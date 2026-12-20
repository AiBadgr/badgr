/**
 * The Playground's Markdown renderer. It is a classic script served to the page, so the test runs it in a fresh sandbox
 * and calls the function it defines. Every case checks the escaping, because the output is set as HTML.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'public', 'markdown.js'), 'utf8');
const sandbox = {};
vm.runInNewContext(src, sandbox);
const md = sandbox.badgrMarkdown;

describe('badgrMarkdown', () => {
  it('renders paragraphs, bold, italic and inline code', () => {
    expect(md('Use **bold**, *soft* and `npm i`.')).toBe('<p>Use <strong>bold</strong>, <em>soft</em> and <code>npm i</code>.</p>');
  });

  it('renders bulleted and numbered lists, and headings', () => {
    expect(md('## Steps\n- one\n- two\n\n1. first\n2. second')).toBe('<h4>Steps</h4><ul><li>one</li><li>two</li></ul><ol><li>first</li><li>second</li></ol>');
  });

  it('keeps code blocks verbatim and escaped', () => {
    expect(md('```js\nif (a < b) { x = "&" }\n```')).toBe('<pre><code>if (a &lt; b) { x = &quot;&amp;&quot; }</code></pre>');
  });

  it('escapes raw HTML so a model cannot inject markup or script', () => {
    const out = md('<img src=x onerror="alert(1)"> <script>alert(2)</script>');
    expect(out).not.toMatch(/<img|<script/);
    expect(out).toContain('&lt;script&gt;');
  });

  it('turns https links into anchors and refuses javascript: links', () => {
    expect(md('[docs](https://example.com/a?b=1)')).toContain('<a href="https://example.com/a?b=1" target="_blank" rel="noopener noreferrer">docs</a>');
    const bad = md('[click](javascript:alert(1))');
    expect(bad).not.toMatch(/<a /);
    expect(bad).toContain('[click](javascript:alert(1))');
  });

  it('does not format text inside inline code', () => {
    expect(md('`**not bold**`')).toBe('<p><code>**not bold**</code></p>');
  });

  it('shows an unfinished code block instead of dropping it', () => {
    expect(md('```\nstill typing')).toBe('<pre><code>still typing</code></pre>');
  });

  it('returns an empty string for empty input', () => {
    expect(md('')).toBe('');
    expect(md(null)).toBe('');
  });
});
