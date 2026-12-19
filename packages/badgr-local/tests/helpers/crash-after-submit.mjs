// Child process that reserves, records the request as sent, and then dies without ever settling (a real crash).
import { SpendLedger } from '../../src/fallback.js';
const [dir, usd, cap] = process.argv.slice(2);
const l = new SpendLedger(dir);
const t = l.reserve(Number(usd), Number(cap));
if (!t || !l.submit(t)) { process.stdout.write('refused'); process.exit(0); }
process.stdout.write(t.id);
process.kill(process.pid, 'SIGKILL');
