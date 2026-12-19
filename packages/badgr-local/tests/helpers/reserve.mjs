// Child process for the cross-process spend tests: reserve against the shared ledger and, if given, settle at once.
import { SpendLedger } from '../../src/fallback.js';
const [dir, usd, cap, actual] = process.argv.slice(2);
const l = new SpendLedger(dir);
const t = l.reserve(Number(usd), Number(cap));
if (t && actual !== undefined) l.settle(t, Number(actual));
process.stdout.write(t ? 'held' : 'refused');
