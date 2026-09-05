import { execFileSync } from 'child_process';

// Read-only probe script: imports torch (if present) and reports what it sees.
// Never writes, downloads, or mutates anything.
const PROBE = `
import json
result = {"torchInstalled": False, "cudaAvailable": False, "cudaVersion": None, "deviceName": None, "deviceCount": 0, "freeVramGb": None, "totalVramGb": None, "error": None}
try:
    import torch
    result["torchInstalled"] = True
    result["cudaAvailable"] = bool(torch.cuda.is_available())
    result["cudaVersion"] = torch.version.cuda
    if result["cudaAvailable"]:
        result["deviceCount"] = torch.cuda.device_count()
        if result["deviceCount"] > 0:
            result["deviceName"] = torch.cuda.get_device_name(0)
            try:
                free_b, total_b = torch.cuda.mem_get_info(0)
                result["freeVramGb"] = round(free_b / (1024 ** 3), 1)
                result["totalVramGb"] = round(total_b / (1024 ** 3), 1)
            except Exception:
                pass
except Exception as e:
    result["error"] = str(e)
print(json.dumps(result))
`;

/**
 * Read-only python/torch probe. Never installs or downloads anything.
 */
export function detectTorch(execImpl = execFileSync) {
  let pythonAvailable = false;
  for (const bin of ['python3', 'python']) {
    let out;
    try {
      out = execImpl(bin, ['-c', PROBE], { encoding: 'utf8', timeout: 15000 });
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      pythonAvailable = true;
      continue;
    }
    pythonAvailable = true;
    try {
      const lastLine = out.trim().split(/\r?\n/).pop();
      const parsed = JSON.parse(lastLine);
      return { pythonAvailable: true, pythonBinary: bin, ...parsed };
    } catch {
      continue;
    }
  }
  return {
    pythonAvailable,
    pythonBinary: null,
    torchInstalled: false,
    cudaAvailable: false,
    cudaVersion: null,
    deviceName: null,
    deviceCount: 0,
    error: pythonAvailable ? 'could not read torch probe output' : 'python not found',
  };
}
