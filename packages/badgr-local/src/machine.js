/**
 * Local machine detection. Every value is read from the operating system or from nvidia-smi. A value that cannot
 * be read is null (shown as unavailable), never zero, and a machine with no NVIDIA GPU reports no GPUs.
 */
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';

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

export async function detectMachine({ exec = defaultExec, osModule = os, readFile, diskPath = null, statfs, acceleration = null } = {}) {
  const cpus = osModule.cpus();
  const gpus = await detectGpus(exec);
  const platform = osModule.platform();
  const arch = osModule.arch();
  let accelerator = 'none';
  if (gpus.length > 0) accelerator = 'nvidia';
  else if (platform === 'darwin' && arch === 'arm64') accelerator = 'apple-silicon';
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
    memory: { totalBytes, freeBytes, availableBytes },
    runtimeAcceleration: acceleration ? await acceleration() : undefined,   // 'gpu' | 'cpu': what the installed llama-server can use (undefined: not asked)
    disk: { freeBytes: diskPath ? await detectDiskFree(diskPath, statfs ? { statfs } : undefined) : null },
    gpus,
    accelerator,
  };
}
