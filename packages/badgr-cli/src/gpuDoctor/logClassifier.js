// Classifies vLLM / GPU workload log text into a likely failure category.
// Read-only: takes a string, returns a classification. Never touches the log file's source process.

import { redactLine } from './redact.js';

const RULES = [
  {
    category: 'vram_oom',
    label: 'VRAM / model fit',
    patterns: [/CUDA out of memory/i, /torch\.cuda\.OutOfMemoryError/i, /CUDA error: out of memory/i, /OutOfMemoryError/i],
    fixes: [
      'Lower --max-model-len (context length)',
      'Reduce concurrency / batch size',
      'Lower --gpu-memory-utilization',
      'Use quantized weights (AWQ/GPTQ/FP8/4bit)',
      'Use a larger GPU',
    ],
  },
  {
    category: 'nccl_distributed',
    label: 'NCCL / distributed setup',
    patterns: [/NCCL (timeout|error|WARN)/i, /Timeout.*(NCCL|process group)/i, /torch\.distributed.*timeout/i, /Watchdog caught collective operation timeout/i],
    fixes: [
      'Check NCCL_SOCKET_IFNAME / network interface configuration',
      'Verify all GPUs/nodes can reach each other',
      'Reduce tensor-parallel or pipeline-parallel size',
      'Increase the NCCL timeout',
    ],
  },
  {
    category: 'cuda_pytorch_mismatch',
    label: 'CUDA / PyTorch mismatch',
    patterns: [/CUDA error: no kernel image/i, /CUDA driver version is insufficient/i, /Torch not compiled with CUDA/i, /illegal memory access/i, /CUDA error:/i, /CUDA initialization error/i],
    fixes: [
      'Verify torch was installed with a CUDA build matching the driver',
      'Match the container CUDA image to the host driver version',
      'Reinstall torch for the correct CUDA runtime',
    ],
  },
  {
    category: 'missing_model',
    label: 'Missing model / weights',
    patterns: [/Repository Not Found/i, /404 Client Error/i, /model.*not found/i, /No such file or directory.*\.(safetensors|bin|gguf|ckpt)/i, /is not a local folder and is not a valid model identifier/i],
    fixes: [
      'Verify the model repo ID or local path',
      'Check the Hugging Face token / access for gated models',
      'Confirm the weights finished downloading',
    ],
  },
  {
    category: 'missing_dependency',
    label: 'Missing dependency',
    patterns: [/ModuleNotFoundError/i, /ImportError/i, /No module named/i],
    fixes: [
      'Install the missing Python package',
      'Verify the image/environment includes all required dependencies',
    ],
  },
  {
    category: 'health_check',
    label: 'Health check / endpoint readiness',
    patterns: [/health check failed/i, /readiness probe failed/i, /connection refused/i, /port .*not responding/i, /address already in use/i],
    fixes: [
      'Give the server more time to start (model load can take minutes)',
      'Verify the port is exposed',
      'Check the logs for a crash during startup',
    ],
  },
  {
    category: 'provider_pod_issue',
    label: 'Provider / pod issue',
    patterns: [/pod (terminated|preempted|evicted)/i, /instance (reclaimed|terminated|preempted)/i, /spot instance.*(reclaimed|terminated)/i],
    fixes: [
      'Retry on a non-spot / on-demand instance',
      'Check the provider status page',
      'Try `badgr serve` for managed provisioning with automatic failover',
    ],
  },
  {
    category: 'disk_cache',
    label: 'Disk / cache',
    patterns: [/No space left on device/i, /disk quota exceeded/i, /ENOSPC/],
    fixes: [
      'Free up disk space',
      'Point HF_HOME to a larger volume',
      'Clear the Hugging Face cache',
    ],
  },
];

// Secondary signals that corroborate a failure but aren't a category on their own.
const ENGINE_SIGNALS = [/EngineDeadError/i, /worker died/i, /model failed to load/i];

function extractLine(text, pattern) {
  const line = text.split(/\r?\n/).find((l) => pattern.test(l));
  return line ? redactLine(line.trim().slice(0, 200)) : null;
}

/**
 * Classify log text into one of: vram_oom, cuda_pytorch_mismatch, missing_model,
 * missing_dependency, nccl_distributed, health_check, provider_pod_issue,
 * disk_cache, unknown.
 */
export function classifyLog(text) {
  const matches = [];
  for (const rule of RULES) {
    const hitPattern = rule.patterns.find((p) => p.test(text));
    if (hitPattern) {
      matches.push({ category: rule.category, label: rule.label, fixes: rule.fixes, evidenceLine: extractLine(text, hitPattern) });
    }
  }

  const engineEvidence = ENGINE_SIGNALS.map((p) => extractLine(text, p)).filter(Boolean);

  if (matches.length === 0) {
    return {
      matched: false,
      category: 'unknown',
      label: 'Unknown failure',
      fixes: ['Share the last 50 lines of the log for a closer look', 'Search the error text directly'],
      evidenceLines: engineEvidence,
      allCategories: [],
    };
  }

  // VRAM/OOM is the most actionable, common failure — prefer it when present.
  const primary = matches.find((m) => m.category === 'vram_oom') || matches[0];
  const evidenceLines = [...new Set([primary.evidenceLine, ...engineEvidence].filter(Boolean))];

  return {
    matched: true,
    category: primary.category,
    label: primary.label,
    fixes: primary.fixes,
    evidenceLines,
    allCategories: [...new Set(matches.map((m) => m.category))],
  };
}
