/**
 * detectGithub.js — GitHub-URL workload detection (item 3 of the locked
 * "1-action Badgr" spec: eliminate unnecessary --cmd for GitHub sources,
 * matching the inference already done for local paths).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { detectWorkloadFromGitHub, parseGitHubUrl } from '../src/detectGithub.js';

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
});

function mockFetchSequence(responses) {
  let i = 0;
  global.fetch = vi.fn(async () => {
    const next = responses[Math.min(i, responses.length - 1)];
    i++;
    return next;
  });
}

function jsonResponse(body, ok = true) {
  return { ok, json: async () => body, text: async () => JSON.stringify(body) };
}
function textResponse(text, ok = true) {
  return { ok, text: async () => text };
}

describe('parseGitHubUrl', () => {
  it('parses owner/repo from a plain URL', () => {
    expect(parseGitHubUrl('https://github.com/acme/widgets')).toEqual({ owner: 'acme', repo: 'widgets' });
  });
  it('strips a trailing .git', () => {
    expect(parseGitHubUrl('https://github.com/acme/widgets.git')).toEqual({ owner: 'acme', repo: 'widgets' });
  });
  it('strips a trailing path/query/hash', () => {
    expect(parseGitHubUrl('https://github.com/acme/widgets/tree/main')).toEqual({ owner: 'acme', repo: 'widgets' });
  });
  it('returns null for a non-GitHub URL', () => {
    expect(parseGitHubUrl('https://gitlab.com/acme/widgets')).toBeNull();
  });
});

describe('detectWorkloadFromGitHub', () => {
  it('detects a high-confidence python entrypoint with a requirements.txt', async () => {
    mockFetchSequence([
      jsonResponse([
        { name: 'train.py', type: 'file' },
        { name: 'requirements.txt', type: 'file' },
        { name: 'README.md', type: 'file' },
      ]),
      textResponse('optimizer.step()\nmodel.backward()\n'), // train.py content
    ]);

    const report = await detectWorkloadFromGitHub('https://github.com/acme/trainer');
    expect(report.command).toBe('python train.py');
    expect(report.confidence).not.toBe('low');
    expect(report.workloadType).toBe('training');
    expect(report.requirements).toContain('requirements.txt');
  });

  it('low confidence with no entrypoint and no requirements file', async () => {
    mockFetchSequence([
      jsonResponse([{ name: 'README.md', type: 'file' }, { name: 'notes.txt', type: 'file' }]),
    ]);

    const report = await detectWorkloadFromGitHub('https://github.com/acme/empty');
    expect(report.command).toBeNull();
    expect(report.confidence).toBe('low');
  });

  it('a network failure degrades to low confidence, never throws', async () => {
    global.fetch = vi.fn().mockRejectedValue(new Error('network down'));
    const report = await detectWorkloadFromGitHub('https://github.com/acme/widgets');
    expect(report.confidence).toBe('low');
    expect(report.command).toBeNull();
    expect(report.error).toBeTruthy();
  });

  it('a private/rate-limited repo (non-array contents response) degrades to low confidence', async () => {
    mockFetchSequence([jsonResponse({ message: 'Not Found' })]);
    const report = await detectWorkloadFromGitHub('https://github.com/acme/private-repo');
    expect(report.confidence).toBe('low');
    expect(report.command).toBeNull();
  });

  it('not a recognizable GitHub URL returns low confidence without any fetch', async () => {
    global.fetch = vi.fn();
    const report = await detectWorkloadFromGitHub('https://example.com/not-github');
    expect(report.confidence).toBe('low');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('detects a serving endpoint from a Dockerfile + server signal', async () => {
    mockFetchSequence([
      jsonResponse([
        { name: 'app.py', type: 'file' },
        { name: 'Dockerfile', type: 'file' },
      ]),
      textResponse('from fastapi import FastAPI\napp = FastAPI()\n'), // app.py
      textResponse('FROM python:3.11\nEXPOSE 8000\n'), // Dockerfile
    ]);

    const report = await detectWorkloadFromGitHub('https://github.com/acme/api');
    expect(report.command).toBe('python app.py');
    expect(report.workloadType).toBe('endpoint');
    expect(report.ports).toContain(8000);
  });
});
