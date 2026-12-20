/**
 * The one folder the local file skills may touch. Every path a model sends is resolved here and refused if it leaves the folder,
 * by `..`, by an absolute path or through a symlink. Nothing here ever opens a network connection.
 */
import fs from 'node:fs';
import path from 'node:path';

export class WorkspaceError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export const TEXT_EXT = new Set(['.txt', '.md', '.markdown', '.rst', '.org', '.tex', '.csv', '.tsv', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.ini', '.log', '.xml', '.html', '.htm', '.css', '.sql',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.rb', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.cs', '.sh', '.php', '.swift', '.kt']);
export const IMAGE_EXT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff' };
const SKIP_DIRS = new Set(['node_modules', '__pycache__']);
const MAX_FILES = 2000;
const MAX_DEPTH = 8;
const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const MAX_NAME = 255;

const within = (root, p) => p === root || p.startsWith(root + path.sep);
/** Plain plurals match their singular ("invoices" finds "invoice"); nothing else is rewritten. */
const stem = (t) => t.length < 4 ? t : t.endsWith('ies') ? `${t.slice(0, -3)}y` : /(?:s|x|z|ch|sh)es$/.test(t) ? t.slice(0, -2) : /(?:ss|us|is)$/.test(t) || !t.endsWith('s') ? t : t.slice(0, -1);
const tokens = (s) => (s.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []).map(stem);

export class Workspace {
  /** @param folder () => the user's chosen folder ('' for the default), @param defaultDir used when none is chosen */
  constructor({ folder = () => '', defaultDir }) {
    Object.assign(this, { folder, defaultDir });
    this.cache = new Map();   // absolute file -> { key, chunks, title }
  }

  root() {
    const dir = this.folder() || this.defaultDir;
    try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); return fs.realpathSync(dir); } catch { throw new WorkspaceError('folder_unavailable', 'The chosen folder cannot be opened. Choose another folder in Skills, Advanced settings.'); }
  }

  /** The real absolute path of `rel` inside the folder, or a WorkspaceError. `allowMissing` lets a new file be named. */
  resolve(rel = '.', { allowMissing = false } = {}) {
    if (typeof rel !== 'string' || rel.includes('\0') || rel.length > 500) throw new WorkspaceError('path_outside_folder', 'That path is not allowed.');
    const root = this.root();
    const abs = path.resolve(root, rel);
    if (!within(root, abs)) throw new WorkspaceError('path_outside_folder', 'That path is outside your chosen folder.');
    for (const part of path.relative(root, abs).split(path.sep)) if (part.length > MAX_NAME) throw new WorkspaceError('path_outside_folder', 'That path is not allowed.');
    let probe = abs; const rest = [];
    while (!fs.existsSync(probe) && probe !== root) { rest.unshift(path.basename(probe)); probe = path.dirname(probe); }
    let real;
    try { real = path.join(fs.realpathSync(probe), ...rest); } catch { throw new WorkspaceError('path_outside_folder', 'That path is not allowed.'); }
    if (!within(root, real)) throw new WorkspaceError('path_outside_folder', 'That path leaves your chosen folder through a link, so it was refused.');
    if (rest.length && !allowMissing) throw new WorkspaceError('not_found', `There is no file or folder called ${rel.slice(0, 80)}.`);
    return { abs: real, rel: path.relative(root, real) || '.', root, exists: rest.length === 0 };
  }

  list(rel = '.', limit = 200) {
    const { abs } = this.resolve(rel);
    let ents;
    try { ents = fs.readdirSync(abs, { withFileTypes: true }); } catch { throw new WorkspaceError('not_a_folder', 'That is not a folder.'); }
    const items = ents.filter((e) => !e.name.startsWith('.') && !e.isSymbolicLink()).sort((a, b) => a.name.localeCompare(b.name)).slice(0, limit).map((e) => {
      const st = fs.statSync(path.join(abs, e.name));
      return { name: e.name, type: e.isDirectory() ? 'folder' : 'file', ...(e.isDirectory() ? {} : { bytes: st.size }), modified: new Date(st.mtimeMs).toISOString() };
    });
    return { folder: path.relative(this.root(), abs) || '.', items, truncated: ents.length > limit };
  }

  readText(rel, { maxChars = 20000, startLine = 1 } = {}) {
    const { abs, rel: r } = this.resolve(rel);
    const st = fs.statSync(abs);
    if (!st.isFile()) throw new WorkspaceError('not_a_file', 'That is a folder, not a file. Use list_files.');
    const fd = fs.openSync(abs, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, 1024 * 1024));
      fs.readSync(fd, buf, 0, buf.length, 0);
      if (buf.subarray(0, 4096).includes(0)) throw new WorkspaceError('not_text', 'That file is not plain text. Use read_document for PDFs and images.');
      const raw = buf.toString('utf8');
      const lines = raw.split('\n');
      const totalLines = raw === '' ? 0 : (raw.endsWith('\n') ? lines.length - 1 : lines.length);   // a final newline ends the last line, it does not start another
      const from = Math.max(1, startLine);
      let text = lines.slice(from - 1).join('\n');
      const truncated = text.length > maxChars || st.size > buf.length;
      text = text.slice(0, maxChars);
      return { path: r, startLine: from, totalLines, text, truncated, bytes: st.size };
    } finally { fs.closeSync(fd); }
  }

  /** mode: create (fails if it exists), overwrite, append. Parent folders are created inside the folder. */
  write(rel, content, mode = 'create') {
    const { abs, rel: r, exists } = this.resolve(rel, { allowMissing: true });
    if (r === '.' || path.basename(abs).startsWith('.')) throw new WorkspaceError('path_outside_folder', 'Hidden files and the folder itself cannot be written.');
    if (exists && fs.statSync(abs).isDirectory()) throw new WorkspaceError('not_a_file', 'That is a folder.');
    if (exists && mode === 'create') throw new WorkspaceError('already_exists', `${r} already exists. Use mode "overwrite" to replace it or "append" to add to it.`);
    if (!exists && mode === 'append') throw new WorkspaceError('not_found', `${r} does not exist yet. Use mode "create".`);
    fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
    if (!within(this.root(), fs.realpathSync(path.dirname(abs)))) throw new WorkspaceError('path_outside_folder', 'That path leaves your chosen folder.');
    fs.writeFileSync(abs, content, { flag: mode === 'append' ? 'a' : 'w', mode: 0o600 });
    // Read the file back and compare, so a write that did not land (or landed differently) is an error and not a success the model can claim.
    const onDisk = fs.readFileSync(abs, 'utf8');
    if (!(mode === 'append' ? onDisk.endsWith(content) : onDisk === content)) throw new WorkspaceError('write_mismatch', `${r} was written but reading it back did not match what was sent. Try again.`);
    return { path: r, bytes: fs.statSync(abs).size, mode, verified: true, preview: onDisk.slice(0, 600), note: 'Verified by reading the file back. preview is what the file now contains; if it is not what the user asked for, rewrite it with mode "overwrite".' };
  }

  /** The text of every plain-text file under a folder (bounded), for a skill that must read them all. `skipped` counts files left out. */
  textFiles(rel = '.', { maxFiles = 500, maxBytes = 200 * 1024 } = {}) {
    const { abs } = this.resolve(rel);
    const root = this.root(); const files = []; let skipped = 0;
    for (const file of this.walk()) {
      if (!within(abs, file) || !TEXT_EXT.has(path.extname(file).toLowerCase())) continue;
      let size; try { size = fs.statSync(file).size; } catch { skipped += 1; continue; }
      if (files.length >= maxFiles || size > maxBytes) { skipped += 1; continue; }
      try { files.push({ file: path.relative(root, file), text: fs.readFileSync(file, 'utf8') }); } catch { skipped += 1; }
    }
    return { files, skipped };
  }

  /** A new, empty output path inside the folder (parents created) for a program that writes its own file. */
  prepareOutput(rel) {
    const { abs, rel: r, exists } = this.resolve(rel, { allowMissing: true });
    if (path.basename(abs).startsWith('.') || r === '.') throw new WorkspaceError('path_outside_folder', 'Hidden files and the folder itself cannot be written.');
    if (exists) throw new WorkspaceError('already_exists', `${r} already exists. Choose another name.`);
    fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
    if (!within(this.root(), fs.realpathSync(path.dirname(abs)))) throw new WorkspaceError('path_outside_folder', 'That path leaves your chosen folder.');
    return { abs, rel: r };
  }

  /** Every readable file in the folder (hidden folders, links and node_modules skipped), bounded. */
  *walk() {
    const root = this.root();
    let count = 0;
    const stack = [[root, 0]];
    while (stack.length) {
      const [dir, depth] = stack.pop();
      let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
        if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { if (depth < MAX_DEPTH && !SKIP_DIRS.has(e.name)) stack.push([full, depth + 1]); continue; }
        if (!e.isFile()) continue;
        if (++count > MAX_FILES) return;
        yield full;
      }
    }
  }

  /**
   * BM25 over passages of the folder's text files (and PDFs through `pdfText`, when given). Files are re-read only when they
   * changed. Returns passages, or one entry per file with `perFile`.
   */
  async search(query, { k = 5, perFile = false, pdfText = null } = {}) {
    const root = this.root();
    const q = [...new Set(tokens(query))];
    if (!q.length) throw new WorkspaceError('invalid_query', 'Give a few words to look for.');
    const docs = []; let skipped = 0; let files = 0;
    for (const file of this.walk()) {
      const ext = path.extname(file).toLowerCase();
      const isPdf = ext === '.pdf' && pdfText;
      if (!TEXT_EXT.has(ext) && !isPdf) continue;
      let st; try { st = fs.statSync(file); } catch { continue; }
      if (st.size > MAX_INDEX_BYTES * 8 || (!isPdf && st.size > MAX_INDEX_BYTES)) { skipped += 1; continue; }
      const key = `${st.mtimeMs}:${st.size}`;
      let entry = this.cache.get(file);
      if (!entry || entry.key !== key) {
        let text = '';
        try { text = isPdf ? (await pdfText(file)) ?? '' : fs.readFileSync(file, 'utf8'); } catch { skipped += 1; continue; }
        entry = { key, ...chunk(text, path.basename(file)) };
        this.cache.set(file, entry);
      }
      files += 1;
      for (const c of entry.chunks) docs.push({ file: path.relative(root, file), title: entry.title, mtime: st.mtimeMs, ...c });
    }
    if (this.cache.size > MAX_FILES * 2) this.cache.clear();
    const N = docs.length || 1;
    const avg = docs.reduce((a, d) => a + d.len, 0) / N || 1;
    const df = new Map();
    for (const t of q) df.set(t, docs.reduce((a, d) => a + (d.tf.has(t) ? 1 : 0), 0));
    const scored = [];
    for (const d of docs) {
      let s = 0;
      for (const t of q) {
        const f = d.tf.get(t) ?? 0;
        if (!f) continue;
        const idf = Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5));
        s += idf * ((f * 2.2) / (f + 1.2 * (0.25 + 0.75 * (d.len / avg))));
      }
      if (s > 0) s += q.filter((t) => d.file.toLowerCase().includes(t)).length * 0.5;   // a word in the file name counts a little
      if (s > 0) scored.push({ ...d, score: Math.round(s * 100) / 100 });
    }
    scored.sort((a, b) => b.score - a.score);
    const searched = { files, passages: docs.length, skipped };
    if (!perFile) return { hits: scored.slice(0, k).map(({ file, startLine, endLine, score, text }) => ({ file, lines: `${startLine}-${endLine}`, score, text })), searched };
    const best = new Map();
    for (const s of scored) if (!best.has(s.file)) best.set(s.file, s);
    return { hits: [...best.values()].slice(0, k).map((s) => ({ file: s.file, title: s.title, score: s.score, lines: `${s.startLine}-${s.endLine}`, snippet: s.text.replace(/\s+/g, ' ').slice(0, 240), modified: new Date(s.mtime).toISOString() })), searched };
  }
}

/** Passages of about 900 characters on line boundaries, with line numbers and term counts. */
function chunk(text, fallbackTitle) {
  const lines = text.split(/\r?\n/);
  const heading = lines.find((l) => /^#{1,3}\s+\S/.test(l));
  const title = (heading ? heading.replace(/^#+\s+/, '') : fallbackTitle).trim().slice(0, 120);
  const chunks = [];
  let start = 0; let buf = [];
  const flush = (end) => {
    const body = buf.join('\n').trim();
    if (body) { const tk = tokens(body); const tf = new Map(); for (const t of tk) tf.set(t, (tf.get(t) ?? 0) + 1); chunks.push({ startLine: start + 1, endLine: end, text: body.slice(0, 1500), tf, len: tk.length || 1 }); }
    buf = []; start = end;
  };
  let size = 0;
  lines.forEach((l, i) => { buf.push(l); size += l.length + 1; if (size >= 900) { flush(i + 1); size = 0; } });
  flush(lines.length);
  return { title, chunks };
}
