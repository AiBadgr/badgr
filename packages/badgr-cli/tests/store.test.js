import { describe, it, expect, afterEach } from 'vitest';
import { tmpdir } from 'os';
import { join } from 'path';
import { rmSync, existsSync, statSync } from 'fs';
import {
  loadStore, saveStore,
  addDeployment, updateDeployment, removeDeployment, findDeployment, listDeployments,
  addReceipt, updateReceipt, listReceipts, findReceipt,
  generateDeploymentId, generateReceiptId,
} from '../src/store.js';

const tmp  = join(tmpdir(), `gpu-store-test-${process.pid}`);
const file = join(tmp, 'deployments.json');

afterEach(() => {
  if (existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
});

const makeDep = (overrides = {}) => ({
  id:          generateDeploymentId(),
  name:        'test-dep',
  type:        'endpoint',
  gpu:         'RTX_4090',
  count:       1,
  status:      'running',
  provider:    'vastai',
  endpointUrl: 'https://api.gpu.ai/v1',
  createdAt:   new Date().toISOString(),
  ...overrides,
});

describe('generateDeploymentId / generateReceiptId', () => {
  it('deploymentId starts with dep-', () => {
    expect(generateDeploymentId()).toMatch(/^dep-[a-f0-9]{8}$/);
  });

  it('receiptId starts with rcpt-', () => {
    expect(generateReceiptId()).toMatch(/^rcpt-[a-f0-9]{10}$/);
  });

  it('generates unique IDs', () => {
    const ids = new Set(Array.from({ length: 50 }, () => generateDeploymentId()));
    expect(ids.size).toBe(50);
  });
});

describe('loadStore / saveStore', () => {
  it('returns empty store when file does not exist', () => {
    const store = loadStore('/nonexistent/path/deps.json');
    expect(store.deployments).toEqual([]);
    expect(store.receipts).toEqual([]);
  });

  it('round-trips data', () => {
    const data = { deployments: [makeDep()], receipts: [] };
    saveStore(data, file);
    expect(loadStore(file).deployments).toHaveLength(1);
  });
});

describe('store file permissions', () => {
  it.skipIf(process.platform === 'win32')('is readable by the owner only', () => {
    saveStore({ deployments: [makeDep({ endpointKey: 'bge_x' })], receipts: [] }, file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe('addDeployment / listDeployments / findDeployment', () => {
  it('adds and retrieves by id', () => {
    const dep = makeDep({ id: 'dep-aaa' });
    addDeployment(dep, file);
    expect(findDeployment('dep-aaa', file)).toMatchObject({ id: 'dep-aaa' });
  });

  it('retrieves by name', () => {
    addDeployment(makeDep({ name: 'my-model' }), file);
    expect(findDeployment('my-model', file)).toMatchObject({ name: 'my-model' });
  });

  it('returns null for missing deployment', () => {
    expect(findDeployment('not-there', file)).toBeNull();
  });

  it('listDeployments returns all', () => {
    addDeployment(makeDep({ id: 'dep-1', name: 'd1' }), file);
    addDeployment(makeDep({ id: 'dep-2', name: 'd2' }), file);
    expect(listDeployments(file)).toHaveLength(2);
  });
});

describe('updateDeployment', () => {
  it('updates status field', () => {
    const dep = makeDep({ id: 'dep-upd' });
    addDeployment(dep, file);
    const updated = updateDeployment('dep-upd', { status: 'stopped' }, file);
    expect(updated.status).toBe('stopped');
    expect(findDeployment('dep-upd', file).status).toBe('stopped');
  });

  it('returns null for missing deployment', () => {
    expect(updateDeployment('dep-missing', { status: 'stopped' }, file)).toBeNull();
  });
});

describe('removeDeployment', () => {
  it('removes and returns deployment', () => {
    addDeployment(makeDep({ id: 'dep-rm' }), file);
    const removed = removeDeployment('dep-rm', file);
    expect(removed.id).toBe('dep-rm');
    expect(findDeployment('dep-rm', file)).toBeNull();
  });

  it('returns null when not found', () => {
    expect(removeDeployment('dep-missing', file)).toBeNull();
  });
});

describe('addReceipt / listReceipts', () => {
  it('stores and retrieves receipts newest-first', () => {
    addReceipt({ receiptId: 'r1', action: 'gpu up' }, file);
    addReceipt({ receiptId: 'r2', action: 'gpu down' }, file);
    const receipts = listReceipts(10, file);
    expect(receipts[0].receiptId).toBe('r2'); // newest first
    expect(receipts[1].receiptId).toBe('r1');
  });

  it('respects limit', () => {
    for (let i = 0; i < 5; i++) {
      addReceipt({ receiptId: `r${i}`, action: 'gpu up' }, file);
    }
    expect(listReceipts(3, file)).toHaveLength(3);
  });
});

describe('findReceipt', () => {
  // comfy.batch / train.lora mint a local rcpt- id that points at a job_id —
  // `badgr receipts <id>` needs to resolve either the receipt id itself or
  // the job_id back to the same local record (see receipts.js).
  it('finds a receipt by its own receiptId', () => {
    addReceipt({ receiptId: 'rcpt-1', type: 'comfy.batch', job_id: 'job_abc' }, file);
    const found = findReceipt('rcpt-1', file);
    expect(found?.job_id).toBe('job_abc');
  });

  it('finds a receipt by job_id', () => {
    addReceipt({ receiptId: 'rcpt-2', type: 'train.lora', job_id: 'job_def' }, file);
    const found = findReceipt('job_def', file);
    expect(found?.receiptId).toBe('rcpt-2');
  });

  it('returns null when nothing matches', () => {
    expect(findReceipt('nope', file)).toBeNull();
  });
});

describe('updateReceipt', () => {
  it('merges updates into an existing receipt', () => {
    addReceipt({ receiptId: 'r-upd', action: 'badgr run', status: 'running' }, file);
    updateReceipt('r-upd', { status: 'completed', finalCost: 0.012, runtimeSeconds: 42 }, file);
    const [r] = listReceipts(1, file);
    expect(r.status).toBe('completed');
    expect(r.finalCost).toBe(0.012);
    expect(r.runtimeSeconds).toBe(42);
    expect(r.action).toBe('badgr run'); // preserved
  });

  it('returns null for unknown receipt id', () => {
    expect(updateReceipt('no-such-id', { status: 'done' }, file)).toBeNull();
  });

  it('records a serve failure receipt with failureType=infrastructure', () => {
    addReceipt({
      receiptId:   'r-serve-fail',
      action:      'badgr serve',
      model:       'meta-llama/Llama-3.1-8B-Instruct',
      gpu:         'L40S',
      status:      'failed',
      failureType: 'infrastructure',
      createdAt:   new Date().toISOString(),
    }, file);
    const [r] = listReceipts(1, file);
    expect(r.failureType).toBe('infrastructure');
    expect(r.action).toBe('badgr serve');
    expect(r.status).toBe('failed');
  });

  it('updates a serve receipt to health_check_timeout', () => {
    addReceipt({ receiptId: 'r-hc', action: 'badgr serve', status: 'provisioning' }, file);
    updateReceipt('r-hc', { status: 'health_check_timeout' }, file);
    const receipts = listReceipts(10, file);
    const r = receipts.find(x => x.receiptId === 'r-hc');
    expect(r.status).toBe('health_check_timeout');
  });
});
