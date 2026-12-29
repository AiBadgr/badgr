/** Live readings for the monitor card. Every number is read from the machine, llama.cpp or the request log; a missing one stays null. */
import os from 'node:os';
import { MIB } from './units.js';

const times = () => os.cpus().reduce((s, c) => { const t = Object.values(c.times).reduce((a, b) => a + b, 0); return { idle: s.idle + c.times.idle, total: s.total + t }; }, { idle: 0, total: 0 });

/** CPU use since the previous call; null on the first. */
export function createCpuMeter(read = times) {
  let last = null;
  return () => {
    const now = read();
    const used = last && now.total > last.total ? Math.round(100 * (1 - (now.idle - last.idle) / (now.total - last.total))) : null;
    last = now;
    return used;
  };
}

/** The one thing most likely holding speed back, from these readings only; null when no model is running. */
export function bottleneck(m) {
  if (!m.model) return null;
  const share = (used, total) => (used != null && total ? used / total : 0);
  if (share(m.contextUsed, m.contextLength) >= 0.8) return 'The context is nearly full. Start a new chat, or use settings with a longer context.';
  if (share(m.ramUsedBytes, m.ramTotalBytes) >= 0.92) return 'Memory is nearly full. Close other apps or use a smaller model.';
  if (!m.gpu) return 'The model runs on the CPU, so the processor limits speed. A smaller model answers faster.';
  if (share(m.vramUsedBytes, m.vramTotalBytes) >= 0.95) return 'GPU memory is full, so part of the model may run from system memory. Use a smaller model or a shorter context.';
  if (m.cpuPercent >= 85 && (m.gpuPercent ?? 100) < 50) return 'The CPU is busy while the GPU waits: part of the model is running on the CPU.';
  return 'No bottleneck seen in these readings.';
}

export async function readMonitor({ machine, runtime, entries, cpu }) {
  const stats = (await runtime.stats?.().catch(() => null)) ?? null;
  const loaded = (await runtime.loadedModels().catch(() => []))[0] ?? null;
  const last = [...entries].reverse().find((e) => e.status === 'ok' && e.route === 'local') ?? null;
  const gpu = machine.runtimeAcceleration === 'cpu' ? null : machine.gpus?.find((g) => g.accelerated !== false) ?? null;
  const bytes = (mib) => (mib == null ? null : mib * MIB);
  const free = machine.memory?.availableBytes ?? machine.memory?.freeBytes ?? null;
  const m = {
    model: stats?.model ?? loaded?.name ?? null,
    settings: stats?.settings ?? null,
    contextLength: stats?.contextLength ?? loaded?.contextLength ?? null, contextUsed: stats?.contextUsed ?? null,
    generationTokensPerSecond: stats?.generationTokensPerSecond ?? last?.decodeTokensPerSecond ?? null,
    promptTokensPerSecond: stats?.promptTokensPerSecond ?? null,
    latencyMs: last?.latencyMs ?? null, firstTokenMs: last?.ttftMs ?? null,
    cpuPercent: cpu(),
    ramUsedBytes: machine.memory?.totalBytes && free != null ? machine.memory.totalBytes - free : null, ramTotalBytes: machine.memory?.totalBytes ?? null,
    gpu: gpu?.name ?? (machine.accelerator === 'apple-silicon' && machine.runtimeAcceleration !== 'cpu' ? 'Apple silicon' : null),
    backend: stats?.backend ?? machine.backend ?? null,
    gpuPercent: gpu?.utilizationPercent ?? null, vramUsedBytes: bytes(gpu?.memoryUsedMb), vramTotalBytes: bytes(gpu?.memoryTotalMb),
  };
  return { ...m, bottleneck: bottleneck(m) };
}
