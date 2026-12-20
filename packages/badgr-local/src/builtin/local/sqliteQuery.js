/**
 * Read-only SQLite queries, run in a separate Node process under the permission model (it may read one file, spawn nothing and
 * write nothing) with a time limit, so a heavy or hostile query can be stopped and can never touch anything else.
 */
import { spawn } from 'node:child_process';
import { permissionFlag } from '../../extensionHost.js';

const CHILD = `
import { DatabaseSync } from 'node:sqlite';
const [file, sql, limit] = process.argv.slice(1);
const db = new DatabaseSync(file, { readOnly: true });
try {
  db.exec('PRAGMA query_only = ON');
  let rows = [], more = false;
  if (sql === '') {
    const tables = db.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    rows = tables.map((t) => ({ name: t.name, type: t.type, columns: db.prepare('PRAGMA table_info(' + JSON.stringify(t.name) + ')').all().map((c) => c.name + ' ' + c.type) }));
  } else {
    for (const r of db.prepare(sql).iterate()) { if (rows.length >= Number(limit)) { more = true; break; } rows.push(r); }
  }
  process.stdout.write(JSON.stringify({ rows, more }, (k, v) => (typeof v === 'bigint' ? Number(v) : v instanceof Uint8Array ? '<' + v.length + ' bytes>' : v)));
} catch (e) { process.stdout.write(JSON.stringify({ error: String(e.message).slice(0, 300) })); }
`;

/** A single read-only statement, or an error message. Comments are not allowed so nothing hides in them. */
export function checkSql(sql) {
  if (typeof sql !== 'string') return 'Give a SELECT statement.';
  const s = sql.trim().replace(/;\s*$/, '');
  if (s.length > 4000) return 'The statement is too long.';
  if (/--|\/\*|;/.test(s)) return 'Send one statement without comments or semicolons.';
  if (!/^(select|with)\b/i.test(s)) return 'Only SELECT statements are allowed.';
  if (/\b(attach|detach|pragma|load_extension|insert|update|delete|drop|alter|create|replace|vacuum|reindex)\b/i.test(s.replace(/'[^']*'|"[^"]*"/g, ''))) return 'Only reading is allowed here.';
  return null;
}

export function querySqlite(file, sql, { limit = 50, timeoutMs = 8000 } = {}) {
  const flag = permissionFlag();
  const args = [...(flag ? [flag, `--allow-fs-read=${file}`] : []), '--no-warnings', '--input-type=module', '-e', CHILD, file, sql, String(limit)];
  return new Promise((resolve) => {
    let out = ''; let timedOut = false;
    const child = spawn(process.execPath, args, { env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (b) => { if (out.length < 400000) out += b.toString('utf8'); });
    child.stderr.on('data', () => {});
    child.on('error', () => { clearTimeout(timer); resolve({ ok: false, code: 'sqlite_unavailable', message: 'SQLite could not be started.' }); });
    child.on('close', () => {
      clearTimeout(timer);
      if (timedOut) return resolve({ ok: false, code: 'query_timeout', message: `The query took longer than ${timeoutMs / 1000} seconds and was stopped.` });
      let j; try { j = JSON.parse(out); } catch { return resolve({ ok: false, code: 'sqlite_unavailable', message: 'SQLite is not available in this version of Node.js (22.5 or newer is needed).' }); }
      if (j.error) return resolve({ ok: false, code: 'query_failed', message: j.error });
      resolve({ ok: true, rows: j.rows, more: j.more });
    });
  });
}
