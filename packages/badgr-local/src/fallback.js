/**
 * Backup model policy. Paid escalation happens only when ALL hold: the user enabled it, a key, endpoint, model, prices and a
 * monthly cap are set (so the cap is enforceable), the failure is one of FALLBACK_FAILURES (or the user chose the backup
 * model by name), the request did not opt out, and the worst-case cost of this call fits under the remaining cap.
 * Each call is one attempt: a failed backup is reported, never retried.
 */
import fs from 'node:fs';
import path from 'node:path';
import { hostOfUrl } from './config.js';

export const BACKUP_MODEL = 'badgr-backup';
export const FALLBACK_FAILURES = new Set(['model_not_found', 'local_timeout', 'ollama_unreachable', 'ollama_error', 'invalid_local_response', 'tool_validation_failed', 'tool_loop_exhausted']);
const BACKUP_TIMEOUT_MS = 60000;

/** Returns the list of missing settings; empty means the cap can be enforced and fallback may run. */
export function fallbackMissing(fb, keySet) {
  const m = [];
  if (!keySet) m.push('api key');
  if (!fb.baseUrl) m.push('address');
  if (!fb.model) m.push('model');
  if (fb.inputUsdPerMTok === null || fb.outputUsdPerMTok === null) m.push('prices');
  if (fb.monthlyCapUsd === null) m.push('monthly limit');
  if (!fb.baseUrl || fb.approvedHost !== hostOfUrl(fb.baseUrl)) m.push('your approval');
  return m;
}

const HOLD_TTL_MS = 120000; // how long a reservation that was never sent to the provider keeps counting

/** A sent request may still be running for the provider call's own timeout plus time to record the result. Nobody may reconcile it before this long after it was sent. */
export const RECONCILE_AFTER_MS = BACKUP_TIMEOUT_MS + 5 * 60 * 1000;

const SPEND_FILE = /^spend-\d{4}-\d{2}\.jsonl$/;

/** Thrown when the spending records exist but cannot be trusted. Callers must fail closed (spend nothing). */
export class LedgerUnreadable extends Error {}
/** Thrown by `reconcile` for a request that could still be running. */
export class TooEarly extends Error {}

/**
 * Monthly spend and in-flight holds as an append-only log (`spend-YYYY-MM.jsonl`) shared by every Badgr Local process using
 * this folder. There is no lock to take, steal or recover. Every change is one `O_APPEND` write, so the operating system
 * fixes a single order of entries for all processes, and every process replays the same log with the same rule.
 *
 * Entries: `r` reserve (worst-case cost against a cap), `u` submitted (the request is about to be sent to the provider, so
 * the provider may charge from now on), `s` settle (what was actually spent; the first settlement of an id wins, so a
 * repeat changes nothing). A reservation counts only if, at its position, spent plus live holds plus its own amount fits
 * under its limit. Two processes can therefore never both pass the limit.
 *
 * What may be released: a reservation that was never submitted expires after HOLD_TTL_MS, because nothing was sent. A
 * submitted reservation NEVER expires: if the process died before it could record the result, the provider may have
 * charged, so the reserved maximum keeps counting until a person reconciles it with the provider's invoice
 * (`reconcile`). A `u` that arrives after its reservation already expired is ignored, and `submit` then returns false, so
 * the request is not sent.
 *
 * Fail closed: an unreadable ledger, an unwritable reservation or an unwritable submission means nothing is sent. A
 * settlement that cannot be written is retried before the next reservation; if the process ends first, the submitted
 * hold simply keeps counting. A settlement is written to the file of the month it was reserved in, so it is counted
 * against that month even when it lands after midnight. Needs a local disk (appends are not atomic on NFS).
 */
export class SpendLedger {
  constructor(dir, now = () => Date.now(), { append = fs.appendFileSync } = {}) {
    this.dir = dir;
    this.now = now;
    this.append = append;
    this.pending = [];
    this.inflight = new Set(); // sent by this process and not yet settled
  }

  #fileFor(ts) { return path.join(this.dir, `spend-${new Date(ts).toISOString().slice(0, 7)}.jsonl`); }

  #write(file, entry) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.append(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  }

  /** The same deterministic replay in every process. Torn lines (a crash mid-write) are skipped; anything unreadable throws. */
  #replay(file) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e?.code !== 'ENOENT') throw new LedgerUnreadable(`Cannot read ${path.basename(file)}.`); }
    const holds = new Map();
    const accepted = new Map();
    const submitted = new Set();
    const settled = new Set();
    const rejected = new Set();
    let spent = 0;
    const damaged = (why) => { throw new LedgerUnreadable(`${path.basename(file)} is damaged (${why}). Backup spending is paused until it is repaired.`); };
    const sentAt = new Map();
    const num = (v) => Number.isFinite(v) && v >= 0;
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      let e;
      try { e = JSON.parse(line); } catch { damaged('a line cannot be read'); }
      if (!e || typeof e !== 'object' || typeof e.id !== 'string' || !num(e.ts)) damaged('an entry is malformed');
      if (e.t === 'r') {
        if (!num(e.usd) || !num(e.cap) || !num(e.until) || accepted.has(e.id) || rejected.has(e.id)) damaged('a reservation is malformed or repeated');
        for (const [id, h] of holds) if (!h.submitted && h.until <= e.ts) holds.delete(id);
        const held = [...holds.values()].reduce((n, h) => n + h.usd, 0);
        if (spent + held + e.usd <= e.cap) {
          holds.set(e.id, { usd: e.usd, until: e.until, submitted: false });
          accepted.set(e.id, { usd: e.usd, ts: e.ts });
        } else rejected.add(e.id);
      } else if (e.t === 'u') {
        if (!accepted.has(e.id)) damaged('a request was marked as sent without a reservation');
        const h = holds.get(e.id);
        if (h && !settled.has(e.id) && !submitted.has(e.id)) { h.submitted = true; submitted.add(e.id); sentAt.set(e.id, e.ts); }
      } else if (e.t === 's') {
        if (!num(e.actual) || !accepted.has(e.id)) damaged('a settlement has no reservation');
        if (!settled.has(e.id)) { settled.add(e.id); holds.delete(e.id); spent += e.actual; }
      } else damaged('an entry has an unknown type');
    }
    const uncertain = [...submitted].filter((id) => !settled.has(id)).map((id) => ({ id, reservedUsd: accepted.get(id).usd, reservedAt: accepted.get(id).ts, sentAt: sentAt.get(id) }));
    return { spent: Math.round(spent * 1e6) / 1e6, accepted, submitted, settled, uncertain };
  }

  #flush() {
    while (this.pending.length > 0) {
      try { this.#write(this.pending[0].file, this.pending[0].entry); this.pending.shift(); } catch { return false; }
    }
    return true;
  }

  /** Settled spend this month, or null when the records cannot be read. */
  spentUsd() {
    try { return this.#replay(this.#fileFor(this.now())).spent; } catch (e) { if (e instanceof LedgerUnreadable) return null; throw e; }
  }

  /** Holds `usd` against `capUsd` across all processes. Returns a ticket, or null when it would not fit or cannot be recorded. */
  reserve(usd, capUsd) {
    if (!Number.isFinite(usd) || usd < 0 || !Number.isFinite(capUsd) || capUsd < 0) return null; // never write an entry the replay would call damaged
    if (!this.#flush()) return null;
    const ts = this.now();
    const file = this.#fileFor(ts);
    const id = `${process.pid}-${ts}-${Math.random().toString(36).slice(2, 10)}`;
    try {
      this.#replay(file); // refuse to add to records that cannot be read
      this.#write(file, { t: 'r', id, usd, cap: capUsd, ts, until: ts + HOLD_TTL_MS });
      return this.#replay(file).accepted.has(id) ? { id, usd, file } : null;
    } catch { return null; }
  }

  /**
   * Records that the request is about to be sent. Call it immediately before the provider call and send nothing unless it
   * returns true. From here the reservation cannot expire: it stays counted until `settle` or `reconcile`.
   */
  submit(ticket) {
    try {
      this.#write(ticket.file, { t: 'u', id: ticket.id, ts: this.now() });
      const sent = this.#replay(ticket.file).submitted.has(ticket.id);
      if (sent) this.inflight.add(ticket.id);
      return sent;
    } catch { return false; }
  }

  /** Records what was actually spent (0 releases the hold). Idempotent per reservation; a failed write is retried before the next reservation. */
  settle(ticket, actualUsd) {
    this.inflight.delete(ticket.id);
    this.pending.push({ file: ticket.file, entry: { t: 's', id: ticket.id, actual: Number.isFinite(actualUsd) ? Math.max(0, actualUsd) : ticket.usd, ts: this.now() } });
    this.#flush();
  }

  /** Requests that were sent but whose result was never recorded (a crash). Their reserved maximum still counts. */
  uncertain() {
    const out = [];
    for (const f of fs.existsSync(this.dir) ? fs.readdirSync(this.dir).filter((n) => SPEND_FILE.test(n)).sort() : []) {
      for (const u of this.#replay(path.join(this.dir, f)).uncertain) out.push({ ...u, month: f.slice(6, 13), canReconcile: this.#reconcilable(u) });
    }
    return out;
  }

  /** Not while this process is still waiting for the provider, nor until the call's own timeout and a settling margin have passed. */
  #reconcilable(u) { return !this.inflight.has(u.id) && this.now() - u.sentAt >= RECONCILE_AFTER_MS; }

  /** A person's statement of what the provider actually charged for an uncertain request. Returns false if there is no such request. */
  reconcile(id, actualUsd) {
    if (!Number.isFinite(actualUsd) || actualUsd < 0 || !fs.existsSync(this.dir)) return false;
    for (const f of fs.readdirSync(this.dir).filter((n) => SPEND_FILE.test(n))) {
      const file = path.join(this.dir, f);
      const u = this.#replay(file).uncertain.find((x) => x.id === id);
      if (!u) continue;
      if (!this.#reconcilable(u)) throw new TooEarly('That request may still be running. Try again a few minutes after it was sent.');
      try { this.#write(file, { t: 's', id, actual: actualUsd, ts: this.now() }); } catch { return false; }
      return this.#replay(file).settled.has(id);
    }
    return false;
  }
}

const usd = (inTok, outTok, fb) => (inTok * fb.inputUsdPerMTok + outTok * fb.outputUsdPerMTok) / 1e6;

/**
 * One call to the user's OpenAI-compatible backup provider. Returns {ok:true, message, usage, costUsd} or {ok:false, failure}.
 * Input tokens are estimated as one per character (an upper bound) and output is capped, so the hold is a true worst case.
 */
export async function callBackup({ fb, key, ledger, messages, tools, body, fetchImpl = fetch }) {
  const maxOut = Math.min(Number.isInteger(body.max_tokens) && body.max_tokens > 0 ? body.max_tokens : fb.maxOutputTokens, fb.maxOutputTokens);
  const payload = { model: fb.model, messages, stream: false, max_tokens: maxOut };
  if (tools) payload.tools = tools;
  for (const k of ['temperature', 'top_p']) if (typeof body[k] === 'number') payload[k] = body[k];
  const text = JSON.stringify(payload);
  const worst = usd(text.length, maxOut, fb);
  const ticket = ledger.reserve(worst, fb.monthlyCapUsd);
  const notUsed = { ok: false, failure: { category: 'backup_cost_limit', status: 402, message: 'The backup model was not used: it would go over your monthly limit, or the limit could not be checked.' } };
  if (!ticket) return notUsed;
  if (!ledger.submit(ticket)) { ledger.settle(ticket, 0); return notUsed; } // not recorded as sent, so not sent

  let res;
  try {
    res = await fetchImpl(`${fb.baseUrl}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: text, signal: AbortSignal.timeout(BACKUP_TIMEOUT_MS) });
  } catch {
    ledger.settle(ticket, worst); // outcome unknown, so keep the worst case counted
    return { ok: false, failure: { category: 'backup_failed', status: 502, message: 'The backup provider could not be reached or did not answer in time.' } };
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    ledger.settle(ticket, 0);
    return { ok: false, failure: { category: 'backup_failed', status: 502, message: `The backup provider refused the request (HTTP ${res.status}).` } };
  }
  const message = data?.choices?.[0]?.message;
  const inTok = data?.usage?.prompt_tokens;
  const outTok = data?.usage?.completion_tokens;
  const known = Number.isFinite(inTok) && Number.isFinite(outTok);
  const costUsd = known ? usd(inTok, outTok, fb) : worst;
  ledger.settle(ticket, costUsd);
  if (!message) return { ok: false, failure: { category: 'backup_invalid_response', status: 502, message: 'The backup provider returned an unexpected response.' }, costUsd, tokens: known ? { input: inTok, output: outTok } : null };
  return { ok: true, message, data, costUsd, tokens: known ? { input: inTok, output: outTok } : null };
}
