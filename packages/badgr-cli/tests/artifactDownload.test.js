import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { artifactDownloadUrl } from '../src/artifactDownload.js';

describe('artifactDownloadUrl', () => {
  it('appends /v1/deployments/.../artifacts/download when baseUrl already ends in /v1', () => {
    expect(artifactDownloadUrl('https://aibadgr.com/v1', 'dep-abc')).toBe(
      'https://aibadgr.com/v1/deployments/dep-abc/artifacts/download',
    );
  });

  it('appends /v1 when baseUrl has no /v1 suffix', () => {
    expect(artifactDownloadUrl('https://aibadgr.com', 'dep-abc')).toBe(
      'https://aibadgr.com/v1/deployments/dep-abc/artifacts/download',
    );
  });

  it('normalizes a trailing slash on baseUrl', () => {
    expect(artifactDownloadUrl('https://aibadgr.com/v1/', 'dep-abc')).toBe(
      'https://aibadgr.com/v1/deployments/dep-abc/artifacts/download',
    );
  });

  it('treats a missing/empty baseUrl as an empty string prefix', () => {
    expect(artifactDownloadUrl('', 'dep-abc')).toBe('/v1/deployments/dep-abc/artifacts/download');
    expect(artifactDownloadUrl(undefined, 'dep-abc')).toBe('/v1/deployments/dep-abc/artifacts/download');
  });
});

let tarExtractBehavior = () => {};

// Matches the real node-tar v7 export shape: named exports only, no
// default — the mock previously provided both shapes ({ default: { x }, x
// }), which silently masked a real bug where the source destructured
// `{ default: tar }` and crashed with "Cannot read properties of undefined
// (reading 'x')" on every real extraction (found via a live artifact
// download, never caught by this test).
vi.mock('tar', () => {
  const x = vi.fn(async opts => tarExtractBehavior(opts));
  return { x };
});

const { downloadAndExtractArtifact } = await import('../src/artifactDownload.js');

describe('downloadAndExtractArtifact', () => {
  const config = { apiKey: 'test-key', baseUrl: 'https://example.test/v1' };
  let destDir;

  beforeEach(() => {
    tarExtractBehavior = ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, 'marker.txt'), 'ok');
    };
    destDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-artifact-dl-')), 'dest');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete global.fetch;
    fs.rmSync(path.dirname(destDir), { recursive: true, force: true });
  });

  it('creates destDir, downloads, and extracts', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
    await downloadAndExtractArtifact(config, 'dep-abc', destDir);

    expect(fs.existsSync(destDir)).toBe(true);
    expect(fs.existsSync(path.join(destDir, 'marker.txt'))).toBe(true);
    expect(global.fetch).toHaveBeenCalledWith(
      'https://example.test/v1/deployments/dep-abc/artifacts/download',
      { headers: { Authorization: 'Bearer test-key' } },
    );
  });

  it('throws an Error with httpStatus/statusText/bodyText set on a non-OK response', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 404, statusText: 'Not Found', text: async () => 'nope' });
    await expect(downloadAndExtractArtifact(config, 'dep-missing', destDir)).rejects.toMatchObject({
      httpStatus: 404,
      statusText: 'Not Found',
      bodyText: 'nope',
    });
  });

  it('includes the response body text in the default error message', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 500, statusText: 'Internal Server Error', text: async () => 'boom' });
    await expect(downloadAndExtractArtifact(config, 'dep-broken', destDir)).rejects.toThrow(/500 Internal Server Error — boom/);
  });

  it('propagates a network-level failure with no httpStatus set', async () => {
    global.fetch = vi.fn().mockRejectedValue(new Error('getaddrinfo ENOTFOUND'));
    let caught;
    try {
      await downloadAndExtractArtifact(config, 'dep-offline', destDir);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect(caught.message).toBe('getaddrinfo ENOTFOUND');
    expect(caught.httpStatus).toBeUndefined();
  });

  it('cleans up the temp tarball file after extraction', async () => {
    let capturedTmpFile;
    tarExtractBehavior = ({ file }) => { capturedTmpFile = file; };
    global.fetch = vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });

    await downloadAndExtractArtifact(config, 'dep-cleanup', destDir);

    expect(capturedTmpFile).toBeTruthy();
    expect(fs.existsSync(capturedTmpFile)).toBe(false);
  });
});
