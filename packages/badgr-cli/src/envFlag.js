// Shared by every command that accepts repeated `--env KEY=VALUE` flags
// (run, serve, comfyui, train, transcribe, embed).
export function parseEnvFlag(envList) {
  const obj = {};
  for (const kv of (envList || [])) {
    const idx = kv.indexOf('=');
    if (idx > 0) obj[kv.slice(0, idx)] = kv.slice(idx + 1);
  }
  return obj;
}
