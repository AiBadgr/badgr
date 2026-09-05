import { describe, it, expect, vi, beforeEach } from 'vitest';
import { callApi, listModels, chatCompletion, submitJob, getJobStatus, listReceipts, getReceipt, runJob, serveModel, uploadBlob } from '../src/api.js';

const mockConfig = { apiKey: 'sk-test', baseUrl: 'https://api.test/v1', defaultModel: 'llama-3' };

function mockFetch(data, ok = true, status = 200) {
  global.fetch = vi.fn().mockResolvedValue({
    ok, status,
    json:  async () => data,
    text:  async () => JSON.stringify(data),
  });
}

describe('callApi', () => {
  it('includes Authorization header', async () => {
    mockFetch({ data: [] });
    await callApi('/models', { apiKey: 'sk-abc', baseUrl: 'https://api.test/v1' });
    const [, init] = global.fetch.mock.calls[0];
    expect(init.headers.Authorization).toBe('Bearer sk-abc');
  });

  it('throws on non-ok response with status code', async () => {
    mockFetch('Unauthorized', false, 401);
    await expect(callApi('/models', { apiKey: 'bad', baseUrl: 'https://api.test/v1' })).rejects.toThrow('401');
  });

  it('sends JSON body for POST', async () => {
    mockFetch({ id: 'j1' });
    await callApi('/jobs', { method: 'POST', apiKey: 'sk-x', baseUrl: 'https://api.test/v1', body: { script: 'a.py' } });
    expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toEqual({ script: 'a.py' });
  });

  it('omits body for GET', async () => {
    mockFetch({});
    await callApi('/models', { apiKey: 'x', baseUrl: 'https://api.test/v1' });
    expect(global.fetch.mock.calls[0][1].body).toBeUndefined();
  });
});

describe('chatCompletion', () => {
  it('POST /chat/completions with messages', async () => {
    mockFetch({ choices: [{ message: { content: 'hi' } }] });
    const msgs = [{ role: 'user', content: 'hello' }];
    await chatCompletion(mockConfig, msgs);
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toContain('/chat/completions');
    expect(JSON.parse(init.body).messages).toEqual(msgs);
  });

  it('uses defaultModel when no model option', async () => {
    mockFetch({ choices: [] });
    await chatCompletion(mockConfig, []);
    expect(JSON.parse(global.fetch.mock.calls[0][1].body).model).toBe('llama-3');
  });

  it('uses provided model over default', async () => {
    mockFetch({ choices: [] });
    await chatCompletion(mockConfig, [], { model: 'gpt-4o' });
    expect(JSON.parse(global.fetch.mock.calls[0][1].body).model).toBe('gpt-4o');
  });
});

describe('listModels', () => {
  it('calls GET /models', async () => {
    mockFetch({ data: [{ id: 'llama-3' }] });
    const result = await listModels(mockConfig);
    expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/models'), expect.any(Object));
    expect(result.data[0].id).toBe('llama-3');
  });
});

describe('submitJob / getJobStatus', () => {
  it('POST /jobs with job body', async () => {
    mockFetch({ jobId: 'abc-123' });
    const result = await submitJob(mockConfig, { script: 'train.py', gpuType: 'rtx-4090' });
    expect(result.jobId).toBe('abc-123');
  });

  it('GET /jobs/:id', async () => {
    mockFetch({ status: 'running' });
    await getJobStatus(mockConfig, 'job-xyz');
    expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/jobs/job-xyz'), expect.any(Object));
  });
});

describe('listReceipts', () => {
  it('calls GET /receipts', async () => {
    mockFetch({ object: 'list', data: [] });
    await listReceipts(mockConfig);
    const [url] = global.fetch.mock.calls[0];
    expect(url).toContain('/receipts');
  });

  it('appends limit query param', async () => {
    mockFetch({ object: 'list', data: [] });
    await listReceipts(mockConfig, { limit: 50 });
    const [url] = global.fetch.mock.calls[0];
    expect(url).toContain('limit=50');
  });

  it('appends status filter when provided', async () => {
    mockFetch({ object: 'list', data: [] });
    await listReceipts(mockConfig, { status: 'success' });
    const [url] = global.fetch.mock.calls[0];
    expect(url).toContain('status=success');
  });
});

describe('getReceipt', () => {
  it('calls GET /receipts/:id', async () => {
    mockFetch({ request_id: 'req-123', status: 'success' });
    const result = await getReceipt(mockConfig, 'req-123');
    expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/receipts/req-123'), expect.any(Object));
    expect(result.request_id).toBe('req-123');
  });
});

describe('runJob', () => {
  it('POST /run with job spec', async () => {
    mockFetch({ deployment_id: 'dep-abc', status: 'running', provider: 'runpod' });
    const result = await runJob(mockConfig, { command: ['python', 'train.py'], gpu: 'A100' });
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toContain('/run');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body).gpu).toBe('A100');
    expect(result.deployment_id).toBe('dep-abc');
  });
});

describe('serveModel', () => {
  it('POST /serve with model spec', async () => {
    mockFetch({ deployment_id: 'dep-xyz', status: 'running', endpoint_url: 'https://api.badgr.ai/v1' });
    const result = await serveModel(mockConfig, { model: 'meta-llama/Llama-3.1-8B-Instruct', gpu: 'L40S' });
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toContain('/serve');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body).model).toBe('meta-llama/Llama-3.1-8B-Instruct');
    expect(result.deployment_id).toBe('dep-xyz');
  });
});

describe('uploadBlob', () => {
  it('POSTs multipart form data to /v1/uploads with Authorization, no manual Content-Type', async () => {
    mockFetch({ upload_id: 'up_1', code_uri: 'https://api.test/v1/uploads/up_1/download?token=t' });
    const result = await uploadBlob(mockConfig, { data: Buffer.from('hello'), filename: 'a.txt' });
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe('https://api.test/v1/uploads');
    expect(init.method).toBe('POST');
    expect(init.body).toBeInstanceOf(FormData);
    expect(init.headers.Authorization).toBe('Bearer sk-test');
    expect(init.headers['Content-Type']).toBeUndefined();
    expect(result.upload_id).toBe('up_1');
    expect(result.code_uri).toContain('up_1');
  });

  it('sets the Blob content type when contentType is given', async () => {
    mockFetch({ upload_id: 'up_2', code_uri: 'https://x/up_2' });
    await uploadBlob(mockConfig, { data: Buffer.from('x'), filename: 'a.tar.gz', contentType: 'application/gzip' });
    const [, init] = global.fetch.mock.calls[0];
    expect(init.body.get('file').type).toBe('application/gzip');
  });

  it('throws a clear error on a non-ok response', async () => {
    mockFetch('boom', false, 500);
    await expect(uploadBlob(mockConfig, { data: Buffer.from('x'), filename: 'a.txt' }))
      .rejects.toThrow(/Upload failed: 500/);
  });
});
