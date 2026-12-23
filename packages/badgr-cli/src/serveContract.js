// Serve contract this CLI was built against. backend/serve_contract.json is the record; the CI check
// (scripts/ci/check_serve_contract.py) and tests/serve-contract.test.js fail if this copy drifts from it.
export const SERVE_CONTRACT_VERSION = 1;
export const SERVE_CONTRACT_HEADER = 'X-Badgr-Serve-Contract';
export const SERVE_REQUEST_FIELDS = Object.freeze([
  'allow_duplicate',
  'comfy_models',
  'comfyui_args',
  'command',
  'endpoint_api_key',
  'env',
  'exclude',
  'extra_args',
  'funding_tier',
  'gpu',
  'gpu_count',
  'gpu_strict',
  'health_path',
  'idempotency_key',
  'idle_timeout_minutes',
  'image',
  'input_files',
  'max_cost_usd',
  'max_price_per_hour',
  'max_runtime_minutes',
  'min_disk_gb',
  'min_vram',
  'model',
  'mounts',
  'name',
  'persistent_storage_gb',
  'persistent_storage_path',
  'port',
  'profile',
  'profile_version',
  'providers',
  'region',
  'require_aws_only',
  'runtime',
  'startup_timeout_minutes',
  'target',
  'task',
  'tier',
  'verify_model',
]);
export const SERVE_STATES = Object.freeze([
  'provisioning',
  'starting',
  'ready',
  'verified',
  'recovering',
  'stopping',
  'stopped',
  'failed',
  'teardown_unconfirmed',
]);

/** Fields in a /serve body that the contract does not define. A CLI bug, never silently dropped by the backend. */
export function unsupportedServeFields(body) {
  if (!body || typeof body !== 'object') return [];
  return Object.keys(body).filter((key) => !SERVE_REQUEST_FIELDS.includes(key));
}
