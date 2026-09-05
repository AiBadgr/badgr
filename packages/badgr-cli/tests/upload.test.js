/**
 * badgr run — local-project upload flow (regression).
 *
 * Guards the bug where `_uploadCodeZip` imported `node-fetch` (an undeclared
 * dependency) and the `form-data` package: both broke `badgr run . --cmd …`
 * with "Cannot find package 'form-data'". The upload now uses Node's built-in
 * FormData / Blob / fetch (Node >=18), so the CLI needs no extra HTTP deps.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { _uploadCodeZip } from '../src/commands/run.js';

const chalk = { dim: (s) => s, bold: (s) => s, red: (s) => s };

let tmpDir;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-upload-test-'));
  fs.writeFileSync(path.join(tmpDir, 'hello.py'), "print('hi')\n");
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('_uploadCodeZip (local-project flow)', () => {
  it('uses built-in fetch + FormData and returns the backend code_uri', async () => {
    // Built-ins must exist in the supported Node runtime — if these are
    // undefined the upload would fall back to the missing node-fetch/form-data.
    expect(typeof fetch).toBe('function');
    expect(typeof FormData).toBe('function');
    expect(typeof Blob).toBe('function');

    let captured = null;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, opts) => {
      captured = { url, opts };
      return { ok: true, json: async () => ({ code_uri: 'https://aibadgr.com/v1/uploads/up_x/download?token=t' }) };
    });

    const config = { apiKey: 'sk-test', baseUrl: 'https://aibadgr.com/v1' };
    const codeUri = await _uploadCodeZip(config, tmpDir, chalk);

    expect(codeUri).toBe('https://aibadgr.com/v1/uploads/up_x/download?token=t');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(captured.url).toBe('https://aibadgr.com/v1/uploads');
    expect(captured.opts.method).toBe('POST');
    expect(captured.opts.body).toBeInstanceOf(FormData);
    expect(captured.opts.body.get('file')).toBeInstanceOf(Blob);
    expect(captured.opts.headers.Authorization).toBe('Bearer sk-test');
    // fetch derives the multipart Content-Type/boundary from the FormData body —
    // the CLI must NOT set it manually (that was the form-data getHeaders() path).
    expect(captured.opts.headers['Content-Type']).toBeUndefined();
  });

  it('throws a clear error and still deletes the temp zip when upload fails', async () => {
    const listZips = () =>
      new Set(fs.readdirSync(os.tmpdir()).filter(f => f.startsWith('badgr-upload-') && f.endsWith('.zip')));
    const before = listZips();

    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      text: async () => 'boom',
    });

    const config = { apiKey: 'sk-test', baseUrl: 'https://aibadgr.com/v1' };
    await expect(_uploadCodeZip(config, tmpDir, chalk)).rejects.toThrow(/Upload failed: 500/);

    // The temp zip created by THIS call must be cleaned up even on failure.
    const after = listZips();
    const newLeftovers = [...after].filter(f => !before.has(f));
    expect(newLeftovers).toEqual([]);
  });
});
