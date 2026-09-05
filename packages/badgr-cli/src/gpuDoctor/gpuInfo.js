import { execFileSync } from 'child_process';

function round1(n) {
  return Math.round(n * 10) / 10;
}

/**
 * Read-only nvidia-smi probe. Never mutates the machine.
 */
export function detectGpus(execImpl = execFileSync) {
  const result = {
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
    result.error = err && err.code === 'ENOENT' ? 'nvidia-smi not found' : (err && err.message) || 'nvidia-smi failed';
    return result;
  }

  result.available = true;

  const driverMatch = smiOut.match(/Driver Version:\s*([\d.]+)/);
  if (driverMatch) result.driverVersion = driverMatch[1];
  const cudaMatch = smiOut.match(/CUDA Version:\s*([\d.]+)/);
  if (cudaMatch) result.cudaVersion = cudaMatch[1];

  try {
    const csv = execImpl('nvidia-smi', [
      '--query-gpu=index,name,memory.total,memory.free,memory.used,temperature.gpu,power.draw',
      '--format=csv,noheader,nounits',
    ], { encoding: 'utf8', timeout: 5000 });
    result.gpus = csv.trim().split(/\r?\n/).filter(Boolean).map((line) => {
      const [index, name, total, free, used, temp, power] = line.split(',').map((s) => s.trim());
      return {
        index: Number(index),
        name,
        vramTotalGb: round1(Number(total) / 1024),
        vramFreeGb: round1(Number(free) / 1024),
        vramUsedGb: round1(Number(used) / 1024),
        temperatureC: temp && temp !== '[N/A]' ? Number(temp) : null,
        powerDrawW: power && power !== '[N/A]' ? Number(power) : null,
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
