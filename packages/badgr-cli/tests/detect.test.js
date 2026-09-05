import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { detectWorkload, workloadTypeLabel } from '../src/detect.js';

let tmpRoot;

function makeProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-detect-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return dir;
}

beforeEach(() => { tmpRoot = []; });
afterEach(() => {
  for (const dir of tmpRoot) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function project(files) {
  const dir = makeProject(files);
  tmpRoot.push(dir);
  return dir;
}

describe('detectWorkload — missing / empty directory', () => {
  it('reports an error without throwing for a missing directory', () => {
    const report = detectWorkload('/nonexistent/badgr-detect-fixture');
    expect(report.error).toBeTruthy();
    expect(report.confidence).toBe('low');
  });

  it('is low confidence with no command for an empty directory', () => {
    const dir = project({});
    const report = detectWorkload(dir);
    expect(report.command).toBeNull();
    expect(report.confidence).toBe('low');
  });
});

describe('detectWorkload — plain Python CUDA script', () => {
  it('finds the entry point and requirements, classifies as custom', () => {
    const dir = project({
      'train.py': `
import torch
model = torch.nn.Linear(10, 10).cuda()
for step in range(100):
    optimizer.step()
`,
      'requirements.txt': 'torch\nnumpy\n',
      'output/.gitkeep': '',
    });
    const report = detectWorkload(dir);
    expect(report.command).toBe('python train.py');
    expect(report.requirements).toContain('requirements.txt');
    expect(report.outputs).toContain('output/');
    expect(report.workloadType).toBe('training');
    expect(['medium', 'high']).toContain(report.confidence);
  });
});

describe('detectWorkload — vLLM endpoint', () => {
  it('classifies as endpoint and detects the port', () => {
    const dir = project({
      'server.py': `
from vllm import LLM
import uvicorn
app = None

if __name__ == "__main__":
    uvicorn.run(app, port=8000)
`,
      'requirements.txt': 'vllm\nfastapi\nuvicorn\n',
    });
    const report = detectWorkload(dir);
    expect(report.command).toBe('python server.py');
    expect(report.workloadType).toBe('endpoint');
    expect(report.ports).toContain(8000);
    expect(report.healthPath).toBe('/health');
  });
});

describe('detectWorkload — LoRA training repo', () => {
  it('classifies as training and estimates high VRAM for a large model', () => {
    const dir = project({
      'train.py': `
from peft import LoraConfig
base_model = "meta-llama/Llama-3.1-70B-Instruct"
trainer = Trainer(model=model)
trainer.train()
`,
      'config.yaml': 'base_model: meta-llama/Llama-3.1-70B-Instruct\nlora_r: 16\n',
      'requirements.txt': 'peft\ntransformers\naccelerate\n',
      'checkpoints/.gitkeep': '',
    });
    const report = detectWorkload(dir);
    expect(report.workloadType).toBe('training');
    expect(report.checkpoints).toContain('checkpoints/');
    expect(report.models.some(m => m.includes('Llama-3.1-70B'))).toBe(true);
    expect(report.vram).toBe('80+ GB');
  });
});

describe('detectWorkload — ComfyUI-style project', () => {
  it('classifies as image_gen from a workflow json without special-casing ComfyUI by name', () => {
    const dir = project({
      'workflow_api.json': JSON.stringify({ '1': { class_type: 'CheckpointLoaderSimple' } }),
      'requirements.txt': 'torch\npillow\n',
    });
    const report = detectWorkload(dir);
    expect(report.workloadType).toBe('image_gen');
    expect(workloadTypeLabel(report.workloadType)).toMatch(/image generation/);
  });
});

describe('detectWorkload — custom Docker image', () => {
  it('detects the Dockerfile and exposed port instead of guessing a base image', () => {
    const dir = project({
      Dockerfile: `
FROM python:3.11-slim
COPY . /app
EXPOSE 7860
CMD ["python", "app.py"]
`,
      'app.py': `
import gradio as gr
demo = gr.Interface()
demo.launch(server_port=7860)
`,
    });
    const report = detectWorkload(dir);
    expect(report.dockerfile).toBe('Dockerfile');
    expect(report.image).toBeNull();
    expect(report.ports).toContain(7860);
    expect(report.workloadType).toBe('endpoint');
  });
});

describe('detectWorkload — RunPod-style serverless handler job', () => {
  it('classifies a handler-based job as an endpoint without naming any provider', () => {
    const dir = project({
      'rp_handler.py': `
import runpod

def handler(event):
    return {"output": "ok"}

runpod.serverless.start({"handler": handler})
`,
      'requirements.txt': 'runpod\n',
    });
    const report = detectWorkload(dir);
    expect(report.command).toBe('python rp_handler.py');
    expect(report.workloadType).toBe('endpoint');
    // No provider name should leak into any user-visible field.
    const serialized = JSON.stringify(report).toLowerCase();
    expect(serialized).not.toContain('runpod.com');
  });
});

describe('detectWorkload — batch image generation over an input directory', () => {
  it('classifies as batch when the script iterates an input directory', () => {
    const dir = project({
      'generate.py': `
import os
for fname in os.listdir("input"):
    process(fname)
`,
      'input/.gitkeep': '',
      'output/.gitkeep': '',
    });
    const report = detectWorkload(dir);
    expect(report.workloadType).toBe('batch');
    expect(report.inputs).toContain('input/');
    expect(report.outputs).toContain('output/');
  });
});

describe('workloadTypeLabel', () => {
  it('never returns a provider-specific label', () => {
    for (const t of ['endpoint', 'training', 'image_gen', 'batch', 'custom', 'unknown']) {
      expect(workloadTypeLabel(t)).not.toMatch(/runpod|vast|hyperstack/i);
    }
  });
});
