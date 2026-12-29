/**
 * Local machine detection. Every value is read from the operating system or from nvidia-smi. A value that cannot
 * be read is null (shown as unavailable), never zero. Every vendor's GPU is listed (gpuDetect.js); whether the runtime can use one
 * is a separate fact (`accelerated`).
 */
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { detectAdapters, mergeAdapters, vendorOf, isIntegrated } from './gpuDetect.js';

const QUERY = 'name,memory.total,memory.used,utilization.gpu,temperature.gpu,driver_version,power.draw,power.limit';

export function defaultExec(file, args, { timeout = 4000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });
}

function num(v) {
  const s = String(v ?? '').trim();
  if (!s || /^\[?n\/a\]?$/i.test(s) || /not supported/i.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Parse `nvidia-smi --query-gpu=... --format=csv,noheader,nounits`. */
export function parseNvidiaSmi(csv) {
  return String(csv ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [name, total, used, util, temp, driver, power, powerLimit] = line.split(',').map((p) => p.trim());
      return {
        name: name || null,
        memoryTotalMb: num(total),
        memoryUsedMb: num(used),
        utilizationPercent: num(util),
        temperatureC: num(temp),
        driverVersion: driver || null,
        // Board power in watts, as nvidia-smi reports it. Null where the GPU does not report it (never estimated).
        powerW: num(power),
        powerLimitW: num(powerLimit),
      };
    })
    .filter((g) => g.name);
}

export async function detectGpus(exec = defaultExec) {
  try {
    const out = await exec('nvidia-smi', [`--query-gpu=${QUERY}`, '--format=csv,noheader,nounits']);
    return parseNvidiaSmi(out);
  } catch {
    return [];
  }
}

/** Pages `vm_stat` reports as reclaimable without swapping: free, inactive, speculative and purgeable. */
export function parseVmStat(text) {
  const t = String(text ?? '');
  const size = Number(/page size of (\d+) bytes/.exec(t)?.[1]);
  if (!Number.isFinite(size) || size <= 0) return null;
  const pages = (label) => Number(new RegExp(`^${label}:\\s+(\\d+)`, 'm').exec(t)?.[1] ?? 0);
  const reclaimable = pages('Pages free') + pages('Pages inactive') + pages('Pages speculative') + pages('Pages purgeable');
  return reclaimable > 0 ? reclaimable * size : null;
}

export function parseMeminfoAvailable(text) {
  const kb = Number(/^MemAvailable:\s+(\d+)\s*kB/m.exec(String(text ?? ''))?.[1]);
  return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
}

/**
 * Memory an app could actually use. `os.freemem()` on macOS leaves out inactive and cached pages, so a healthy Mac
 * reads as almost full; here macOS adds those back (vm_stat) and Linux uses MemAvailable. Null when it cannot be read.
 */
export async function detectAvailableMemory({ exec = defaultExec, osModule = os, readFile = (f) => fs.readFile(f, 'utf8') } = {}) {
  try {
    if (osModule.platform() === 'darwin') return parseVmStat(await exec('vm_stat', []));
    if (osModule.platform() === 'linux') return parseMeminfoAvailable(await readFile('/proc/meminfo'));
  } catch { /* fall through to the plain figure */ }
  return null;
}

/** Free bytes on the disk that holds `dir` (or its nearest existing parent). Null when it cannot be read (shown as unavailable). */
export async function detectDiskFree(dir, { statfs = fs.statfs } = {}) {
  let d = dir;
  for (let i = 0; d && i < 32; i += 1) {
    try {
      const s = await statfs(d);
      const free = Number(s.bavail) * Number(s.bsize);
      return Number.isFinite(free) && free >= 0 ? free : null;
    } catch (e) {
      if (e?.code !== 'ENOENT') return null;
      const up = path.dirname(d);
      if (up === d) return null;
      d = up;
    }
  }
  return null;
}

/** Cards with their own memory that the runtime is, or may be, using. */
export const dedicatedGpus = (machine) => (machine?.gpus ?? []).filter((g) => !g.integrated && g.vendor !== 'apple' && g.accelerated !== false);
/** Whether models run on a graphics card with its own memory. */
export const usesGpuCard = (machine) => machine?.runtimeAcceleration === 'gpu' && machine?.accelerator !== 'apple-silicon' && dedicatedGpus(machine).length > 0;

/** One plain line: what a model runs on here, and any GPU that was found but is not used. */
export function describeCompute(machine) {
  const gpus = machine?.gpus ?? [];
  const label = (g) => `${g.name}${g.integrated ? ' (built in, shared memory)' : g.memoryTotalMb ? ` (${Math.round(g.memoryTotalMb / 1024)} GB VRAM)` : ''}`;
  const used = gpus.filter((g) => g.accelerated);
  const unused = gpus.filter((g) => g.accelerated === false);
  const found = unused.length ? ` Detected but not used: ${unused.map(label).join(', ')}.` : '';
  if (machine?.runtimeAcceleration === 'cpu') return `Runs on: CPU.${gpus.length ? found : ' No GPU detected.'}${machine.backendNote ? ` ${machine.backendNote}` : ''}`;
  if (used.length) return `Runs on: ${machine.backend} with ${used.map(label).join(', ')}.${found}`;
  return gpus.length ? `GPU: ${gpus.map(label).join(', ')}.` : 'No GPU detected.';
}

/** Marks each detected GPU with whether the runtime lists it. A GPU the runtime lists but the system did not is added. */
export function markAccelerated(gpus, acceleration) {
  if (acceleration === undefined) return gpus.map((g) => ({ ...g, accelerated: null }));
  if (acceleration.kind === 'cpu') return gpus.map((g) => ({ ...g, accelerated: false }));
  if (!acceleration.devices) return gpus.map((g) => ({ ...g, accelerated: null }));
  const left = [...acceleration.devices];
  const out = gpus.map((g) => {
    const i = left.findIndex((d) => vendorOf(d.name) === g.vendor);
    if (i < 0) return { ...g, accelerated: false };
    const [d] = left.splice(i, 1);
    const generic = !g.name || / GPU$/.test(g.name);
    const name = generic ? d.name : g.name;
    const integrated = generic ? isIntegrated({ vendor: g.vendor, name, memoryTotalMb: g.memoryTotalMb, slot: null }) : g.integrated;
    return { ...g, name, integrated, memoryTotalMb: g.memoryTotalMb ?? (integrated ? null : d.totalMb), accelerated: true };
  });
  for (const d of left) {
    const vendor = vendorOf(d.name);
    const integrated = isIntegrated({ vendor, name: d.name });
    out.push({ name: d.name, vendor, integrated, memoryTotalMb: integrated ? null : d.totalMb, memoryUsedMb: null, accelerated: true });
  }
  return out.sort((a, b) => Number(b.accelerated) - Number(a.accelerated) || Number(a.integrated) - Number(b.integrated));
}

export async function detectMachine({ exec = defaultExec, osModule = os, readFile, diskPath = null, statfs, acceleration = null, fsImpl = exec === defaultExec ? fs : null, adapters = detectAdapters } = {}) {
  const cpus = osModule.cpus();
  const nvidia = await detectGpus(exec);
  const platform = osModule.platform();
  const arch = osModule.arch();
  const found = platform === 'linux' && !fsImpl ? [] : await adapters({ platform, exec, ...(fsImpl ? { fsImpl } : {}) });
  const asked = acceleration ? await acceleration() : undefined;   // 'gpu' | 'cpu', or runtimeBackend()'s answer; undefined: not asked
  const runtime = typeof asked === 'string' ? { kind: asked } : asked;
  const gpus = markAccelerated(mergeAdapters(nvidia, found), runtime);
  let accelerator = 'none';
  if (platform === 'darwin' && arch === 'arm64') accelerator = 'apple-silicon';
  else if (nvidia.length > 0) accelerator = 'nvidia';
  else accelerator = gpus.find((g) => !g.integrated && g.vendor !== 'nvidia')?.vendor ?? 'none';   // an NVIDIA card nvidia-smi cannot read has no working driver
  const totalBytes = osModule.totalmem() || null;
  const freeBytes = osModule.freemem() ?? null;
  const reported = await detectAvailableMemory({ exec, osModule, readFile });
  // Never report more than the machine has, and never less than the OS's own "free" figure.
  const availableBytes = reported === null ? freeBytes : Math.max(freeBytes ?? 0, totalBytes ? Math.min(reported, totalBytes) : reported);
  return {
    hostname: osModule.hostname(),
    platform,
    release: osModule.release(),
    arch,
    cpu: { model: cpus[0]?.model?.trim() || null, cores: cpus.length || null },
    memory: { totalBytes, freeBytes, availableBytes, unified: accelerator === 'apple-silicon' },
    runtimeAcceleration: runtime?.kind,   // what the installed llama-server can use
    backend: runtime?.backend ?? null,
    backendNote: runtime?.note ?? null,
    disk: { freeBytes: diskPath ? await detectDiskFree(diskPath, statfs ? { statfs } : undefined) : null },
    gpus,
    accelerator,
  };
}
