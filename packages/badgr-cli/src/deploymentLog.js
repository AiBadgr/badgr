// Shared customer-facing filtering for `/deployments/{id}/logs` lines.
//
// The backend (DeploymentService.get_logs()) already keeps provider names,
// pod IDs, and raw provider status out of what it returns for a finite job
// once it's ready or finished -- the one exception is while readiness is
// still being actively probed (health_path set, not yet ready), where the
// same provider_status=/uptime= evidence is deliberately included, since
// that's exactly the window where "pod alive but app not answering" vs.
// "stuck in a crash loop" needs telling apart. This module is the
// client-side half either way: structured `[dep-...] field=value`
// meta-lines carry state the CLI renders elsewhere (status bar, SSH line),
// so they're suppressed from the printed log stream. Kept in one place so
// `badgr run`/`badgr launch` (live streaming) and `badgr logs` (fetch/follow)
// can't drift on which fields they hide.

// Structured `[dep-...] field=value` lines rendered elsewhere, not printed as log text.
export const DEPLOYMENT_META_LOG_RE =
  /^\[dep-[^\]]+\] (status|gpu|region|endpoint|cost|receipt|provider_status|uptime)=/;

// Inline provider-status fields that can appear embedded in a line rather than
// as a whole `[dep-...] field=value` meta-line.
const INLINE_PROVIDER_FIELD_RE = /\b(gpu_util|cpu_util|provider_status|uptime)=/;

export function isMetaLogLine(line) {
  return DEPLOYMENT_META_LOG_RE.test(line) || INLINE_PROVIDER_FIELD_RE.test(line);
}

export function isErrorLogLine(line) {
  return /^error\b/i.test(line) || /Error response from daemon/i.test(line);
}

// Extracts the customer-safe "Could not start endpoint" attempt block a
// failed `badgr serve` launch records (see backend's
// customer_presenter.serve_attempt_summary / the "serve_attempts_summary"
// deployment event) out of a raw /logs line array. That block is recorded
// as one of the earliest customer-facing events, so it appears before the
// first structured `[dep-...] field=value` meta-line this module already
// knows how to recognize -- reused here as the block's own end boundary,
// rather than inventing a second line format to bound it.
export function extractServeAttemptsBlock(lines) {
  const startIdx = lines.indexOf('Could not start endpoint');
  if (startIdx === -1) return null;
  const block = [];
  for (let i = startIdx; i < lines.length; i++) {
    if (i > startIdx && DEPLOYMENT_META_LOG_RE.test(lines[i])) break;
    block.push(lines[i]);
  }
  // Trim trailing blank lines the meta-line boundary may have left behind.
  while (block.length && block[block.length - 1] === '') block.pop();
  return block;
}

// Extract structured values from provider-status lines so the CLI can show
// them nicely (e.g. the SSH line in `badgr run`'s status bar).
export function parseProviderStatusLine(line) {
  const gpuUtil = line.match(/\bgpu_util=([\d.]+)%/);
  const cpuUtil = line.match(/\bcpu_util=([\d.]+)%/);
  const ssh     = line.match(/\bssh=(\S+)/);
  const provSt  = line.match(/\bprovider_status=(\S+)/);
  return {
    gpuUtil: gpuUtil ? parseFloat(gpuUtil[1]) : null,
    cpuUtil: cpuUtil ? parseFloat(cpuUtil[1]) : null,
    ssh: ssh ? ssh[1] : null,
    providerStatus: provSt ? provSt[1] : null,
  };
}

/**
 * `badgr run` jobs report the last ~2KB of their combined stdout/stderr in the completion callback as
 * `BADGR_STDOUT_B64: <base64>` (base64 so it is JSON-safe without escaping). Expand any such marker in a
 * log line into the decoded text, one entry per output line, so users see their command's actual output and
 * not only its exit code. A line without the marker, or with undecodable data, is returned unchanged.
 */
/**
 * Collapse carriage-return progress redraws the way a terminal would show them: only the last non-empty
 * segment of a "\r"-rewritten line survives, so a 200-update download bar becomes its final state while the
 * surrounding result output is kept untouched.
 */
export function collapseCarriageReturns(text) {
  const s = String(text ?? '');
  if (!s.includes('\r')) return s;
  return s
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(l => {
      if (!l.includes('\r')) return l;
      const parts = l.split('\r').filter(p => p.trim() !== '');
      return parts.length ? parts[parts.length - 1] : '';
    })
    .join('\n');
}

export function expandOutputLine(line) {
  const text = collapseCarriageReturns(line);
  const m = text.match(/BADGR_STDOUT_B64:\s*([A-Za-z0-9+/=]+)/);
  if (!m) return [text];
  let decoded;
  try {
    decoded = Buffer.from(m[1], 'base64').toString('utf8');
  } catch {
    return [text];
  }
  const rest = text.slice(0, m.index).replace(/\|\s*$/, '').trimEnd();
  const out = [];
  if (rest) out.push(rest);
  out.push('Output (last 2KB):');
  for (const l of collapseCarriageReturns(decoded).replace(/\s+$/, '').split('\n')) out.push(`  ${l}`);
  return out;
}
