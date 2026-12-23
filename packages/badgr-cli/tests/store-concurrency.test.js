import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { addReceipt, addDeployment, loadStore } from '../src/store.js';

const STORE_MODULE = pathToFileURL(resolve(import.meta.dirname, '../src/store.js')).href; // ESM import needs a URL on Windows

function runWriter(storeFile, n) {
  const code = `
    import { addReceipt, addDeployment } from ${JSON.stringify(STORE_MODULE)};
    const file = ${JSON.stringify(storeFile)};
    for (let i = 0; i < 15; i++) {
      addReceipt({ receiptId: 'rcpt-${n}-' + i, deploymentId: 'dep-${n}-' + i }, file);
      addDeployment({ id: 'dep-${n}-' + i, name: 'w${n}-' + i }, file);
    }`;
  return new Promise((res, rej) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'inherit' });
    p.on('exit', (c) => (c === 0 ? res() : rej(new Error(`writer ${n} exited ${c}`))));
  });
}

describe('local store under concurrent CLI processes', () => {
  it('keeps every receipt and deployment written by parallel processes', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'badgr-store-')), 'deployments.json');
    await Promise.all([0, 1, 2, 3, 4, 5].map((n) => runWriter(file, n)));
    const store = loadStore(file);
    expect(store.deployments).toHaveLength(6 * 15);
    expect(store.receipts).toHaveLength(6 * 15);
    expect(new Set(store.receipts.map((r) => r.receiptId)).size).toBe(6 * 15);
    expect(() => JSON.parse(readFileSync(file, 'utf8'))).not.toThrow();
  });

  it('still behaves like a plain store for a single writer', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'badgr-store-')), 'deployments.json');
    addReceipt({ receiptId: 'rcpt-a' }, file);
    addDeployment({ id: 'dep-a', name: 'a' }, file);
    expect(loadStore(file).receipts[0].receiptId).toBe('rcpt-a');
    expect(loadStore(file).deployments[0].id).toBe('dep-a');
  });
});
