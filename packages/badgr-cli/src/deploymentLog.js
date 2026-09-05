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
