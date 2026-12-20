/**
 * The local skills that ship with Badgr Local. Every one works on this computer: nothing is uploaded and nothing here opens a
 * network connection. What a skill may reach is decided by the services the runtime hands it for the permissions the user granted
 * (see capabilities.js and services.js), never by the skill itself.
 */
import fs from 'node:fs';
import path from 'node:path';
import { evaluate, format, convert, CalcError } from './calc.js';
import { WorkspaceError, IMAGE_EXT } from './workspace.js';
import { totalRecords, reportText } from './records.js';

const fail = (code, message) => ({ ok: false, error: { code, message } });
const ok = (result) => ({ ok: true, result });
/** Turns a WorkspaceError (a refused path, a missing file) into the structured error a model can read; anything else is rethrown. */
const guard = async (fn) => { try { return await fn(); } catch (e) { if (e instanceof WorkspaceError) return fail(e.code, e.message); throw e; } };
/**
 * A path that does not exist is usually a phrase the model copied from the question ("my workspace") or a guessed file name. Say what is
 * really at the top of the folder, so the next call can use a real name instead of guessing again.
 */
const guardListing = (ctx, fn) => guard(fn).then((r) => {
  if (r.ok || r.error?.code !== 'not_found') return r;
  try {
    const names = ctx.files.list('.', 40).items.map((x) => (x.type === 'folder' ? `${x.name}/` : x.name));
    return names.length ? fail('not_found', `${r.error.message} At the top of the folder there is: ${names.join(', ')}. Use these exact names; omit folder to list the top.`) : r;
  } catch { return r; }
});
const INSTALL = {
  pdftotext: 'Install poppler-utils (Linux: apt install poppler-utils, macOS: brew install poppler).',
  tesseract: 'Install Tesseract (Linux: apt install tesseract-ocr, macOS: brew install tesseract).',
  pdftoppm: 'Install poppler-utils (it provides pdftoppm).',
};
const missing = (what, how) => fail('tool_missing', `${what} ${how}`);

const askFiles = {
  id: 'ask_files', title: 'Ask your files',
  description: 'Find the passages in the user\'s chosen folder (notes, text, code, CSV, PDF) that answer a question. Use for questions about their own documents.',
  inputSchema: { type: 'object', properties: { question: { type: 'string', minLength: 3, maxLength: 500 }, maxPassages: { type: 'integer', minimum: 1, maximum: 8 } }, required: ['question'] },
  permissions: ['files:read', 'process:local'],
  async execute({ question, maxPassages = 5 }, ctx) {
    return guard(async () => {
      const pdf = ctx.proc.find('pdftotext');
      const r = await ctx.files.search(question, { k: maxPassages, pdfText: pdf ? async (f) => { const o = await ctx.proc.run('pdftotext', ['-layout', '-q', f, '-'], { timeoutMs: 30000 }); return o.code === 0 ? o.stdout.toString('utf8') : ''; } : null });
      return ok({ passages: r.hits, searched: r.searched, note: r.hits.length ? `Answer only from these passages and name the file.${r.hits.length >= maxPassages ? ' There may be more matching passages: ask again with a larger maxPassages, or list_files and read_file, before totalling or comparing anything.' : ''}` : 'Nothing in the folder matched. Say so; do not guess.', ...(pdf ? {} : { pdfNote: 'PDFs were not searched because pdftotext is not installed.' }) });
    });
  },
};

const runCode = {
  id: 'run_code', title: 'Run code',
  description: 'Run Python or JavaScript on this computer in a locked-down sandbox (no internet, no access to files, 10 s). Print results to stdout. Use for calculations and data work.',
  inputSchema: { type: 'object', properties: { language: { type: 'string', enum: ['python', 'javascript'] }, code: { type: 'string', minLength: 1, maxLength: 20000 }, timeoutSeconds: { type: 'integer', minimum: 1, maximum: 30 } }, required: ['language', 'code'] },
  permissions: ['code:run'], maxArgsBytes: 65536,
  async execute({ language, code, timeoutSeconds = 10 }, ctx) {
    const r = await ctx.sandbox.run({ language, code, seconds: timeoutSeconds });
    if (!r.ok) return fail(r.code, r.message);
    const { ok: _ok, ...rest } = r;
    const silent = !r.timedOut && !r.exitCode && !r.stdout.trim() && !r.stderr.trim();
    return ok({ ...rest, note: r.timedOut ? 'The program ran out of time and was stopped.' : r.exitCode ? 'The program failed; see stderr.' : silent ? 'The program printed nothing, so there is no result yet. Print the answer (print(...) or console.log(...)) and run it again. Do not guess the result.' : undefined });
  },
};

const listFiles = {
  id: 'list_files', title: 'List files',
  description: 'List the files and folders in the user\'s chosen folder (what the user calls "my workspace", "my files" or "my folder"). Leave folder out to list the top of it. Give folder only for a sub-folder that an earlier listing showed, never the word "workspace".',
  inputSchema: { type: 'object', properties: { folder: { type: 'string', maxLength: 300 } }, required: [] },
  permissions: ['files:read'],
  async execute({ folder = '.' }, ctx) {
    const r = await guard(() => ok(ctx.files.list(folder)));
    if (r.ok || r.error?.code !== 'not_found' || folder === '.') return r;
    // A folder that does not exist is almost always a phrase from the question; the top of the workspace is what was meant.
    const top = await guard(() => ok(ctx.files.list('.')));
    return top.ok ? ok({ ...top.result, note: `There is no folder called "${folder}", so this is the top of the workspace. Use these exact names.` }) : r;
  },
};
const readFile = {
  id: 'read_file', title: 'Read a file',
  description: 'Read a text file from the user\'s chosen folder ("my workspace"). Path is relative, as list_files shows it, never starting with "workspace". Each line starts with its number and ": " (not part of the file): look up a line by number, do not count. Long files come in parts: use startLine.',
  inputSchema: { type: 'object', properties: { path: { type: 'string', minLength: 1, maxLength: 300 }, startLine: { type: 'integer', minimum: 1, maximum: 10000000 }, maxChars: { type: 'integer', minimum: 200, maximum: 30000 } }, required: ['path'] },
  permissions: ['files:read'],
  execute: ({ path: p, startLine = 1, maxChars = 12000 }, ctx) => guardListing(ctx, () => {
    // Small models miscount lines in a bare block of text, so every line carries its number; the text is cut at a line boundary only by maxChars.
    const r = ctx.files.readText(p, { startLine, maxChars });
    const body = r.text.endsWith('\n') ? r.text.slice(0, -1) : r.text;
    return ok({ ...r, text: r.text === '' ? '' : body.split('\n').map((l, i) => `${r.startLine + i}: ${l}`).join('\n') });
  }),
};
const writeFile = {
  id: 'write_file', title: 'Write a file',
  description: 'Create, replace or add to a text file inside the user\'s chosen folder only. mode: create (default, fails if it exists), overwrite, or append.',
  inputSchema: { type: 'object', properties: { path: { type: 'string', minLength: 1, maxLength: 300 }, content: { type: 'string', maxLength: 100000 }, mode: { type: 'string', enum: ['create', 'overwrite', 'append'] } }, required: ['path', 'content'] },
  permissions: ['files:write'], maxArgsBytes: 262144,
  execute: ({ path: p, content, mode = 'create' }, ctx) => guard(() => ok(ctx.files.write(p, content, mode))),
};

const readDocument = {
  id: 'read_document', title: 'Read PDFs and scans',
  description: 'Get the text of a PDF or a scanned image in the user\'s chosen folder. Uses the PDF text layer, and local OCR for scans. Works offline.',
  inputSchema: { type: 'object', properties: { path: { type: 'string', minLength: 1, maxLength: 300 }, firstPage: { type: 'integer', minimum: 1, maximum: 5000 }, lastPage: { type: 'integer', minimum: 1, maximum: 5000 }, forceOcr: { type: 'boolean' }, language: { type: 'string', minLength: 3, maxLength: 20 }, maxChars: { type: 'integer', minimum: 500, maximum: 30000 } }, required: ['path'] },
  permissions: ['files:read', 'process:local'],
  async execute({ path: p, firstPage = 1, lastPage, forceOcr = false, language = 'eng', maxChars = 15000 }, ctx) {
    return guard(async () => {
      if (!/^[a-z_]{3,20}(\+[a-z_]{3,20})*$/i.test(language)) return fail('invalid_arguments', 'language must be a Tesseract language code such as eng or deu.');
      const { abs, rel } = ctx.files.resolve(p);
      const ext = path.extname(abs).toLowerCase();
      const last = Math.min(lastPage ?? firstPage + 19, firstPage + 49);
      if (last < firstPage) return fail('invalid_arguments', 'lastPage must not be before firstPage.');
      const cut = (text, via, extra = {}) => ok({ path: rel, via, text: text.slice(0, maxChars), truncated: text.length > maxChars, ...extra });
      const ocrImage = async (file) => { const o = await ctx.proc.run('tesseract', [file, 'stdout', '-l', language], { timeoutMs: 90000 }); return o.code === 0 ? o.stdout.toString('utf8').trim() : null; };
      if (ext in IMAGE_EXT) {
        if (!ctx.proc.find('tesseract')) return missing('Reading text from images needs Tesseract, which is not installed.', INSTALL.tesseract);
        const t = await ocrImage(abs);
        return t === null ? fail('ocr_failed', 'Text recognition failed for that image.') : cut(t, 'ocr');
      }
      if (ext !== '.pdf') return fail('unsupported_document', 'This reads PDFs and images. Use read_file for text files.');
      let text = '';
      if (!forceOcr) {
        if (!ctx.proc.find('pdftotext')) { if (!ctx.proc.find('pdftoppm') || !ctx.proc.find('tesseract')) return missing('Reading PDFs needs pdftotext, which is not installed.', INSTALL.pdftotext); } else {
          const o = await ctx.proc.run('pdftotext', ['-layout', '-q', '-f', String(firstPage), '-l', String(last), abs, '-'], { timeoutMs: 60000 });
          if (o.code !== 0) return fail('pdf_unreadable', 'That PDF could not be read. It may be damaged or password protected.');
          text = o.stdout.toString('utf8').trim();
        }
      }
      if (text.replace(/\s/g, '').length >= 40 && !forceOcr) return cut(text, 'text_layer', { pages: `${firstPage}-${last}` });
      // No text layer (a scan), or OCR was requested.
      if (!ctx.proc.find('pdftoppm') || !ctx.proc.find('tesseract')) return fail('needs_ocr', `This PDF has no readable text (it looks scanned). Reading it needs pdftoppm and Tesseract, which are not both installed. ${INSTALL.tesseract} ${INSTALL.pdftoppm}`);
      const dir = ctx.proc.temp();
      try {
        const o = await ctx.proc.run('pdftoppm', ['-r', '200', '-f', String(firstPage), '-l', String(Math.min(last, firstPage + 9)), '-png', abs, path.join(dir, 'page')], { timeoutMs: 120000 });
        if (o.code !== 0) return fail('pdf_unreadable', 'That PDF could not be turned into images for text recognition.');
        const pages = fs.readdirSync(dir).filter((f) => f.endsWith('.png')).sort();
        const parts = [];
        for (const f of pages) { const t = await ocrImage(path.join(dir, f)); if (t) parts.push(t); }
        return cut(parts.join('\n\n'), 'ocr', { pages: `${firstPage}-${Math.min(last, firstPage + 9)}`, note: 'Text recognition can contain mistakes.' });
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
  },
};

const searchNotes = {
  id: 'search_notes', title: 'Search your notes',
  description: 'Search the user\'s own notes and files in their chosen folder by keywords. Returns the best files with a snippet. Private: no web call.',
  inputSchema: { type: 'object', properties: { query: { type: 'string', minLength: 2, maxLength: 300 }, maxResults: { type: 'integer', minimum: 1, maximum: 20 } }, required: ['query'] },
  permissions: ['files:read'],
  execute: ({ query, maxResults = 8 }, ctx) => guard(async () => {
    // A small model often asks for 1 result and then reports only that one; never return fewer than 5, and say when more may exist.
    const k = Math.max(5, Number(maxResults) || 8);
    const r = await ctx.files.search(query, { k, perFile: true });
    return ok({ results: r.hits, searched: r.searched, ...(r.hits.length >= k ? { note: 'There may be more matching files; ask again with a larger maxResults before totalling anything.' } : {}) });
  }),
};

const calculator = {
  id: 'calculator', title: 'Calculator and units',
  description: 'Exact maths and unit conversion, offline. Either give expression (e.g. "(12.5*4)/3", sqrt, sin, log, 20%), or value with from and to units (km, mi, kg, lb, C, F, GB, ...).',
  inputSchema: { type: 'object', properties: { expression: { type: 'string', maxLength: 500 }, value: { type: 'number' }, from: { type: 'string', maxLength: 30 }, to: { type: 'string', maxLength: 30 } }, required: [] },
  permissions: [],
  async execute({ expression, value, from, to }) {
    try {
      if (expression !== undefined) { const v = evaluate(expression); return ok({ expression, result: v, formatted: format(v) }); }
      if (value !== undefined && from && to) { const v = convert(value, from, to); return ok({ value, from, to, result: v, formatted: `${format(value)} ${from} = ${format(v)} ${to}` }); }
      return fail('invalid_arguments', 'Give an expression, or value with from and to.');
    } catch (e) { if (e instanceof CalcError) return fail('calculation_error', e.message); throw e; }
  },
};

const speechToText = {
  id: 'speech_to_text', title: 'Speech to text',
  description: 'Turn a recording in the user\'s chosen folder (wav, mp3, m4a, ogg) into text, on this computer, using local Whisper. No audio leaves the machine.',
  inputSchema: { type: 'object', properties: { path: { type: 'string', minLength: 1, maxLength: 300 }, language: { type: 'string', minLength: 2, maxLength: 8 } }, required: ['path'] },
  permissions: ['files:read', 'process:local'],
  async execute({ path: p, language = 'auto' }, ctx) {
    return guard(async () => {
      if (!/^[a-z]{2,8}$/i.test(language)) return fail('invalid_arguments', 'language must be a short code such as en, or auto.');
      const exe = ctx.proc.find('whisper'); const model = ctx.proc.whisperModel();
      if (!exe) return missing('Speech to text needs whisper.cpp (whisper-cli), which is not installed.', 'See https://github.com/ggml-org/whisper.cpp. Then put a ggml model file in the Badgr Local "models/whisper" folder.');
      if (!model) return fail('model_missing', 'whisper.cpp is installed but no Whisper model was found. Put a ggml-*.bin file in the Badgr Local "models/whisper" folder, or set BADGR_WHISPER_MODEL.');
      const { abs, rel } = ctx.files.resolve(p);
      const dir = ctx.proc.temp();
      try {
        let wav = abs;
        if (path.extname(abs).toLowerCase() !== '.wav') {
          if (!ctx.proc.find('ffmpeg')) return missing('Only .wav recordings can be read without ffmpeg, which is not installed.', 'Install ffmpeg, or save the recording as 16 kHz .wav.');
          wav = path.join(dir, 'in.wav');
          const c = await ctx.proc.run('ffmpeg', ['-nostdin', '-y', '-i', abs, '-ar', '16000', '-ac', '1', wav], { timeoutMs: 120000 });
          if (c.code !== 0) return fail('unsupported_audio', 'That audio file could not be converted.');
        }
        const o = await ctx.proc.run('whisper', ['-m', model, '-f', wav, '-nt', '-l', language], { timeoutMs: 600000 });
        if (o.code !== 0) return fail('transcription_failed', 'Transcription failed. The recording may not be 16 kHz audio.');
        return ok({ path: rel, text: o.stdout.toString('utf8').replace(/\s+/g, ' ').trim().slice(0, 30000), note: 'Transcribed on this computer.' });
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
  },
};

const textToSpeech = {
  id: 'text_to_speech', title: 'Text to speech',
  description: 'Speak text aloud into an audio file in the user\'s chosen folder, using an offline voice on this computer (Piper, espeak-ng or macOS say). No text leaves the machine.',
  inputSchema: { type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: 4000 }, path: { type: 'string', maxLength: 300 } }, required: ['text'] },
  permissions: ['files:write', 'process:local'],
  async execute({ text, path: p }, ctx) {
    return guard(async () => {
      const piper = ctx.proc.find('piper') && ctx.proc.piperVoice(); const espeak = ctx.proc.find('espeak'); const say = ctx.proc.find('say');
      if (!piper && !espeak && !say) return missing('Text to speech needs an offline voice, and none is installed.', 'Install espeak-ng (Linux: apt install espeak-ng), or Piper with a voice in the Badgr Local "models/piper" folder. macOS has "say" built in.');
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const out = ctx.files.prepareOutput(p || `speech/speech-${stamp}.${piper || espeak ? 'wav' : 'aiff'}`);
      const o = piper ? await ctx.proc.run('piper', ['--model', ctx.proc.piperVoice(), '--output_file', out.abs], { input: text, timeoutMs: 120000 })
        : espeak ? await ctx.proc.run('espeak', ['-w', out.abs, '--', text], { timeoutMs: 120000 })
          : await ctx.proc.run('say', ['-o', out.abs, '--', text], { timeoutMs: 120000 });
      if (o.code !== 0 || !fs.existsSync(out.abs)) return fail('speech_failed', 'The voice program did not produce audio.');
      return ok({ path: out.rel, bytes: fs.statSync(out.abs).size, engine: piper ? 'piper' : espeak ? 'espeak-ng' : 'say' });
    });
  },
};

const describeImage = {
  id: 'describe_image', title: 'Understand images',
  description: 'Describe or answer a question about an image in the user\'s chosen folder, using the local model on this computer. Needs a model that accepts images.',
  inputSchema: { type: 'object', properties: { path: { type: 'string', minLength: 1, maxLength: 300 }, question: { type: 'string', maxLength: 500 } }, required: ['path'] },
  permissions: ['files:read', 'model:vision'],
  async execute({ path: p, question = 'Describe this image in detail.' }, ctx) {
    return guard(async () => {
      const { abs, rel } = ctx.files.resolve(p);
      const mime = IMAGE_EXT[path.extname(abs).toLowerCase()];
      if (!mime) return fail('unsupported_image', 'That is not an image file (png, jpg, gif, webp or bmp).');
      if (fs.statSync(abs).size > 8 * 1024 * 1024) return fail('image_too_large', 'That image is larger than 8 MB.');
      const r = await ctx.vision.describe({ bytes: fs.readFileSync(abs), mime, prompt: question });
      return r.ok ? ok({ path: rel, answer: r.text, model: r.model, note: 'Produced by the local model on this computer.' }) : fail(r.code, r.message);
    });
  },
};

/** A failed statement almost always names a column or table that does not exist: send back the real ones so the model can correct itself. */
async function failWithSchema(r, p, sql, ctx) {
  if (r.code !== 'query_failed' || sql === '') return fail(r.code, r.message);
  const t = await ctx.db.query(p, '', 50).catch(() => null);
  const tables = t?.ok ? t.rows.map((x) => `${x.name}(${x.columns.join(', ')})`).join('; ') : '';
  return fail(r.code, tables ? `${r.message}. The tables in this database are: ${tables}. Use only these names.` : r.message);
}

const queryDatabase = {
  id: 'query_database', title: 'Query a database',
  description: 'Read a SQLite database file in the user\'s chosen folder, read-only. Leave sql empty to list the tables and columns, or send one SELECT statement.',
  inputSchema: { type: 'object', properties: { path: { type: 'string', minLength: 1, maxLength: 300 }, sql: { type: 'string', maxLength: 4000 }, maxRows: { type: 'integer', minimum: 1, maximum: 200 } }, required: ['path'] },
  permissions: ['db:read'],
  async execute({ path: p, sql = '', maxRows = 50 }, ctx) {
    return guard(async () => {
      const r = await ctx.db.query(p, sql, maxRows);
      return r.ok ? ok(r.rows.length || sql === '' ? { path: r.path, ...(sql === '' ? { tables: r.rows } : { rows: r.rows, count: r.rows.length, moreRowsExist: r.more }) } : { path: r.path, rows: [], count: 0 }) : await failWithSchema(r, p, sql, ctx);
    });
  },
};

const sumRecords = {
  id: 'sum_records', title: 'Total invoices and records',
  description: 'Exactly total invoices or bills in a folder, per customer. Files it cannot read with confidence are listed in unclear and NOT in the total. status: unpaid, paid or any. To save a report pass saveTo (e.g. report.txt): it is written and read back for you, so do not also call write_file.',
  inputSchema: { type: 'object', properties: { folder: { type: 'string', maxLength: 300 }, status: { type: 'string', enum: ['unpaid', 'paid', 'any'] }, saveTo: { type: 'string', maxLength: 300 } }, required: [] },
  permissions: ['files:read', 'files:write'],
  execute: ({ folder = '.', status = 'any', saveTo }, ctx) => guardListing(ctx, () => {
    // A phrase like "invoices folder" or "my invoices" names a real top-level folder: use it when exactly one matches, and say so.
    let used = folder; let guessed = null;
    try { ctx.files.resolve(folder); } catch (e) {
      if (!(e instanceof WorkspaceError) || e.code !== 'not_found') throw e;
      const stem = (w) => w.replace(/s$/, '');
      const words = (folder.toLowerCase().match(/[a-z0-9]+/g) ?? []).map(stem);
      const hits = ctx.files.list('.', 200).items.filter((x) => x.type === 'folder' && words.includes(stem(x.name.toLowerCase())));
      if (hits.length !== 1) throw e;
      used = hits[0].name; guessed = folder;
    }
    const { files, skipped } = ctx.files.textFiles(used);
    if (!files.length) return fail('no_records', `No text files were found in "${used}". Use list_files to see what exists.`);
    const r = totalRecords(files, { status });
    let saved; let saveError;
    if (saveTo) {
      try { const w = ctx.files.write(saveTo, reportText(r, status), 'create'); saved = { path: w.path, bytes: w.bytes, verified: w.verified }; } catch (e) {
        if (!(e instanceof WorkspaceError)) throw e;
        saveError = `${saveTo} was NOT saved: ${e.message}`;
      }
    }
    return ok({ ...r, ...(saved ? { saved } : {}), ...(saveError ? { saveError } : {}), status, folder: used, filesRead: files.length, skipped, note: (guessed ? `There is no folder called "${guessed}"; this used the folder "${used}". ` : '') + (r.complete && !skipped ? 'Every file was read. Report total and byCustomer as given; do not add anything yourself.' : `INCOMPLETE: ${r.unclear.length} file(s) could not be read with confidence${skipped ? ` and ${skipped} were too large or unreadable` : ''}, and are not in the total. Tell the user the total excludes them and name them. Do not call this total complete or verified.`) });
  }),
};

const usageMonitor = {
  id: 'usage_monitor', title: 'Usage and cost monitor',
  description: 'Show what the local AI is using: tokens, response time, speed, tool calls, free hosted runs used, any paid backup spend, and this computer\'s memory and load.',
  inputSchema: { type: 'object', properties: { scope: { type: 'string', enum: ['recent', 'all'] } }, required: [] },
  permissions: ['system:read'],
  execute: ({ scope = 'recent' }, ctx) => ok(ctx.system.usage(scope)),
};

export const LOCAL_SKILLS = [askFiles, runCode, listFiles, readFile, writeFile, readDocument, searchNotes, calculator, speechToText, textToSpeech, describeImage, queryDatabase, sumRecords, usageMonitor];
