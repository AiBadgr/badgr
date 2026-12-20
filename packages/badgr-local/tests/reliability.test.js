/**
 * Reliability of the built-in skills for small models: money and wording in calculator input, a failed database statement that
 * names the real tables, and a search result that says it is a pointer and not proof.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { evaluate, format } from '../src/builtin/local/calc.js';
import { querySqlite } from '../src/builtin/local/sqliteQuery.js';
import { LOCAL_SKILLS } from '../src/builtin/local/skills.js';
import { SNIPPET_NOTE, searxngSearch } from '../src/builtin/webSearch.js';
import { pickToolName, verifiedLine, verifiedFooter } from '../src/chat.js';
import { Workspace } from '../src/builtin/local/workspace.js';

describe('calculator accepts the money and wording a question contains', () => {
  const sum = (e) => format(evaluate(e));
  it('three carpenters at $65 for 8 hours over 5 days is $7,800; four is $10,400', () => {
    expect(sum('3 * $65 * 8 * 5')).toBe('7800');
    expect(sum('4 x $65 x 8 x 5')).toBe('10400');
  });
  it('currency symbols, country-prefixed dollars, thousands commas and a Unicode minus', () => {
    expect(sum('$800 + $1,200.50 + $450')).toBe('2450.5');
    expect(sum('AU$1,200.50 + 450')).toBe('1650.5');
    expect(sum('−5 + 8')).toBe('3');
    expect(sum('2x(3+4)')).toBe('14');
  });
  it('still refuses what is not maths', () => {
    expect(() => evaluate('process.exit()')).toThrow();
    expect(() => evaluate('$')).toThrow();
  });
});

describe('query_database tells the model the real tables when a statement fails', () => {
  it('a missing column returns the schema', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-rel-'));
    const file = path.join(dir, 'sales.db');
    const db = new DatabaseSync(file); db.exec('create table sales(month text, revenue real, cost real)'); db.close();
    const skill = LOCAL_SKILLS.find((s) => s.id === 'query_database');
    const ctx = { db: { query: async (_p, sql, n) => ({ ...(await querySqlite(file, sql, { limit: n })), path: 'sales.db' }) } };
    const r = await skill.execute({ path: 'sales.db', sql: 'SELECT total FROM sales' }, ctx);
    expect(r.ok).toBe(false);
    expect(r.error.message).toContain('sales(month TEXT, revenue REAL, cost REAL)');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('search results are marked as unverified snippets', () => {
  it('a SearXNG result carries the note', async () => {
    const http = { get: async () => ({ status: 200, text: JSON.stringify({ results: [{ title: 'Deal', url: 'https://example.com/a', content: 'A$9' }] }) }) };
    const r = await searxngSearch('http://127.0.0.1:1', 'xbox', 3, { http });
    expect(r.ok).toBe(true);
    expect(r.result.note).toBe(SNIPPET_NOTE);
    expect(SNIPPET_NOTE).toMatch(/NOT verified/);
  });
});

describe('write_file reads the file back', () => {
  it('returns what is on disk, verified, for create and append', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-ws-'));
    const ws = new Workspace({ folder: () => dir, defaultDir: dir });
    const a = ws.write('report.txt', 'Alice owes 1650.50\n', 'create');
    expect(a).toMatchObject({ path: 'report.txt', verified: true, preview: 'Alice owes 1650.50\n' });
    const b = ws.write('report.txt', 'Bob owes 800\n', 'append');
    expect(b.verified).toBe(true);
    expect(b.preview).toBe('Alice owes 1650.50\nBob owes 800\n');
    expect(fs.readFileSync(path.join(dir, 'report.txt'), 'utf8')).toBe(b.preview);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('router reply parsing', () => {
  const names = ['web_search', 'web_read_page', 'calculator', 'usage_monitor'];
  it('finds the named tool, prefers the longer name, and treats none as no tool', () => {
    expect(pickToolName('calculator', names)).toBe('calculator');
    expect(pickToolName('The tool is web_read_page.', names)).toBe('web_read_page');
    expect(pickToolName('"usage_monitor"', names)).toBe('usage_monitor');
    expect(pickToolName('none', names)).toBe(null);
    expect(pickToolName('None.', names)).toBe(null);
    expect(pickToolName('I am not sure', names)).toBe(null);
    expect(pickToolName('', names)).toBe(null);
  });
});

describe('file tools help a model that guessed a path or asked for too little', () => {
  const setup = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-inv-'));
    fs.mkdirSync(path.join(dir, 'invoices'));
    for (const [n, c] of [['inv1.txt', 'INVOICE 1 Customer: Alice Amount: $1200.50 UNPAID'], ['inv2.txt', 'INVOICE 2 Customer: Bob Amount: $800 UNPAID'], ['inv3.txt', 'INVOICE 3 Customer: Alice Amount: $450 UNPAID']]) fs.writeFileSync(path.join(dir, 'invoices', n), c);
    return { dir, ctx: { files: new Workspace({ folder: () => dir, defaultDir: dir }) } };
  };
  const skill = (id) => LOCAL_SKILLS.find((s) => s.id === id);

  it('a phrase copied from the question as a folder name returns what is really there', async () => {
    const { dir, ctx } = setup();
    const r = await skill('list_files').execute({ folder: 'my workspace' }, ctx);
    expect(r.ok).toBe(true);
    expect(r.result.note).toContain('no folder called "my workspace"');
    expect(JSON.stringify(r.result.items)).toContain('invoices');
    const r2 = await skill('read_file').execute({ path: 'invoices.csv' }, ctx);
    expect(r2.error.message).toContain('invoices/');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('asking search_notes for 1 result still returns all three unpaid invoices', async () => {
    const { dir, ctx } = setup();
    const r = await skill('search_notes').execute({ query: 'unpaid invoices', maxResults: 1 }, ctx);
    expect(r.ok).toBe(true);
    expect(r.result.results.length).toBe(3);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('searching your files', () => {
  it('a plural question word finds the singular document, and a full result page warns that there may be more', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-stem-'));
    for (let i = 1; i <= 3; i += 1) fs.writeFileSync(path.join(dir, `i${i}.txt`), `INVOICE ${i} Customer: C${i} Amount: $${i}00 UNPAID`);
    const ctx = { files: new Workspace({ folder: () => dir, defaultDir: dir }), proc: { find: () => null } };
    const r = await LOCAL_SKILLS.find((x) => x.id === 'ask_files').execute({ question: 'invoices', maxPassages: 3 }, ctx);
    expect(r.ok).toBe(true);
    expect(r.result.passages.length).toBe(3);
    expect(r.result.note).toContain('There may be more matching passages');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('answers show what the tools actually returned', () => {
  it('the calculator line shows the expression and the result, so a wrong expression is visible', () => {
    expect(verifiedLine('calculator', {}, { expression: '4*65*8*5', formatted: '10400' })).toBe('Calculator: 4*65*8*5 = 10400');
    expect(verifiedLine('calculator', { value: 5, from: 'km', to: 'mi' }, { formatted: '5 km = 3.10686 mi' })).toContain('3.10686');
  });
  it('the usage line carries the real numbers, and unrelated tools add nothing', () => {
    const line = verifiedLine('usage_monitor', {}, { requests: 9, tokens: { input: 21070, output: 1482 }, memory: { usedGb: 7.3 } });
    expect(line).toContain('requests: 9');
    expect(line).toContain('tokens.input: 21070');
    expect(verifiedLine('web_search', {}, { results: [] })).toBe('Web search: NO results found');
  });
  it('a saved file and a failed tool are both shown, taken from the tool results', () => {
    expect(verifiedLine('write_file', {}, { path: 'report.txt', bytes: 40, verified: true })).toBe('Saved report.txt (40 bytes), read back and matched');
    expect(verifiedLine('write_file', {}, { path: 'report.txt', bytes: 40 })).toBe(null);
  });
  it('the footer lists each line once and is empty when nothing was checked', () => {
    expect(verifiedFooter({ verified: ['Calculator: 1+1 = 2', 'Calculator: 1+1 = 2'] })).toBe('\n\n---\nChecked by tools:\n- Calculator: 1+1 = 2');
    expect(verifiedFooter({})).toBe('');
  });
});

describe('sum_records totals invoices exactly and shows what it could not read', () => {
  const run = (files, args = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-rec-'));
    for (const [n, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, n)), { recursive: true }); fs.writeFileSync(path.join(dir, n), c); }
    const ws = new Workspace({ folder: () => dir, defaultDir: dir });
    const r = LOCAL_SKILLS.find((s) => s.id === 'sum_records').execute(args, { files: { resolve: (p, o) => ws.resolve(p, o), list: (p, n) => ws.list(p, n), textFiles: (p, o) => ws.textFiles(p, o) } });
    return Promise.resolve(r).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
  };
  it('totals unpaid only, per customer, in whole cents (paid excluded)', async () => {
    const r = await run({
      'invoices/inv1.txt': 'INVOICE 1 Customer: Alice Amount: $1200.50 UNPAID',
      'invoices/inv2.txt': 'INVOICE 2 Customer: Bob Amount: $800 UNPAID',
      'invoices/inv3.txt': 'INVOICE 3 Customer: Alice Amount: $450 UNPAID',
      'invoices/inv4.txt': 'INVOICE 4 Customer: Carol Amount: $3,000 PAID',
    }, { status: 'unpaid' });
    expect(r.ok).toBe(true);
    expect(r.result.total).toBe(2450.5);
    expect(r.result.byCustomer).toEqual([{ customer: 'Alice', total: 1650.5 }, { customer: 'Bob', total: 800 }]);
    expect(r.result.complete).toBe(true);
    expect(r.result.unclear).toEqual([]);
  });
  it('multi-line records and "Status: Paid" wording', async () => {
    const r = await run({ 'a.txt': 'Invoice A\nClient name\nCustomer: Dana Lee\nStatus: Paid\nTotal: $99.99\n', 'b.txt': 'Customer: Dana Lee\nStatus: Outstanding\nTotal: AU$1,000.10\n' }, { status: 'unpaid' });
    expect(r.result.total).toBe(1000.1);
    expect(r.result.byCustomer).toEqual([{ customer: 'Dana Lee', total: 1000.1 }]);
  });
  it('missing amount, missing status and conflicting amounts are listed, not guessed, and make the total incomplete', async () => {
    const r = await run({
      'ok.txt': 'Customer: Eve Amount: $10 UNPAID',
      'noamount.txt': 'Customer: Frank UNPAID',
      'nostatus.txt': 'Customer: Gus Amount: $5',
      'two.txt': 'Customer: Hal Amount: $5 Total: $7 UNPAID',
      'both.txt': 'Customer: Ivy Amount: $5 PAID UNPAID',
      'nocust.txt': 'Amount: $5 UNPAID',
    }, { status: 'unpaid' });
    expect(r.result.total).toBe(10);
    expect(r.result.complete).toBe(false);
    expect(r.result.unclear.map((u) => u.file).sort()).toEqual(['both.txt', 'nocust.txt', 'noamount.txt', 'nostatus.txt', 'two.txt'].sort());
    expect(r.result.note).toMatch(/INCOMPLETE/);
    expect(verifiedLine('sum_records', {}, r.result)).toMatch(/INCOMPLETE: 5 file/);
  });
  it('status any totals everything; an empty folder is a failure', async () => {
    expect((await run({ 'a.txt': 'Customer: A Amount: $1.10', 'b.txt': 'Customer: B Amount: $2.20' }, { status: 'any' })).result.total).toBe(3.3);
    const e = await run({ 'x.bin': 'nope' }).catch((x) => x);
    expect(e.ok).toBe(false);
  });
});

describe('an answer that claims a saved file without write_file is flagged', () => {
  const claim = 'The "report.txt" file has been saved in your "invoices" folder with the summary details.';
  it('flags a save claim when no file was written, and stays quiet when one was', () => {
    expect(verifiedFooter({ verified: ['Records total (unpaid): 2450.50 from 3 file(s)'] }, claim)).toMatch(/NOT CHECKED: .*Nothing was saved/);
    expect(verifiedFooter({ verified: ['Saved report.txt (40 bytes), read back and matched'] }, claim)).not.toMatch(/NOT CHECKED/);
    expect(verifiedFooter({}, 'The total unpaid is $2,450.50.')).toBe('');
  });
});

describe('a requested file that was never written is flagged, and a phrase naming a folder finds it', () => {
  it('flags the request even when the reply does not say "saved"', () => {
    expect(verifiedFooter({ verified: ['Records total (unpaid): 10.00 from 1 file(s)'] }, 'Report.txt: total is 10.', 'Work out the unpaid total. Save a short report to report.txt.')).toMatch(/NOT CHECKED/);
    expect(verifiedFooter({ verified: ['Records total (unpaid): 10.00 from 1 file(s)'] }, 'Total is 10.', 'Who owes me the most?')).not.toMatch(/NOT CHECKED/);
  });
  it('sum_records uses the one real folder a phrase names, and says so', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-fold-'));
    fs.mkdirSync(path.join(dir, 'invoices')); fs.mkdirSync(path.join(dir, 'notes'));
    fs.writeFileSync(path.join(dir, 'invoices', 'a.txt'), 'Customer: Zed Amount: $5 UNPAID');
    const ws = new Workspace({ folder: () => dir, defaultDir: dir });
    const ctx = { files: { resolve: (p, o) => ws.resolve(p, o), list: (p, n) => ws.list(p, n), textFiles: (p, o) => ws.textFiles(p, o) } };
    const skill = LOCAL_SKILLS.find((s) => s.id === 'sum_records');
    const r = await skill.execute({ folder: 'invoices folder', status: 'unpaid' }, ctx);
    expect(r.result.total).toBe(5);
    expect(r.result.note).toMatch(/no folder called "invoices folder"; this used the folder "invoices"/);
    const bad = await skill.execute({ folder: 'taxes', status: 'unpaid' }, ctx);
    expect(bad.ok).toBe(false);
    expect(bad.error.message).toContain('invoices/');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('sum_records saves the report itself, built from the computed result', () => {
  const setup = (files) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-save-'));
    for (const [n, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, n)), { recursive: true }); fs.writeFileSync(path.join(dir, n), c); }
    const ws = new Workspace({ folder: () => dir, defaultDir: dir });
    return { dir, ctx: { files: { resolve: (p, o) => ws.resolve(p, o), list: (p, n) => ws.list(p, n), textFiles: (p, o) => ws.textFiles(p, o), write: (p, c, m) => ws.write(p, c, m) } } };
  };
  const skill = LOCAL_SKILLS.find((s) => s.id === 'sum_records');
  it('writes report.txt with the real totals, reads it back, and the footer has no NOT CHECKED', async () => {
    const { dir, ctx } = setup({ 'invoices/1.txt': 'Customer: Alice Amount: $1200.50 UNPAID', 'invoices/2.txt': 'Customer: Bob Amount: $800 UNPAID', 'invoices/3.txt': 'Customer: Alice Amount: $450 UNPAID', 'invoices/4.txt': 'Customer: Carol Amount: $3,000 PAID' });
    const r = await skill.execute({ folder: 'invoices', status: 'unpaid', saveTo: 'report.txt' }, ctx);
    const onDisk = fs.readFileSync(path.join(dir, 'report.txt'), 'utf8');
    expect(onDisk).toContain('Total: 2450.50');
    expect(onDisk).toContain('- Alice: 1650.50');
    expect(onDisk).toContain('- Bob: 800.00');
    expect(onDisk).not.toContain('Carol');
    expect(r.result.saved).toMatchObject({ path: 'report.txt', verified: true });
    const line = verifiedLine('sum_records', {}, r.result);
    expect(line).toMatch(/Saved report\.txt \(\d+ bytes\)/);
    expect(verifiedFooter({ verified: [line] }, 'Saved.', 'Save a report to report.txt')).not.toMatch(/NOT CHECKED/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('an incomplete total says so inside the saved report; a name clash is reported as not saved', async () => {
    const { dir, ctx } = setup({ 'a.txt': 'Customer: A Amount: $10 UNPAID', 'b.txt': 'Customer: B UNPAID', 'report.txt': 'mine' });
    const r = await skill.execute({ status: 'unpaid', saveTo: 'out.txt' }, ctx);
    expect(fs.readFileSync(path.join(dir, 'out.txt'), 'utf8')).toMatch(/INCOMPLETE: 2 file\(s\)[\s\S]*- b\.txt: no "amount" amount found/);
    const clash = await skill.execute({ status: 'unpaid', saveTo: 'report.txt' }, ctx);
    expect(clash.result.saved).toBeUndefined();
    expect(clash.result.saveError).toMatch(/NOT saved: report\.txt already exists/);
    expect(fs.readFileSync(path.join(dir, 'report.txt'), 'utf8')).toBe('mine');
    expect(verifiedFooter({ verified: [verifiedLine('sum_records', {}, clash.result)] }, '', 'save to report.txt')).toMatch(/NOT CHECKED/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('an echoed evidence footer is not read as a new save claim', () => {
  it('text after "Checked by tools" is ignored when looking for a claim', () => {
    const echoed = 'Alice owes the most.\n\n---\nChecked by tools:\n- Records total (unpaid): 2450.50 from 3 file(s); Saved report.txt (99 bytes), read back and matched';
    expect(verifiedFooter({}, echoed, 'Who owes me the most?')).toBe('');
  });
});

describe('records name the customer with the usual labels', () => {
  it('Client:, Bill to: and Customer: all work; a missing name is still unclear', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-lab-'));
    fs.writeFileSync(path.join(dir, 'a.txt'), 'Client: Dana Lee\nStatus: Outstanding\nTotal: AU$1,000.10\n');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'Bill to: Evan Cole\nAmount: $250\nOVERDUE\n');
    fs.writeFileSync(path.join(dir, 'c.txt'), 'Amount: $40 UNPAID\n');
    const ws = new Workspace({ folder: () => dir, defaultDir: dir });
    const { totalRecords } = await import('../src/builtin/local/records.js');
    const r = totalRecords(ws.textFiles('.').files, { status: 'unpaid' });
    expect(r.total).toBe(1250.1);
    expect(r.unclear).toEqual([{ file: 'c.txt', reason: 'no customer name found' }]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('evidence lines are written by the program only', () => {
  it('removes a footer a model wrote, and a footer copied into earlier answers', async () => {
    const { stripEvidence, cleanHistory } = await import('../src/chat.js');
    const fake = 'About $1300.\n\n---\nChecked by tools:\n- Calculator: (4*65*8)*5 = 13000';
    expect(stripEvidence(fake)).toBe('About $1300.');
    expect(stripEvidence('No footer here.')).toBe('No footer here.');
    const h = cleanHistory([{ role: 'user', content: 'q' }, { role: 'assistant', content: fake }]);
    expect(h[1].content).toBe('About $1300.');
    expect(h[0].content).toBe('q');
  });
});

describe('the calculator expression is checked against the numbers in the question', () => {
  it('flags a dropped count, accepts a complete sum, and ignores money formatting', async () => {
    const { unusedNumbers } = await import('../src/chat.js');
    expect(unusedNumbers('Two painters charge $50 per hour and work six hours a day. What do they cost per day?', '50*6')).toEqual([2]);
    expect(unusedNumbers('Two painters charge $50 per hour and work six hours a day. What do they cost per day?', '2*50*6')).toEqual([]);
    expect(unusedNumbers('Three carpenters work at $65 per hour for eight hours a day.', '(3*$65*8)')).toEqual([]);
    expect(unusedNumbers('What is $1,200.50 plus 800?', '1200.5 + 800')).toEqual([]);
    expect(unusedNumbers('What is 17% of 2,340?', '2340 * 0.17')).toEqual([]);
    expect(unusedNumbers('What is 17% of 2,340?', '17% * 2340')).toEqual([]);
    expect(unusedNumbers('What is 8% of 2,340?', '2340 * 0.17')).toEqual([8]);
    expect(verifiedLine('calculator', {}, { expression: '50*6', formatted: '300', unusedInQuestion: [2] })).toMatch(/CHECK: the question also has 2/);
  });
});

describe('a streamed answer never carries a model-written evidence block', () => {
  const run = async (pieces) => { const { evidenceGuard } = await import('../src/chat.js'); const g = evidenceGuard(); return pieces.map((p) => g.push(p)).join('') + g.flush(); };
  it('drops the block however the stream splits it, and keeps ordinary text intact', async () => {
    const text = 'About $1300.\n\n---\nChecked by tools:\n- Calculator: 4*65*8*5 = 13000';
    expect(await run([text])).toBe('About $1300.');
    for (let n = 1; n < 9; n += 1) expect(await run(text.match(new RegExp(`[\\s\\S]{1,${n}}`, 'g')))).toBe('About $1300.');
    const plain = 'Line one.\n- a bullet\n---\nA rule, then text.\nDone';
    expect(await run([plain])).toBe(plain);
    for (let n = 1; n < 7; n += 1) expect(await run(plain.match(new RegExp(`[\\s\\S]{1,${n}}`, 'g')))).toBe(plain);
    expect(await run(['Ends with a newline\n'])).toBe('Ends with a newline\n');
  });
});

describe('web_search never reports a silent empty success', () => {
  const searx = (results) => ({ get: async (u) => (String(u).includes('/search') ? { status: 200, text: JSON.stringify({ results }) } : { status: 200, text: '<html></html>' }) });
  const run = async (http, config) => { const { webSearch } = await import('../src/builtin/webSearch.js'); return webSearch.execute({ query: 'latest stable version of Node.js' }, { http, config, run: { sourceUrls: new Set() } }); };
  it('an empty private tier and an empty built-in tier say NO results, in plain words', async () => {
    const { NO_RESULTS_NOTE } = await import('../src/builtin/webSearch.js');
    const r = await run(searx([]), { searxngUrl: 'http://127.0.0.1:1', builtinSearchUrl: 'http://127.0.0.1:2/html/' });
    expect(r.ok).toBe(true);
    expect(r.result.results).toEqual([]);
    expect(r.result.note).toBe(NO_RESULTS_NOTE);
    expect(NO_RESULTS_NOTE).toMatch(/NO results[\s\S]*Do not answer as if you had searched/);
  });
  it('a real result from the private tier is returned as before, with the snippets note', async () => {
    const { SNIPPET_NOTE } = await import('../src/builtin/webSearch.js');
    const r = await run(searx([{ title: 'Node.js', url: 'https://nodejs.org/en', content: 'Download Node.js' }]), { searxngUrl: 'http://127.0.0.1:1', builtinSearchUrl: '' });
    expect(r.result).toMatchObject({ provider: 'searxng', note: SNIPPET_NOTE });
    expect(r.result.results).toHaveLength(1);
  });
  it('an empty private tier falls through to the built-in tier, which can still answer', async () => {
    const html = '<a class="result__a" href="https://nodejs.org/en">Node.js</a><a class="result__snippet">Download</a>';
    const http = { get: async (u) => (String(u).includes('/search') ? { status: 200, text: JSON.stringify({ results: [] }) } : { status: 200, text: html }) };
    const r = await run(http, { searxngUrl: 'http://127.0.0.1:1', builtinSearchUrl: 'http://127.0.0.1:2/html/' });
    expect(r.result.provider).toBe('builtin');
    expect(r.result.results[0].url).toBe('https://nodejs.org/en');
  });
});

describe('a tool call written as text is run, or hidden, never shown as JSON', () => {
  const names = ['calculator', 'web_search'];
  it('runs a valid text call for an offered tool, in the shapes small models use', async () => {
    const { parseTextToolCall } = await import('../src/chat.js');
    expect(parseTextToolCall('{"name":"calculator","parameters":{"expression":"17%*2340"}}', names)).toMatchObject({ function: { name: 'calculator', arguments: '{"expression":"17%*2340"}' } });
    expect(parseTextToolCall('[{"name": "web_search", "arguments": {"query": "node version"}}]{"result": 1}', names).function.name).toBe('web_search');
    expect(parseTextToolCall('<|tool_call|>{"name":"calculator","arguments":"{\\"expression\\":\\"2+2\\"}"}', names).function.arguments).toBe('{"expression":"2+2"}');
  });
  it('refuses a tool that was not offered, missing or broken arguments, and ordinary JSON answers', async () => {
    const { parseTextToolCall, looksLikeToolCall } = await import('../src/chat.js');
    expect(parseTextToolCall('{"name":"define_api","parameters":{"query":"API"}}', names)).toBeNull();
    expect(parseTextToolCall('[{"name": "web_search", "function": {"description": "Search"}}]', names)).toBeNull();
    expect(parseTextToolCall('{"name":"calculator","parameters{"}}', names)).toBeNull();
    expect(looksLikeToolCall('{"name":"calculator","parameters{"}}')).toBe(true);
    expect(looksLikeToolCall('{"name":"define_api","parameters":{"query":"API"}}')).toBe(true);
    expect(looksLikeToolCall('{"name": "Ada", "age": 36}')).toBe(false);
    expect(looksLikeToolCall('The answer is {"name":"calculator","parameters":{}}')).toBe(false);
  });
});

describe('the evidence line states what search really returned', () => {
  it('says NO results when nothing came back, and adds nothing when something did', () => {
    expect(verifiedLine('web_search', { query: 'latest stable version of Node.js' }, { results: [] })).toBe('Web search for "latest stable version of Node.js": NO results found');
    expect(verifiedLine('web_search', { query: 'xbox' }, { results: [{ title: 'a', url: 'https://a.example', snippet: 's' }] })).toBe(null);
  });
  it('a tool call nested under function is still recognised as a tool call', async () => {
    const { looksLikeToolCall } = await import('../src/chat.js');
    expect(looksLikeToolCall('[{"name": "web_search", "function": {"description": "Search the web.", "parameters": {"query": "x"}}}]')).toBe(true);
  });
});
