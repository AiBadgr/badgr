/**
 * The ten local skills (PR 2124, R6-R17), driven through the real HTTP gateway on a brand-new install. Helper programs (PDF text,
 * OCR, speech) are small fake executables on a private PATH; everything else is real: the folder confinement, the OS sandbox, SQLite,
 * the calculator and the request log.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
import { LOCAL_SKILLS } from '../src/builtin/local/skills.js';

const machine = { hostname: 'box', platform: 'linux', release: '6', arch: 'x64', cpu: { model: 'cpu', cores: 4 }, memory: { totalBytes: 8e9, freeBytes: 1e8, availableBytes: 2e9 }, gpus: [], accelerator: 'cpu' };
let ollama, app, base, dir, ws, bin, key, visionCaps, chatBodies;

function listen(handler) {
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => (body += c));
    req.on('end', () => { const [s, j] = handler({ url: req.url, body: body ? JSON.parse(body) : null }); res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, url: `http://127.0.0.1:${server.address().port}` })));
}
const mgmt = (p, { method = 'GET', body } = {}) => fetch(base + p, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const call = async (id, args = {}) => { const r = await fetch(`${base}/v1/capabilities/${id}/invoke`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ arguments: args }) }); return { status: r.status, ...(await r.json()) }; };
// Windows can neither run a shebang script nor create symlinks without elevated rights, so the tests that need those are skipped there.
const NO_SHEBANG_OR_SYMLINK = process.platform === 'win32';
// Windows needs elevated rights for file symlinks (directory junctions work), so a link that cannot be made is left out of the check instead of skipping it.
const link = (target, at, dir = false) => { try { fs.symlinkSync(target, at, dir && process.platform === 'win32' ? 'junction' : undefined); return true; } catch (e) { if (e.code === 'EPERM') return false; throw e; } };
const script = (name, body) => { fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 }); };

async function start({ programs = true } = {}) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-skills-'));
  ws = path.join(dir, 'my-files'); fs.mkdirSync(ws);
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-bin-'));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ workspaceFolder: ws, hosted: { enabled: false } }));   // a brand-new install otherwise; no hosted contact in these tests
  if (programs) {
    script('pdftotext', 'for last; do :; done; case "$(for a; do f=$a; done; echo $f)" in -) ;; esac; f=""; for a in "$@"; do case "$a" in *.pdf) f="$a";; esac; done; if echo "$f" | grep -q scan; then exit 0; fi; echo "Invoice total is 1234 euros. Page text from $(basename "$f")"');
    script('pdftoppm', 'for last; do :; done; : > "${last}-1.png"; : > "${last}-2.png"');
    script('tesseract', 'echo "OCR TEXT from scanned page"');
    script('espeak-ng', 'while [ "$1" != "-w" ]; do shift; done; echo RIFFfake > "$2"');
    script('whisper-cli', 'echo " hello from the recording"');
    fs.mkdirSync(path.join(dir, 'models', 'whisper'), { recursive: true }); fs.writeFileSync(path.join(dir, 'models', 'whisper', 'ggml-test.bin'), 'x');
  }
  app = createLocalServer({ configDir: dir, ollama: new OllamaClient(ollama.url), detect: async () => machine, machineId: null, programDirs: [bin], searchHealthOnStart: false, hostedFetch: async () => { throw new Error('offline'); } });
  base = `http://127.0.0.1:${(await app.listen(0)).port}`;
  key = (await (await mgmt('/api/clients', { method: 'POST', body: { label: 'App' } })).json()).key;
}

beforeEach(async () => {
  visionCaps = ['completion', 'vision']; chatBodies = [];
  ollama = await listen((c) => {
    if (c.url === '/api/show') return [200, { capabilities: visionCaps }];
    if (c.url === '/api/ps') return [200, { models: [{ name: 'llava', size: 1 }] }];
    if (c.url === '/api/tags') return [200, { models: [{ name: 'llava', size: 1, details: {} }] }];
    if (c.url === '/api/version') return [200, { version: '0.5.1' }];
    if (c.url === '/v1/chat/completions') { chatBodies.push(c.body); return [200, { choices: [{ message: { role: 'assistant', content: 'A red square on a white background.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 9 } }]; }
    return [404, {}];
  });
  await start();
});
afterEach(async () => { await app.close(); await new Promise((r) => ollama.server.close(r)); });

describe('R17 out of the box', () => {
  it('a brand-new install has every local tool on, by name', async () => {
    const caps = (await (await mgmt('/api/capabilities')).json()).capabilities;
    for (const s of LOCAL_SKILLS) expect(caps.find((c) => c.id === s.id), s.id).toMatchObject({ enabled: true, title: s.title, source: 'builtin' });
    expect(LOCAL_SKILLS.map((s) => s.title)).toEqual(expect.arrayContaining(['Ask your files', 'Run code', 'Read PDFs and scans', 'Search your notes', 'Calculator and units', 'Speech to text', 'Text to speech', 'Understand images', 'Query a database', 'Usage and cost monitor']));
  });
  async function restartOn(files) {
    await app.close();
    for (const [name, value] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
    app = createLocalServer({ configDir: dir, ollama: new OllamaClient(ollama.url), detect: async () => machine, machineId: null, programDirs: [bin], searchHealthOnStart: false, hostedFetch: async () => { throw new Error('offline'); } });
    base = `http://127.0.0.1:${(await app.listen(0)).port}`;
    return (await (await mgmt('/api/capabilities')).json()).capabilities;
  }
  it('an existing install gets the local tools on, except any it switched off itself, which stay off through restarts', async () => {
    let caps = await restartOn({ 'capabilities.json': { web_search: { permissions: ['network:http'] }, calculator: { permissions: [], declined: true }, run_code: { permissions: [], declined: true } } });
    const on = (c) => caps.filter((x) => x.enabled).map((x) => x.id);
    expect(on(caps)).toContain('ask_files'); expect(on(caps)).toContain('usage_monitor'); expect(on(caps)).toContain('web_search');
    expect(on(caps)).not.toContain('calculator'); expect(on(caps)).not.toContain('run_code');
    caps = await restartOn({});   // a restart changes nothing
    expect(on(caps)).not.toContain('calculator'); expect(on(caps)).not.toContain('run_code'); expect(on(caps)).toContain('ask_files');
    expect(await call('calculator', { expression: '1+1' })).toMatchObject({ ok: false, error: { code: 'capability_disabled' } });
  });
  it('a tool the user switches off in the app stays off after a restart, and one they switch on stays on', async () => {
    await mgmt('/api/capabilities/search_notes/disable', { method: 'POST' });
    let caps = await restartOn({});
    expect(caps.find((c) => c.id === 'search_notes').enabled).toBe(false);
    await mgmt('/api/capabilities/search_notes/enable', { method: 'POST' });
    caps = await restartOn({});
    expect(caps.find((c) => c.id === 'search_notes').enabled).toBe(true);
  });
  it('can be switched off and then refuses to run', async () => {
    await mgmt('/api/capabilities/calculator/disable', { method: 'POST' });
    expect(await call('calculator', { expression: '1+1' })).toMatchObject({ ok: false, error: { code: 'capability_disabled' } });
  });
  it('the chosen folder is a validated setting', async () => {
    expect((await mgmt('/api/settings', { method: 'PUT', body: { workspaceFolder: '/' } })).status).toBe(400);
    expect((await mgmt('/api/settings', { method: 'PUT', body: { workspaceFolder: 'relative/dir' } })).status).toBe(400);
    expect((await mgmt('/api/settings', { method: 'PUT', body: { workspaceFolder: ws } })).status).toBe(200);
  });
  it('with no folder chosen it uses its own folder inside the Badgr Local config folder, created on first use', async () => {
    await mgmt('/api/settings', { method: 'PUT', body: { workspaceFolder: '' } });
    expect((await call('list_files')).result.items).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'workspace'))).toBe(true);
  });
});

describe('R6, R9 folder confinement and file read/write', () => {
  it('lists, reads in parts and writes inside the folder', async () => {
    expect(await call('write_file', { path: 'notes/a.md', content: 'line1\nline2\nline3\n' })).toMatchObject({ ok: true, result: { path: path.join('notes', 'a.md'), mode: 'create' } });
    expect((await call('list_files')).result.items.map((i) => i.name)).toEqual(['notes']);
    expect((await call('list_files', { folder: 'notes' })).result.items[0]).toMatchObject({ name: 'a.md', type: 'file', bytes: 18 });
    expect((await call('read_file', { path: 'notes/a.md', startLine: 2 })).result).toMatchObject({ text: '2: line2\n3: line3', startLine: 2 });
    // A final newline ends the last line: three lines, not four. (A model told "4" repeats it to the user.)
    expect((await call('read_file', { path: 'notes/a.md' })).result.totalLines).toBe(3);
    expect((await call('write_file', { path: 'notes/no-newline.txt', content: 'a\nb' })).ok).toBe(true);
    expect((await call('read_file', { path: 'notes/no-newline.txt' })).result.totalLines).toBe(2);
    expect((await call('write_file', { path: 'notes/empty.txt', content: '' })).ok).toBe(true);
    expect((await call('read_file', { path: 'notes/empty.txt' })).result.totalLines).toBe(0);
    expect(await call('write_file', { path: 'notes/a.md', content: 'x' })).toMatchObject({ ok: false, error: { code: 'already_exists' } });
    expect((await call('write_file', { path: 'notes/a.md', content: 'new', mode: 'overwrite' })).ok).toBe(true);
    expect((await call('write_file', { path: 'notes/a.md', content: ' more', mode: 'append' })).ok).toBe(true);
    expect(fs.readFileSync(path.join(ws, 'notes', 'a.md'), 'utf8')).toBe('new more');
  });
  it('refuses ..  absolute paths, links that leave the folder, hidden files and a folder given as a file', async () => {
    fs.writeFileSync(path.join(dir, 'secret.txt'), 'top secret');
    const dirLink = link(dir, path.join(ws, 'link'), true);
    const fileLink = link(path.join(dir, 'secret.txt'), path.join(ws, 'linked.txt'));
    for (const p of ['../secret.txt', '/etc/passwd', ...(dirLink ? ['link/secret.txt'] : []), ...(fileLink ? ['linked.txt'] : []), 'a/../../secret.txt']) expect(await call('read_file', { path: p }), p).toMatchObject({ ok: false, error: { code: expect.stringMatching(/path_outside_folder|not_found/) } });
    for (const p of ['../evil.txt', '/tmp/evil.txt', ...(dirLink ? ['link/evil.txt'] : []), '.hidden', '.']) expect(await call('write_file', { path: p, content: 'x' }), p).toMatchObject({ ok: false });
    expect(fs.existsSync(path.join(dir, 'evil.txt'))).toBe(false);
    expect(await call('list_files', { folder: '..' })).toMatchObject({ ok: false, error: { code: 'path_outside_folder' } });
    expect(await call('read_file', { path: '.' })).toMatchObject({ ok: false });
  });
  it('does not read binary files as text', async () => {
    fs.writeFileSync(path.join(ws, 'b.bin'), Buffer.from([1, 2, 0, 3]));
    expect(await call('read_file', { path: 'b.bin' })).toMatchObject({ ok: false, error: { code: 'not_text' } });
  });
});

describe('R7, R11 questions and search over your own files', () => {
  beforeEach(() => {
    fs.mkdirSync(path.join(ws, 'notes'));
    fs.writeFileSync(path.join(ws, 'notes', 'trip.md'), '# Lisbon trip\nWe booked flights to Lisbon in March.\nThe hotel costs 120 euros per night.\n');
    fs.writeFileSync(path.join(ws, 'notes', 'garden.md'), '# Garden\nTomatoes need watering twice a week.\n');
    fs.writeFileSync(path.join(ws, 'budget.csv'), 'item,cost\nrent,900\nflights,300\n');
    fs.writeFileSync(path.join(ws, 'invoice.pdf'), '%PDF fake');
  });
  it('ask_files returns the matching passage with file and lines, and says so when nothing matches', async () => {
    const r = await call('ask_files', { question: 'how much is the hotel per night in Lisbon?' });
    expect(r.result.passages[0]).toMatchObject({ file: path.join('notes', 'trip.md'), lines: expect.stringMatching(/^1-/) });
    expect(r.result.passages[0].text).toMatch(/120 euros/);
    const none = await call('ask_files', { question: 'quantum chromodynamics lattice' });
    expect(none.result.passages).toEqual([]);
    expect(none.result.note).toMatch(/Nothing/);
  });
  it.skipIf(NO_SHEBANG_OR_SYMLINK)('reads PDFs through pdftotext, and sees edits to a file straight away', async () => {
    expect((await call('ask_files', { question: 'invoice total euros' })).result.passages[0].file).toBe('invoice.pdf');
    fs.writeFileSync(path.join(ws, 'notes', 'garden.md'), '# Garden\nThe zucchini harvest was enormous.\n');
    expect((await call('ask_files', { question: 'zucchini harvest' })).result.passages[0].file).toBe(path.join('notes', 'garden.md'));
  });
  it('search_notes ranks files and gives a title and snippet', async () => {
    const r = (await call('search_notes', { query: 'tomatoes watering' })).result;
    expect(r.results[0]).toMatchObject({ file: path.join('notes', 'garden.md'), title: 'Garden' });
    expect(r.results[0].snippet).toMatch(/Tomatoes/);
    expect(r.results.map((x) => x.file)).not.toContain('invoice.pdf');
  });
  it('never indexes hidden folders or links that leave the folder', async () => {
    fs.mkdirSync(path.join(ws, '.private')); fs.writeFileSync(path.join(ws, '.private', 'x.md'), 'hidden unicorn');
    fs.writeFileSync(path.join(dir, 'outside.md'), 'outside unicorn'); link(dir, path.join(ws, 'out'), true);
    expect((await call('search_notes', { query: 'unicorn' })).result.results).toEqual([]);
  });
});

describe('R12 calculator and units', () => {
  it('calculates exactly and converts units', async () => {
    expect((await call('calculator', { expression: '(12.5*4)/3 + sqrt(144)' })).result.formatted).toBe('28.6666666667');
    expect((await call('calculator', { expression: '20% * 50' })).result.result).toBe(10);
    expect((await call('calculator', { value: 100, from: 'km', to: 'mi' })).result.formatted).toBe('100 km = 62.1371192237 mi');
    expect((await call('calculator', { value: 100, from: 'F', to: 'C' })).result.result).toBeCloseTo(37.7778, 3);
    expect((await call('calculator', { value: 1, from: 'GiB', to: 'MB' })).result.result).toBeCloseTo(1073.741824, 6);
  });
  it('refuses code-looking input, division by zero and mixed units', async () => {
    for (const e of ['process.exit()', 'require("fs")', '1/0', '2+', '(((((']) expect((await call('calculator', { expression: e })).error.code, e).toBe('calculation_error');
    expect((await call('calculator', { value: 1, from: 'kg', to: 'm' })).error.message).toMatch(/cannot be converted/);
  });
});

describe('R8 sandboxed code', () => {
  it('runs Python and JavaScript with no network and no view of the user\'s files, and stops runaway code', async () => {
    const caps = (await (await mgmt('/api/capabilities')).json()).capabilities;
    const ready = caps.find((c) => c.id === 'run_code').ready;
    fs.writeFileSync(path.join(ws, 'private.txt'), 'private data');
    if (!ready) {   // a machine without user namespaces must refuse, never run unsandboxed
      expect(await call('run_code', { language: 'python', code: 'print(1)' })).toMatchObject({ ok: false, error: { code: 'sandbox_unavailable' } });
      return;
    }
    const py = (await call('run_code', { language: 'python', code: 'import os\nprint(sum(range(10)))\nprint(os.path.exists("' + ws + '/private.txt"), os.path.exists("/home"))' })).result;
    expect(py).toMatchObject({ exitCode: 0, timedOut: false });
    expect(py.stdout).toBe(`45\nFalse False\n`);
    const net = (await call('run_code', { language: 'python', code: 'import socket\ntry:\n  socket.create_connection(("127.0.0.1", 80), 1)\n  print("CONNECTED")\nexcept OSError as e:\n  print("blocked")' })).result;
    expect(net.stdout.trim()).toBe('blocked');
    const js = (await call('run_code', { language: 'javascript', code: 'console.log(6*7); try { require("fs").readFileSync("/etc/passwd"); } catch (e) { console.log(e.code); }' })).result;
    expect(js.stdout).toBe('42\nERR_ACCESS_DENIED\n');
    const loop = (await call('run_code', { language: 'python', code: 'while True: pass', timeoutSeconds: 1 })).result;
    expect(loop).toMatchObject({ timedOut: true });
    expect((await call('run_code', { language: 'python', code: 'raise SystemExit(3)' })).result).toMatchObject({ exitCode: 3 });
    expect((await call('run_code', { language: 'ruby', code: 'puts 1' })).ok).toBe(false);
    // a final bare expression is shown like in a notebook, and a program that prints nothing is told so instead of looking like an answer
    expect((await call('run_code', { language: 'python', code: 'primes = [2, 3, 5, 7]\nsum(primes)' })).result.stdout).toBe('17\n');
    expect((await call('run_code', { language: 'python', code: 'x = 41 + 1' })).result.note).toMatch(/printed nothing/);
    expect((await call('run_code', { language: 'javascript', code: '6 * 7' })).result.note).toMatch(/printed nothing/);
  }, 60000);
});

describe('R10 PDFs and scans', () => {
  beforeEach(() => { fs.writeFileSync(path.join(ws, 'doc.pdf'), '%PDF'); fs.writeFileSync(path.join(ws, 'scan.pdf'), '%PDF'); fs.writeFileSync(path.join(ws, 'photo.png'), 'png'); });
  it.skipIf(NO_SHEBANG_OR_SYMLINK)('reads the text layer, and uses OCR for a scanned PDF and for an image', async () => {
    expect((await call('read_document', { path: 'doc.pdf' })).result).toMatchObject({ via: 'text_layer', text: expect.stringContaining('Invoice total is 1234 euros') });
    expect((await call('read_document', { path: 'scan.pdf' })).result).toMatchObject({ via: 'ocr', text: expect.stringContaining('OCR TEXT') });
    expect((await call('read_document', { path: 'photo.png' })).result).toMatchObject({ via: 'ocr', text: expect.stringContaining('OCR TEXT') });
  });
  it('says exactly what to install when a program is missing, and never invents text', async () => {
    await app.close(); fs.rmSync(path.join(bin, 'tesseract')); fs.rmSync(path.join(bin, 'pdftotext'));
    app = createLocalServer({ configDir: dir, ollama: new OllamaClient(ollama.url), detect: async () => machine, machineId: null, programDirs: [bin], searchHealthOnStart: false });
    base = `http://127.0.0.1:${(await app.listen(0)).port}`;
    key = (await (await mgmt('/api/clients', { method: 'POST', body: { label: 'App' } })).json()).key;
    expect((await call('read_document', { path: 'doc.pdf' })).error).toMatchObject({ code: expect.stringMatching(/tool_missing|needs_ocr/), message: expect.stringMatching(/poppler|Tesseract/) });
    expect((await call('read_document', { path: 'photo.png' })).error).toMatchObject({ code: 'tool_missing', message: expect.stringMatching(/Tesseract/) });
    const caps = (await (await mgmt('/api/capabilities')).json()).capabilities;
    expect(caps.find((c) => c.id === 'read_document')).toMatchObject({ ready: false, setupNote: expect.stringMatching(/pdftotext/) });
  });
  it('refuses documents outside the folder and unsupported types', async () => {
    expect((await call('read_document', { path: '../x.pdf' })).error.code).toBe('path_outside_folder');
    fs.writeFileSync(path.join(ws, 'a.docx'), 'x');
    expect((await call('read_document', { path: 'a.docx' })).error.code).toBe('unsupported_document');
  });
});

describe('R13 speech', () => {
  it.skipIf(NO_SHEBANG_OR_SYMLINK)('transcribes a recording and speaks text into a file in the folder', async () => {
    fs.writeFileSync(path.join(ws, 'memo.wav'), 'RIFF');
    expect((await call('speech_to_text', { path: 'memo.wav' })).result).toMatchObject({ text: 'hello from the recording' });
    const said = (await call('text_to_speech', { text: 'Good morning' })).result;
    expect(said).toMatchObject({ engine: 'espeak-ng', bytes: expect.any(Number) });
    expect(fs.existsSync(path.join(ws, said.path))).toBe(true);
    expect((await call('text_to_speech', { text: 'x', path: '../out.wav' })).error.code).toBe('path_outside_folder');
  });
  it('reports a missing engine or model plainly', async () => {
    await app.close(); fs.rmSync(path.join(bin, 'espeak-ng')); fs.rmSync(path.join(dir, 'models', 'whisper', 'ggml-test.bin'));
    app = createLocalServer({ configDir: dir, ollama: new OllamaClient(ollama.url), detect: async () => machine, machineId: null, programDirs: [bin], searchHealthOnStart: false });
    base = `http://127.0.0.1:${(await app.listen(0)).port}`;
    key = (await (await mgmt('/api/clients', { method: 'POST', body: { label: 'App' } })).json()).key;
    fs.writeFileSync(path.join(ws, 'memo.wav'), 'RIFF');
    expect((await call('speech_to_text', { path: 'memo.wav' })).error.code).toBe('model_missing');
    expect((await call('text_to_speech', { text: 'hi' })).error).toMatchObject({ code: 'tool_missing', message: expect.stringMatching(/espeak/) });
  });
});

describe('R14 images', () => {
  beforeEach(() => fs.writeFileSync(path.join(ws, 'red.png'), Buffer.from('89504e470d0a1a0a', 'hex')));
  it('sends the image to the local model only, and returns its answer', async () => {
    const r = await call('describe_image', { path: 'red.png', question: 'What colour is it?' });
    expect(r.result).toMatchObject({ answer: 'A red square on a white background.', model: 'llava' });
    const part = chatBodies.at(-1).messages[0].content;
    expect(part[0]).toMatchObject({ type: 'text', text: 'What colour is it?' });
    expect(part[1].image_url.url).toMatch(/^data:image\/png;base64,/);
  });
  it('says the model cannot see images instead of guessing', async () => {
    visionCaps = ['completion'];
    expect((await call('describe_image', { path: 'red.png' })).error.code).toBe('model_no_vision');
    expect(chatBodies).toHaveLength(0);
  });
  it('refuses non-images and files outside the folder', async () => {
    fs.writeFileSync(path.join(ws, 'a.txt'), 'x');
    expect((await call('describe_image', { path: 'a.txt' })).error.code).toBe('unsupported_image');
    expect((await call('describe_image', { path: '/etc/hostname' })).error.code).toBe('path_outside_folder');
  });
});

describe('R15 databases', () => {
  beforeEach(async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(ws, 'shop.db'));
    db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, price REAL); INSERT INTO items (name, price) VALUES ('pen', 1.5), ('book', 12), ('lamp', 30);");
    db.close();
    fs.writeFileSync(path.join(ws, 'notdb.db'), 'just text');
  });
  it('lists tables and runs a read-only SELECT with a row limit', async () => {
    expect((await call('query_database', { path: 'shop.db' })).result.tables).toEqual([{ name: 'items', type: 'table', columns: ['id INTEGER', 'name TEXT', 'price REAL'] }]);
    expect((await call('query_database', { path: 'shop.db', sql: 'SELECT name, price FROM items WHERE price > 10 ORDER BY price' })).result).toMatchObject({ count: 2, rows: [{ name: 'book', price: 12 }, { name: 'lamp', price: 30 }] });
    expect((await call('query_database', { path: 'shop.db', sql: 'SELECT * FROM items', maxRows: 2 })).result).toMatchObject({ count: 2, moreRowsExist: true });
  });
  it('cannot change the database, attach other files or use anything but one SELECT', async () => {
    for (const sql of ["INSERT INTO items (name, price) VALUES ('x', 1)", 'DELETE FROM items', 'DROP TABLE items', "ATTACH DATABASE '/etc/passwd' AS p", 'PRAGMA writable_schema=1', 'SELECT 1; DELETE FROM items', 'SELECT 1 -- x', "WITH x AS (SELECT load_extension('a')) SELECT * FROM x"]) {
      expect((await call('query_database', { path: 'shop.db', sql })).ok, sql).toBe(false);
    }
    expect((await call('query_database', { path: 'shop.db', sql: 'SELECT COUNT(*) AS n FROM items' })).result.rows).toEqual([{ n: 3 }]);
  });
  it('refuses a file that is not SQLite and a path outside the folder', async () => {
    expect((await call('query_database', { path: 'notdb.db' })).error.code).toBe('not_sqlite');
    expect((await call('query_database', { path: '../x.db' })).error.code).toBe('path_outside_folder');
  });
  it('stops a query that runs too long', async () => {
    const r = await call('query_database', { path: 'shop.db', sql: 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT count(*) FROM c' });
    expect(r.error.code).toBe('query_timeout');
  }, 30000);
});

describe('R16 usage monitor', () => {
  it('shows tokens, time and machine load from real requests, with local cost at zero', async () => {
    const chat = await fetch(base + '/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'llava', messages: [{ role: 'user', content: 'hi' }] }) });
    expect(chat.status).toBe(200);
    const u = (await call('usage_monitor', {})).result;
    expect(u.requests.counted).toBeGreaterThan(0);
    expect(u.tokens).toMatchObject({ input: 40, output: 9 });
    expect(u.cost).toMatchObject({ localUsd: 0, backupUsd: 0 });
    expect(u.machine).toMatchObject({ cpuCores: expect.any(Number), memoryTotalMb: expect.any(Number), badgrProcessMb: expect.any(Number) });
    expect(u.speed[0]).toMatchObject({ model: 'llava', requests: 1 });
  });
});

describe('web page reader sources', () => {
  it('a page that was read is recorded as a real source', async () => {
    const { webReader } = await import('../src/builtin/webReader.js');
    const run = { sourceUrls: new Set() };
    const http = { get: async () => ({ status: 200, contentType: 'text/html', text: '<html><title>T</title><body>Hello</body></html>', truncated: false }) };
    const r = await webReader.execute({ url: 'https://example.org/page' }, { http, run });
    expect(r.ok).toBe(true);
    expect([...run.sourceUrls]).toEqual(['https://example.org/page']);
  });
});
