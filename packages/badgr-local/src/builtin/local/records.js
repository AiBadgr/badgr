/**
 * Totals the money in a folder of records (invoices, receipts, bills), deterministically. A small model reading many files one by one
 * drops some, mistakes PAID for UNPAID and adds wrongly; this reads every file itself, adds in whole cents, and lists every file it could
 * not read with confidence instead of guessing. One file is one record.
 */
const MONEY = String.raw`(?:[A-Za-z]{2}\s?)?[$£€]?\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?\b`;
const UNPAID = /\b(unpaid|outstanding|overdue|past due|not paid|owing|owed)\b/i;
const PAID = /\b(paid in full|paid|settled|received)\b/i;
const VOID = /\b(void|cancelled|canceled|draft)\b/i;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whole cents from "1,200.50", "800", "$65.5". */
const cents = (whole, frac = '') => Number(whole.replace(/,/g, '')) * 100 + Number(frac.padEnd(2, '0') || 0);

/** Status from a file's words: 'unpaid', 'paid', 'void', or null when absent. Both paid and unpaid wording is 'conflict'. */
export function statusOf(text) {
  const t = text.replace(/\bnot paid\b/gi, 'unpaid');
  const unpaid = UNPAID.test(t); const paid = PAID.test(t.replace(/\bunpaid\b/gi, ''));
  if (VOID.test(t) && !unpaid && !paid) return 'void';
  if (unpaid && paid) return 'conflict';
  return unpaid ? 'unpaid' : paid ? 'paid' : null;
}

/** One record: { customer, cents, status } or { problem } saying why this file cannot be counted. */
export function parseRecord(text, { amountLabel = 'amount', groupLabel } = {}) {
  const labels = [...new Set([amountLabel, 'total', 'amount due', 'balance due'].map((l) => l.toLowerCase()))].map(esc).join('|');
  const found = [...text.matchAll(new RegExp(String.raw`\b(?:${labels})\s*(?:\(\w+\))?\s*[:=]?\s*${MONEY}`, 'gi'))].map((m) => cents(m[1], m[2]));
  const distinct = [...new Set(found)];
  if (!distinct.length) return { problem: `no "${amountLabel}" amount found` };
  if (distinct.length > 1) return { problem: `${distinct.length} different amounts found (${distinct.map((c) => (c / 100).toFixed(2)).join(', ')})` };
  const who = text.match(new RegExp(String.raw`\b(?:${groupLabel ? esc(groupLabel) : 'customer|client|bill to|billed to|payer'})\s*[:=]\s*([^\n\r]+?)(?=\s{2,}|\s+(?:amount|total|status|date|due|invoice|paid|unpaid)\b|[\n\r]|$)`, 'i'));
  const customer = who ? who[1].trim().replace(/[.,;]+$/, '') : '';
  const status = statusOf(text);
  return { cents: distinct[0], customer: customer || null, status };
}

const money = (n) => n.toFixed(2);
/** The report text, built from the computed result only (never from model words). */
export function reportText(r, status) {
  const head = status === 'any' ? 'Invoice report' : `${status[0].toUpperCase()}${status.slice(1)} invoice report`;
  const lines = [head, `Total: ${money(r.total)}`, `Files counted: ${r.counted.length}`, '', 'By customer:', ...(r.byCustomer.length ? r.byCustomer.map((c) => `- ${c.customer}: ${money(c.total)}`) : ['- none'])];
  if (!r.complete) lines.push('', `INCOMPLETE: ${r.unclear.length} file(s) could not be read with confidence and are not in the total:`, ...r.unclear.map((u) => `- ${u.file}: ${u.reason}`));
  return `${lines.join('\n')}\n`;
}

/**
 * @param files [{ file, text }]; @param status 'unpaid' | 'paid' | 'any'.
 * Counts a file only when its amount is unambiguous, it has a customer, and (when filtering) a clear status.
 */
export function totalRecords(files, { status = 'any', amountLabel, groupLabel } = {}) {
  const counted = []; const unclear = [];
  for (const { file, text } of files) {
    const r = parseRecord(text, { amountLabel, groupLabel });
    if (r.problem) { unclear.push({ file, reason: r.problem }); continue; }
    if (!r.customer) { unclear.push({ file, reason: 'no customer name found' }); continue; }
    if (status !== 'any' && (r.status === null || r.status === 'conflict')) { unclear.push({ file, reason: r.status === 'conflict' ? 'says both paid and unpaid' : 'no paid or unpaid wording' }); continue; }
    if (status !== 'any' && r.status !== status) continue;     // a clearly different status is left out on purpose, not "unclear"
    counted.push({ file, customer: r.customer, amount: r.cents / 100, status: r.status ?? 'not stated', _c: r.cents });
  }
  const by = new Map();
  for (const c of counted) by.set(c.customer, (by.get(c.customer) ?? 0) + c._c);
  const total = counted.reduce((a, c) => a + c._c, 0);
  return {
    total: total / 100,
    byCustomer: [...by].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([customer, c]) => ({ customer, total: c / 100 })),
    counted: counted.map(({ _c, ...c }) => c),
    unclear,
    complete: unclear.length === 0,
  };
}
