/** The services a local skill is handed. Each is bound to the user's chosen folder and exposes only what its permission names. */
import fs from 'node:fs';
import os from 'node:os';
import { checkSql, querySqlite } from './sqliteQuery.js';
import { WorkspaceError } from './workspace.js';

const SQLITE_HEADER = 'SQLite format 3\0';

export function localServices({ workspace, proc, sandbox, visionDescribe, usage, canWrite }) {
  const files = {
    resolve: (p, o) => workspace.resolve(p, o),
    list: (p, n) => workspace.list(p, n),
    readText: (p, o) => workspace.readText(p, o),
    search: (q, o) => workspace.search(q, o),
    textFiles: (p, o) => workspace.textFiles(p, o),
    ...(canWrite ? { write: (p, c, m) => workspace.write(p, c, m), prepareOutput: (p) => workspace.prepareOutput(p) } : {}),
  };
  const db = {
    async query(rel, sql, limit) {
      const { abs, rel: r } = workspace.resolve(rel);
      const st = fs.statSync(abs);
      if (!st.isFile()) throw new WorkspaceError('not_a_file', 'That is a folder, not a database file.');
      const fd = fs.openSync(abs, 'r'); const head = Buffer.alloc(16);
      try { fs.readSync(fd, head, 0, 16, 0); } finally { fs.closeSync(fd); }
      if (head.toString('latin1') !== SQLITE_HEADER) return { ok: false, code: 'not_sqlite', message: 'That file is not a SQLite database.' };
      const bad = sql === '' ? null : checkSql(sql);
      if (bad) return { ok: false, code: 'invalid_sql', message: bad };
      const out = await querySqlite(abs, sql === '' ? '' : sql.trim().replace(/;\s*$/, ''), { limit });
      return out.ok ? { ...out, path: r } : out;
    },
  };
  return { files, proc, sandbox, db, vision: { describe: visionDescribe }, system: { usage } };
}

/** Figures the usage monitor shows, from what Badgr Local already measured. Nothing here is estimated. */
export function usageReport({ log, hosted, scope }) {
  const entries = log.entries ?? [];
  const pick = scope === 'all' ? entries : entries.slice(-20);
  const sum = (k) => pick.reduce((a, e) => a + (e[k] ?? 0), 0);
  const total = os.totalmem(); const free = os.freemem();
  return {
    window: scope === 'all' ? `all ${entries.length} requests kept in this session's log` : `the last ${pick.length} requests`,
    requests: { counted: pick.length, ok: pick.filter((e) => e.status === 'ok').length, errors: pick.filter((e) => e.status !== 'ok' && e.status !== 'active').length },
    tokens: { input: sum('inputTokens'), output: sum('outputTokens') },
    toolCalls: sum('toolCalls'),
    speed: log.performance?.() ?? [],
    cost: { localUsd: 0, backupUsd: Math.round(sum('costUsd') * 1e6) / 1e6, note: 'Local models cost nothing per request. Backup spend is only for the optional paid backup.' },
    hostedRuns: hosted?.state?.allowance ?? null,
    machine: { cpuCores: os.cpus().length, loadAverage1m: Math.round(os.loadavg()[0] * 100) / 100, memoryTotalMb: Math.round(total / 1048576), memoryFreeMb: Math.round(free / 1048576), badgrProcessMb: Math.round(process.memoryUsage().rss / 1048576) },
  };
}
