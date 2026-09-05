import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * Resolves the /v1/deployments/{id}/artifacts/download URL from a
 * configured baseUrl, whether or not it already ends in /v1.
 */
export function artifactDownloadUrl(baseUrl, deploymentId) {
  const base = String(baseUrl || '').replace(/\/v1\/?$/, '').replace(/\/+$/, '');
  return `${base}/v1/deployments/${deploymentId}/artifacts/download`;
}

/**
 * Downloads a deployment's artifact tar.gz and extracts it into destDir
 * (created if needed). Shared by `badgr pull`, `badgr artifacts`, and
 * `badgr batch artifacts` — the only thing that differs between them is
 * how each wraps a non-OK response into a user-facing message.
 *
 * On a non-OK response, throws an Error with `.httpStatus`/`.statusText`/
 * `.bodyText` set so callers can build their own message; the thrown
 * Error's own `.message` is a reasonable generic fallback. A network-level
 * failure (DNS, connection refused, etc.) propagates as whatever `fetch`
 * itself throws, with no `.httpStatus` — callers can use that distinction
 * to tell "couldn't reach Badgr" apart from "Badgr said no".
 */
export async function downloadAndExtractArtifact(config, deploymentId, destDir) {
  fs.mkdirSync(destDir, { recursive: true });

  const res = await fetch(artifactDownloadUrl(config.baseUrl, deploymentId), {
    headers: { Authorization: `Bearer ${config.apiKey}` },
  });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    const err = new Error(`artifact download failed: ${res.status} ${res.statusText}${bodyText ? ` — ${bodyText}` : ''}`);
    err.httpStatus = res.status;
    err.statusText = res.statusText;
    err.bodyText = bodyText;
    throw err;
  }

  const bytes = Buffer.from(await res.arrayBuffer());
  const tmpFile = path.join(os.tmpdir(), `badgr-artifact-${deploymentId}-${Date.now()}.tar.gz`);
  fs.writeFileSync(tmpFile, bytes);
  try {
    // node-tar (v7) has no default export — only named exports (x, c, ...).
    // Destructuring `default` here always resolved to undefined, crashing
    // every real extraction with "Cannot read properties of undefined
    // (reading 'x')" — found via a live badgr artifacts/pull download.
    const { x } = await import('tar');
    await x({ file: tmpFile, cwd: destDir });
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}
