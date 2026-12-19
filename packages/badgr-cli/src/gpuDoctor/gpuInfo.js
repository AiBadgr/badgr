import { execFileSync } from 'child_process';

function round1(n) {
  return Math.round(n * 10) / 10;
}

function bytesToGb(n) {
  return round1(Number(n) / (1024 ** 3));
}

/**
 * Read-only nvidia-smi probe. Returns null when nvidia-smi isn't installed
 * (ENOENT) so the caller can fall back to rocm-smi; any other failure
 * (permission denied, driver broken, etc.) is a real NVIDIA-specific error
 * and is returned as such, not treated as "try the other vendor".
 */
function _probeNvidia(execImpl) {
  const result = {
    vendor: 'nvidia',
    available: false,
    error: null,
    driverVersion: null,
    cudaVersion: null,
    gpus: [],
    processes: [],
  };

  let smiOut;
  try {
    smiOut = execImpl('nvidia-smi', [], { encoding: 'utf8', timeout: 5000 });
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    result.error = (err && err.message) || 'nvidia-smi failed';
    return result;
  }

  result.available = true;

  const driverMatch = smiOut.match(/Driver Version:\s*([\d.]+)/);
  if (driverMatch) result.driverVersion = driverMatch[1];
  const cudaMatch = smiOut.match(/CUDA Version:\s*([\d.]+)/);
  if (cudaMatch) result.cudaVersion = cudaMatch[1];

  try {
    // compute_cap (e.g. "8.9" for Ada Lovelace, "9.0" for Hopper) is the
    // real, stable NVIDIA architecture identifier -- the same value used in
    // TORCH_CUDA_ARCH_LIST -- and is what byo_preflight.py's
    // required_gpu_architecture check compares node_hardware.gpu_architecture
    // against. Supported by nvidia-smi on any reasonably current driver;
    // older drivers that reject the field fall into the catch below and
    // simply leave architecture null per GPU, same as any other unsupported
    // CSV field here.
    const csv = execImpl('nvidia-smi', [
      '--query-gpu=index,name,memory.total,memory.free,memory.used,temperature.gpu,power.draw,compute_cap',
      '--format=csv,noheader,nounits',
    ], { encoding: 'utf8', timeout: 5000 });
    result.gpus = csv.trim().split(/\r?\n/).filter(Boolean).map((line) => {
      const [index, name, total, free, used, temp, power, computeCap] = line.split(',').map((s) => s.trim());
      return {
        index: Number(index),
        name,
        vramTotalGb: round1(Number(total) / 1024),
        vramFreeGb: round1(Number(free) / 1024),
        vramUsedGb: round1(Number(used) / 1024),
        temperatureC: temp && temp !== '[N/A]' ? Number(temp) : null,
        powerDrawW: power && power !== '[N/A]' ? Number(power) : null,
        architecture: computeCap && computeCap !== '[N/A]' ? computeCap : null,
      };
    });
  } catch {
    // csv query unsupported on this driver — plain-text probe above still stands
  }

  try {
    const procCsv = execImpl('nvidia-smi', [
      '--query-compute-apps=pid,process_name,used_memory',
      '--format=csv,noheader,nounits',
    ], { encoding: 'utf8', timeout: 5000 });
    result.processes = procCsv.trim().split(/\r?\n/).filter(Boolean).map((line) => {
      const [pid, name, mem] = line.split(',').map((s) => s.trim());
      return { pid: Number(pid), name, memoryMb: Number(mem) };
    });
  } catch {
    // no compute-apps support or no processes — leave empty
  }

  return result;
}

/**
 * Read-only rocm-smi probe (AMD/ROCm — e.g. Radeon Pro / Instinct cards on
 * gfx9xx/gfx10xx). Same "return null on ENOENT" contract as _probeNvidia so
 * detectGpus can tell "not installed" apart from "installed but failing".
 */
function _probeRocm(execImpl) {
  const result = {
    vendor: 'amd',
    available: false,
    error: null,
    driverVersion: null,
    cudaVersion: null,
    gpus: [],
    processes: [],
  };

  let raw;
  try {
    raw = execImpl('rocm-smi', [
      '--showproductname', '--showmeminfo', 'vram', '--showtemp', '--showpower',
      '--showdriverversion', '--showtarget', '--json',
    ], { encoding: 'utf8', timeout: 5000 });
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    result.error = (err && err.message) || 'rocm-smi failed';
    return result;
  }

  result.available = true;

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // rocm-smi found but this build doesn't support --json (older ROCm) —
    // still "available", just no per-GPU detail to report.
    return result;
  }

  const cardKeys = Object.keys(parsed)
    .filter((k) => /^card\d+$/.test(k))
    .sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)));

  const findField = (card, ...needles) => {
    const hit = Object.keys(card).find((k) => {
      const lower = k.toLowerCase();
      return needles.some((n) => lower.includes(n));
    });
    return hit ? card[hit] : undefined;
  };

  // The exact --showtarget key name has drifted across ROCm releases (e.g.
  // "GPU Target Graphics Version" vs "Card Series" being reused, etc.), so
  // key-name matching alone (as used for every other field above) isn't
  // reliable here. A gfx architecture string (gfx900, gfx1030, gfx1100, ...)
  // is distinctive and never appears as any other field's value, so scan
  // every value on the card for that pattern regardless of which key it
  // landed under -- robust to ROCm's key-naming drift by construction.
  const _GFX_VALUE_RE = /\bgfx[0-9a-fA-F]{3,4}\b/;
  const findArchitecture = (card) => {
    for (const v of Object.values(card)) {
      const m = String(v).match(_GFX_VALUE_RE);
      if (m) return m[0].toLowerCase();
    }
    return null;
  };

  result.gpus = cardKeys.map((key, i) => {
    const card = parsed[key] || {};
    const totalBytes = findField(card, 'vram total memory');
    const usedBytes = findField(card, 'vram total used memory');
    const temp = findField(card, 'temperature');
    const power = findField(card, 'power');
    const totalGb = totalBytes != null ? bytesToGb(totalBytes) : null;
    const usedGb = usedBytes != null ? bytesToGb(usedBytes) : null;
    return {
      index: i,
      name: findField(card, 'card series', 'card model', 'product name') || 'AMD GPU',
      vramTotalGb: totalGb,
      vramFreeGb: totalGb != null && usedGb != null ? round1(totalGb - usedGb) : null,
      vramUsedGb: usedGb,
      temperatureC: temp != null && !Number.isNaN(parseFloat(temp)) ? Number(parseFloat(temp)) : null,
      powerDrawW: power != null && !Number.isNaN(parseFloat(power)) ? Number(parseFloat(power)) : null,
      architecture: findArchitecture(card),
    };
  });

  const systemFields = parsed.system || {};
  const driverKey = Object.keys(systemFields).find((k) => k.toLowerCase().includes('driver version'));
  if (driverKey) result.driverVersion = systemFields[driverKey];
  // rocm-smi has no fleet-wide "ROCm version" equivalent to nvidia-smi's CUDA
  // Version header — a workload's own required HSA_OVERRIDE_GFX_VERSION /
  // PYTORCH_ROCM_ARCH stays a launch-command concern, not a hardware fact
  // this probe can report. cudaVersion stays null here on purpose.

  return result;
}

/**
 * Read-only GPU probe. Tries nvidia-smi first, falls back to rocm-smi
 * (AMD/ROCm) when NVIDIA tooling isn't installed. Never mutates the
 * machine. `vendor` is 'nvidia' | 'amd' | null (neither tool present).
 */
export function detectGpus(execImpl = execFileSync) {
  const nvidia = _probeNvidia(execImpl);
  if (nvidia) return nvidia;

  const rocm = _probeRocm(execImpl);
  if (rocm) return rocm;

  return {
    vendor: null,
    available: false,
    error: 'nvidia-smi and rocm-smi not found',
    driverVersion: null,
    cudaVersion: null,
    gpus: [],
    processes: [],
  };
}
