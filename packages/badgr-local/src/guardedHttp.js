/**
 * The only way a capability reaches the network. A capability never receives fetch, http or net: it receives
 * `ctx.http.get`, built by `createHttp()`, which enforces the host list the user approved, refuses private addresses
 * unless the policy allows them, bounds time, size and redirects, and returns text only.
 *
 * Private-address checks run inside the socket `lookup`, i.e. on the address actually connected to, so a hostname that
 * resolves differently on a second lookup (DNS rebinding) cannot reach an internal address.
 */
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';

export class HttpGuardError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function isPrivateAddress(ip) {
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isPrivateAddress(mapped[1]);
    return lower === '::' || lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower);
  }
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
}

const normHost = (h) => String(h).toLowerCase().replace(/^\[|\]$/g, '');

/**
 * One bounded GET. Returns {status, contentType, location, text, truncated}. Redirects are NOT followed here.
 * Throws HttpGuardError: unsupported_scheme, private_address, unreachable, timeout.
 */
export function guardedGet(urlString, { allowPrivate = false, timeoutMs = 8000, maxBytes = 262144, accept = '*/*' } = {}) {
  let url;
  try { url = new URL(urlString); } catch { return Promise.reject(new HttpGuardError('invalid_url', 'That is not a valid web address.')); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return Promise.reject(new HttpGuardError('unsupported_scheme', 'Only http and https addresses are allowed.'));
  if (url.username || url.password) return Promise.reject(new HttpGuardError('invalid_url', 'Addresses with a username or password are not allowed.'));
  const host = normHost(url.hostname);
  if (!allowPrivate && net.isIP(host) && isPrivateAddress(host)) return Promise.reject(new HttpGuardError('private_address', 'That address points to this computer or a private network.'));

  const lookup = (hostname, opts, cb) => {
    dns.lookup(hostname, { ...opts, all: false }, (err, address, family) => {
      if (err) return cb(err);
      if (!allowPrivate && isPrivateAddress(address)) return cb(new HttpGuardError('private_address', 'That address points to this computer or a private network.'));
      cb(null, address, family);
    });
  };

  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    let req = null;
    const timer = setTimeout(() => (req ? req.destroy(new HttpGuardError('timeout', 'The site took too long to answer.')) : reject(new HttpGuardError('timeout', 'The site took too long to answer.'))), timeoutMs);
    const fail = (e) => { clearTimeout(timer); reject(e instanceof HttpGuardError ? e : e?.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? new HttpGuardError('timeout', 'The site took too long to answer.') : e?.cause instanceof HttpGuardError ? e.cause : new HttpGuardError('unreachable', 'The site could not be reached.')); };
    try {
    req = lib.request(url, { method: 'GET', lookup, headers: { accept, 'accept-encoding': 'identity', 'user-agent': 'badgr-local/0.1' } }, (res) => {
      const chunks = [];
      let size = 0;
      let truncated = false;
      res.on('data', (c) => {
        if (truncated) return;
        size += c.length;
        if (size > maxBytes) {
          chunks.push(c.subarray(0, c.length - (size - maxBytes)));
          truncated = true;
          res.destroy();
          return;
        }
        chunks.push(c);
      });
      const done = () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode ?? 0, contentType: String(res.headers['content-type'] ?? ''), location: String(res.headers.location ?? ''), text: Buffer.concat(chunks).toString('utf8'), truncated });
      };
      res.on('end', done);
      res.on('close', () => { if (truncated) done(); });
      res.on('error', (e) => { if (!truncated) fail(e); });
    });
    req.on('error', fail);
    req.end();
    } catch (e) { fail(e); }
  });
}

/**
 * Builds the `ctx.http` service for one capability. `policy()` is read on every call so a settings change applies at
 * once: {hosts: string[], allowPrivate: boolean}. A host not in `hosts` is refused, on every redirect hop too.
 */
export function createHttp(policy, { maxRedirects = 3, ...limits } = {}) {
  const check = (u) => {
    const { hosts } = policy();
    if (!hosts.includes(normHost(u.hostname))) throw new HttpGuardError('host_not_allowed', 'That site is not on the list of sites this capability may use.');
  };
  return {
    async get(urlString, opts = {}) {
      let current;
      try { current = new URL(urlString); } catch { throw new HttpGuardError('invalid_url', 'That is not a valid web address.'); }
      for (let hop = 0; hop <= maxRedirects; hop += 1) {
        check(current);
        const r = await guardedGet(current.href, { allowPrivate: policy().allowPrivate, ...limits, ...opts });
        if (r.status >= 300 && r.status < 400 && r.location) {
          if (hop === maxRedirects) throw new HttpGuardError('too_many_redirects', 'The site redirected too many times.');
          try { current = new URL(r.location, current); } catch { throw new HttpGuardError('invalid_url', 'The site sent a bad redirect.'); }
          continue;
        }
        return { status: r.status, contentType: r.contentType, text: r.text, truncated: r.truncated };
      }
      throw new HttpGuardError('too_many_redirects', 'The site redirected too many times.');
    },
  };
}
