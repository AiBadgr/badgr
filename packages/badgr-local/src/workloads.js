/**
 * `badgr local work`: three small, useful coding jobs done by the running local model, each checked by tests or a schema,
 * with the time and tokens they took. A model saying it finished counts for nothing; only the check decides.
 */
import fs from 'node:fs';
import path from 'node:path';
import { extractCode } from './taskCheck.js';

export const WORKLOADS_VERSION = 1;

const LEAP = `def is_leap_year(year):
    return year % 4 == 0 and (year % 100 != 0 or year % 400 == 0)
`;
/** Wrong versions of the function above: useful tests must catch every one. */
const LEAP_MUTANTS = [
  'def is_leap_year(year):\n    return year % 4 == 0\n',
  'def is_leap_year(year):\n    return year % 4 == 0 and year % 100 != 0\n',
  'def is_leap_year(year):\n    return True\n',
];

const INVOICE = `Invoice INV-2041 from Northwind Traders.
Please pay 3 boxes of paper at 12.50 USD each and 2 toner cartridges at 40.00 USD each.
Total due: 117.50 USD.`;

export const WORKLOADS = Object.freeze([
  {
    id: 'implement', title: 'Implement a function', file: 'word_count.py',
    prompt: 'Write a Python function word_count(text) that returns a dict mapping each word, in lower case, to the number of times it appears. Words are runs of letters and digits; punctuation and spaces separate them.',
  },
  {
    id: 'tests', title: 'Write unit tests', file: 'test_leap.py', given: { 'leap.py': LEAP },
    prompt: `This is leap.py:\n\n${LEAP}\nWrite unit tests for is_leap_year as plain functions named test_... that use only assert statements (no pytest, no unittest). Cover ordinary years, century years and years divisible by 400 with no more than eight assertions in total. Start the file with: from leap import is_leap_year`,
  },
  {
    id: 'extract', title: 'Extract structured data', file: 'invoice.json', data: true,
    prompt: `Extract the data from this text as one JSON object with exactly these keys: "invoice_number" (string), "currency" (string), "total" (number), "items" (list of objects with "name" (string), "quantity" (integer), "unit_price" (number)).\n\n${INVOICE}`,
  },
]);

/** The reply's JSON object, or null. */
export function extractJson(text) {
  const t = String(text ?? '').replace(/<think>[\s\S]*?<\/think>/gi, '');
  const fence = /```(?:json)?\s*\n([\s\S]*?)```/i.exec(t);
  const body = fence ? fence[1] : t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1);
  try { return JSON.parse(body); } catch { return null; }
}

/** Why the extracted invoice is wrong, or null when it matches the schema and the source text. */
export function invoiceProblem(v) {
  const keys = (o) => Object.keys(o).sort().join(',');
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'The output is not a JSON object.';
  if (keys(v) !== 'currency,invoice_number,items,total') return 'The keys do not match the schema.';
  if (typeof v.invoice_number !== 'string' || typeof v.currency !== 'string' || typeof v.total !== 'number' || !Array.isArray(v.items)) return 'A value has the wrong type.';
  if (!v.items.every((i) => i && keys(i) === 'name,quantity,unit_price' && typeof i.name === 'string' && Number.isInteger(i.quantity) && typeof i.unit_price === 'number')) return 'An item does not match the schema.';
  // Each item of the source appears exactly once, under its own name, with its own quantity and price.
  const named = (item) => item.name.trim().toLowerCase().replace(/\s+/g, ' ');
  const matched = ITEMS.every((want) => v.items.filter((i) => want.names.includes(named(i)) && i.quantity === want.quantity && i.unit_price === want.unitPrice).length === 1);
  if (v.invoice_number !== 'INV-2041' || v.currency !== 'USD' || v.total !== 117.5 || v.items.length !== ITEMS.length || !matched) return 'The values do not match the source text.';
  return null;
}

/** The only ways of naming each item that the source text supports, with its quantity and price. */
const ITEMS = [
  { names: ['paper', 'box of paper', 'boxes of paper', 'paper box', 'paper boxes'], quantity: 3, unitPrice: 12.5 },
  { names: ['toner', 'toner cartridge', 'toner cartridges'], quantity: 2, unitPrice: 40 },
];

const PY_DONE = "\n_done = print('CHECK_OK')\n";
const WORD_COUNT_TESTS = `
assert word_count("") == {}
assert word_count("The cat saw the CAT.") == {"the": 2, "cat": 2, "saw": 1}
assert word_count("a1, b2;a1\\nb2 b2") == {"a1": 2, "b2": 3}
assert word_count("  ...  ") == {}
`;

/** The model's tests joined to one version of the module, followed by a call to every test function. */
function testProgram(tests, module) {
  const own = tests.split('\n').filter((l) => !/^\s*(from\s+leap\s+import\b|import\s+leap\b)/.test(l)).join('\n');
  return `${module}
import types as _types
leap = _types.SimpleNamespace(is_leap_year=is_leap_year)
${own}

_tests = [f for n, f in list(globals().items()) if n.startswith('test') and callable(f)]
assert _tests
for _t in _tests:
    _t()
${PY_DONE}`;
}

/** {status: 'passed' | 'failed' | 'not_verified', detail}. Model code only ever runs inside the offline sandbox. */
export async function verifyOutput(workload, output, sandbox) {
  if (!String(output ?? '').trim()) return { status: 'failed', detail: 'No output was produced.' };
  if (workload.data) {
    const problem = invoiceProblem(extractJson(output));
    return problem ? { status: 'failed', detail: problem } : { status: 'passed', detail: 'Matches the schema and the source text.' };
  }
  const available = await sandbox.available('python');
  if (!available.ok) return { status: 'not_verified', detail: `Not verified: ${available.reason} Model code is never run without that isolation.` };
  const code = extractCode(output);
  const runs = async (program) => {
    const out = await sandbox.run({ language: 'python', code: program, seconds: 10, portable: true });
    if (!out.ok) throw new Error(out.message ?? 'The sandbox could not run the code.');
    return out.exitCode === 0 && /CHECK_OK/.test(out.stdout);
  };
  try {
    if (workload.id === 'implement') {
      return await runs(`${code}\n${WORD_COUNT_TESTS}${PY_DONE}`) ? { status: 'passed', detail: 'Passed 4 acceptance tests.' } : { status: 'failed', detail: 'Did not pass the acceptance tests.' };
    }
    if (!await runs(testProgram(code, LEAP))) return { status: 'failed', detail: 'The tests fail on a correct implementation (or there are none).' };
    let caught = 0;
    for (const mutant of LEAP_MUTANTS) if (!await runs(testProgram(code, mutant))) caught += 1;
    return caught === LEAP_MUTANTS.length
      ? { status: 'passed', detail: `Pass on a correct implementation and catch all ${caught} broken ones.` }
      : { status: 'failed', detail: `Only caught ${caught} of ${LEAP_MUTANTS.length} broken implementations.` };
  } catch (e) { return { status: 'not_verified', detail: e.message }; }
}

const round = (n, d) => Math.round(n * 10 ** d) / 10 ** d;
const sumOrNull = (list) => (list.length && list.every((n) => Number.isFinite(n)) ? list.reduce((a, b) => a + b, 0) : null);

/** Time and tokens, and money only where the person gave the figures to work it out. Unknown is null, never a guess. */
export function totals(results, { watts = null, pricePerKwh = null, paidInputUsdPerMTok = null, paidOutputUsdPerMTok = null } = {}) {
  const seconds = round(results.reduce((s, r) => s + r.seconds, 0), 1);
  const inputTokens = sumOrNull(results.map((r) => r.inputTokens));
  const outputTokens = sumOrNull(results.map((r) => r.outputTokens));
  return {
    passed: results.filter((r) => r.status === 'passed').length, of: results.length, seconds, inputTokens, outputTokens,
    electricityEstimate: watts !== null && pricePerKwh !== null ? round((watts / 1000) * (seconds / 3600) * pricePerKwh, 6) : null,
    paidEquivalentUsdEstimate: paidInputUsdPerMTok !== null && paidOutputUsdPerMTok !== null && inputTokens !== null && outputTokens !== null
      ? round((inputTokens * paidInputUsdPerMTok + outputTokens * paidOutputUsdPerMTok) / 1e6, 6) : null,
  };
}

/**
 * Runs the workloads one at a time. `generate(workload, dir, signal)` produces the output text (through the API or a coding
 * tool) and `usage()` returns the tokens of the requests made since its last call. Finished results are written after every
 * job, so cancelling or crashing later keeps them.
 */
export async function runWorkloads({ dir, generate, usage, sandbox, meta = {}, prices = {}, signal = null, say = () => {}, now = () => Date.now(), items = WORKLOADS }) {
  const startedAt = new Date(now()).toISOString();
  const results = [];
  const report = () => ({ version: WORKLOADS_VERSION, startedAt, ...meta, cancelled: Boolean(signal?.aborted), results, totals: totals(results, prices) });
  const save = () => fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(report(), null, 2), { mode: 0o600 });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const workload of items) {
    if (signal?.aborted) break;
    const work = path.join(dir, workload.id);
    fs.mkdirSync(work, { recursive: true, mode: 0o700 });
    for (const [name, text] of Object.entries(workload.given ?? {})) fs.writeFileSync(path.join(work, name), text);
    say(`${workload.title}...`);
    const t0 = now();
    let output = '';
    let problem = null;
    try { output = await generate(workload, work, signal); } catch (e) { problem = e.message; }
    if (signal?.aborted) break;
    const seconds = round((now() - t0) / 1000, 1);
    const tokens = await usage().catch(() => ({ inputTokens: null, outputTokens: null }));
    const check = problem ? { status: 'failed', detail: problem } : await verifyOutput(workload, output, sandbox);
    if (output) fs.writeFileSync(path.join(work, workload.file), output);
    results.push({ id: workload.id, title: workload.title, ...check, seconds, inputTokens: tokens.inputTokens, outputTokens: tokens.outputTokens, output: output ? path.join(work, workload.file) : null });
    say(`  ${check.status === 'passed' ? 'Verified' : check.status === 'failed' ? 'Failed' : 'Not verified'}: ${check.detail} (${seconds}s)`);
    save();
  }
  save();
  return report();
}
