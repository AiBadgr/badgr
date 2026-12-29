import { tryExec } from './context.js';
import { detectGpus } from '../gpuDoctor/gpuInfo.js';
import { macDisplays, listAdapters } from '../sharedGpuDetect.js';

const GB = 1024 ** 3;

function intOrNull(s) {
  const n = Number.parseInt(String(s ?? '').trim(), 10);
  return Number.isFinite(n) ? n : null;
}

/** "4 GB" or "1536 MB" -> bytes, or null when the text is not a size. */
export function parseSize(text) {
  const m = String(text ?? '').match(/([\d.]+)\s*(GB|MB|TB)/i);
  if (!m) return null;
  const mult = { MB: 1024 ** 2, GB: GB, TB: 1024 ** 4 }[m[2].toUpperCase()];
  return Math.round(Number(m[1]) * mult);
}

/** Available memory as the sum of free, inactive, speculative and purgeable pages. */
export function parseVmStat(text) {
  if (!text) return null;
  const page = Number((text.match(/page size of (\d+) bytes/) || [])[1]);
  if (!page) return null;
  let pages = 0;
  let seen = 0;
  for (const key of ['Pages free', 'Pages inactive', 'Pages speculative', 'Pages purgeable']) {
    const m = text.match(new RegExp(`${key}:\\s+(\\d+)`));
    if (m) { pages += Number(m[1]); seen++; }
  }
  return seen ? pages * page : null;
}

function macGpus(profile, appleSilicon, memTotal) {
  return macDisplays(profile).map((g) => {
    const apple = appleSilicon === true && g.vendor === 'apple';
    // Apple silicon shares system memory: reported as the pool, not as dedicated VRAM.
    const [kind, bytes] = apple ? ['unified', memTotal] : g.vramBytes !== null ? ['dedicated', g.vramBytes] : g.sharedBytes !== null ? ['shared', g.sharedBytes] : [null, null];
    return { vendor: apple ? 'apple' : g.vendor === 'apple' ? null : g.vendor, name: g.name, cores: g.cores, memoryKind: kind, memoryBytes: bytes };
  });
}

function detectMac(ctx) {
  const sysctl = (k) => (tryExec(ctx, '/usr/sbin/sysctl', ['-n', k]) || '').trim() || null;
  const arm = sysctl('hw.optional.arm64');
  const appleSilicon = arm === null ? null : arm === '1';
  const memTotal = intOrNull(sysctl('hw.memsize'));
  let profile = null;
  const raw = tryExec(ctx, '/usr/sbin/system_profiler', ['-json', 'SPHardwareDataType', 'SPDisplaysDataType'], { timeout: 30000 });
  if (raw) { try { profile = JSON.parse(raw); } catch { profile = null; } }
  const hw = profile?.SPHardwareDataType?.[0] || {};
  const available = parseVmStat(tryExec(ctx, '/usr/bin/vm_stat', []));
  const gpus = macGpus(profile, appleSilicon, memTotal);
  return {
    model: hw.machine_name || sysctl('hw.model'),
    architecture: appleSilicon === null ? ctx.os.arch() : (appleSilicon ? 'arm64' : 'x86_64'),
    appleSilicon,
    cpuModel: sysctl('machdep.cpu.brand_string') || hw.chip_type || null,
    cpuCores: intOrNull(sysctl('hw.ncpu')),
    memoryTotalBytes: memTotal,
    memoryAvailableBytes: available,
    memoryKind: appleSilicon === true ? 'unified' : (memTotal ? 'system' : null),
    gpus,
  };
}

function detectOther(ctx) {
  const probe = (ctx.detectGpus || detectGpus)();
  const cpus = ctx.os.cpus();
  return {
    model: null,
    architecture: ctx.os.arch(),
    appleSilicon: null,
    cpuModel: cpus[0]?.model || null,
    cpuCores: cpus.length || null,
    memoryTotalBytes: ctx.os.totalmem(),
    memoryAvailableBytes: ctx.os.freemem(),
    memoryKind: 'system',
    gpus: probe.gpus.map((g) => ({
      vendor: probe.vendor,
      name: g.name,
      cores: null,
      memoryKind: g.vramTotalGb != null ? 'dedicated' : null,
      memoryBytes: g.vramTotalGb != null ? Math.round(g.vramTotalGb * GB) : null,
    })),
    gpuDriver: probe.driverVersion || null,
    gpuArchitecture: probe.gpus[0]?.architecture || null,
  };
}

function diskFree(ctx) {
  try {
    const s = ctx.fs.statfsSync(ctx.platform === 'darwin' ? '/System/Volumes/Data' : '/');
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    try {
      const s = ctx.fs.statfsSync('/');
      return Number(s.bavail) * Number(s.bsize);
    } catch {
      return null;
    }
  }
}

/**
 * Platform specific discovery. Anything that cannot be read is null, never a
 * guess. No AI frameworks are loaded, and nothing here assumes NVIDIA, CUDA
 * or Docker.
 */
export function detectDevice(ctx) {
  const base = ctx.platform === 'darwin' ? detectMac(ctx) : detectOther(ctx);
  return {
    os: ctx.platform === 'darwin' ? 'macos' : ctx.platform,
    osVersion: ctx.os.release(),
    ...base,
    diskFreeBytes: diskFree(ctx),
  };
}

/** Adds GPUs that nvidia-smi and rocm-smi cannot see (Intel, AMD without ROCm), so none is reported as missing. */
export async function withAllGpus(ctx, device) {
  if (ctx.platform === 'darwin' || device.gpus.length) return device;
  const found = await (ctx.listAdapters || listAdapters)(ctx.platform);
  return { ...device, gpus: found.map((g) => ({ vendor: g.vendor, name: g.name, cores: null, memoryKind: g.integrated ? 'shared' : g.memoryTotalMb ? 'dedicated' : null, memoryBytes: g.memoryTotalMb ? g.memoryTotalMb * 1024 ** 2 : null })) };
}

export function formatBytes(n) {
  if (n == null) return 'unavailable';
  if (n >= GB) return `${(n / GB).toFixed(n >= 100 * GB ? 0 : 1)} GB`;
  return `${(n / 1024 ** 2).toFixed(1)} MB`;
}
