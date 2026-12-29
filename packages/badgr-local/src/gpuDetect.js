/**
 * Every graphics adapter in this computer, whoever made it, read from what the operating system already has: /sys/class/drm (and
 * lspci for names) on Linux, the display registry on Windows, system_profiler on macOS. NVIDIA's live readings come from
 * nvidia-smi (machine.js) and are merged in. A value that cannot be read is null. Detected is not the same as usable:
 * whether the runtime can accelerate an adapter is asked of the runtime itself (llamaBinary.js).
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const MIB = 1024 ** 2;
const VENDOR_IDS = { '0x10de': 'nvidia', '0x1002': 'amd', '0x8086': 'intel', '0x106b': 'apple', '0x5143': 'qualcomm', '0x17cb': 'qualcomm' };
export const VENDOR_LABELS = Object.freeze({ nvidia: 'NVIDIA', amd: 'AMD', intel: 'Intel', apple: 'Apple', qualcomm: 'Qualcomm' });

export function vendorOf(name) {
  const t = String(name ?? '');
  if (/nvidia|geforce|quadro|tesla|\brtx\b|\bgtx\b/i.test(t)) return 'nvidia';
  if (/\bamd\b|\bati\b|radeon|radv/i.test(t)) return 'amd';
  if (/intel|\barc\b|\biris\b|\buhd\b/i.test(t)) return 'intel';
  if (/apple/i.test(t)) return 'apple';
  if (/qualcomm|adreno/i.test(t)) return 'qualcomm';
  return null;
}

/** Whether an adapter shares system memory. Intel Arc cards carry a model number (A770, B580); "Arc Graphics" alone is built in. */
export function isIntegrated({ vendor, name, memoryTotalMb = null, slot = null }) {
  const n = String(name ?? '').replace(/\((R|TM)\)/gi, '');
  if (vendor === 'apple' || vendor === 'qualcomm') return true;
  if (vendor === 'nvidia') return false;
  if (vendor === 'intel') {
    if (/\b[AB]\d{3}M?\b/.test(n) || /data center|flex/i.test(n)) return false;
    if (/uhd|iris|hd graphics|arc graphics|\bgraphics\b/i.test(n)) return true;
    return slot === null ? true : /(^|:)00:02\.0$/.test(slot);   // the built-in Intel adapter always sits at 00:02.0
  }
  if (/\b(RX|PRO W|Instinct|FirePro)\b/i.test(n) && !/vega \d+ graphics/i.test(n)) return false;
  if (/radeon graphics|vega \d+ graphics|\b\d{3}M\b/i.test(n)) return true;
  return memoryTotalMb !== null && memoryTotalMb <= 2560;   // an APU's carved-out "VRAM" is small
}

const adapter = (a) => {
  const vendor = a.vendor ?? vendorOf(a.name);
  return {
    name: a.name ?? (vendor ? `${VENDOR_LABELS[vendor]} GPU` : 'Unknown GPU'), vendor,
    integrated: isIntegrated({ vendor, name: a.name, memoryTotalMb: a.memoryTotalMb ?? null, slot: a.slot ?? null }),
    memoryTotalMb: a.memoryTotalMb ?? null, memoryUsedMb: a.memoryUsedMb ?? null, utilizationPercent: a.utilizationPercent ?? null,
    temperatureC: a.temperatureC ?? null, driverVersion: a.driverVersion ?? null, driver: a.driver ?? null, powerW: a.powerW ?? null, powerLimitW: a.powerLimitW ?? null,
  };
};

/** `lspci -D -mm` lines: slot "class" "vendor" "device" ... -> {slot: device name} */
export function parseLspci(text) {
  const out = {};
  for (const line of String(text ?? '').split('\n')) {
    const m = /^(\S+)\s+"([^"]*)"\s+"([^"]*)"\s+"([^"]*)"/.exec(line);
    if (!m || !/VGA|3D|Display/i.test(m[2])) continue;
    const marketing = /\[([^\]]+)\]\s*$/.exec(m[4])?.[1];
    const vendor = vendorOf(m[3]);
    out[m[1]] = `${vendor ? `${VENDOR_LABELS[vendor]} ` : ''}${marketing ?? m[4]}`.trim();
  }
  return out;
}

async function linuxAdapters({ exec, fsImpl, drmDir = '/sys/class/drm' }) {
  let cards;
  try { cards = (await fsImpl.readdir(drmDir)).filter((f) => /^card\d+$/.test(f)).sort(); } catch { return []; }
  const read = async (f) => { try { return String(await fsImpl.readFile(f, 'utf8')).trim(); } catch { return null; } };
  const names = cards.length ? parseLspci(await exec('lspci', ['-D', '-mm']).catch(() => '')) : {};
  const out = [];
  for (const card of cards) {
    const dev = path.posix.join(drmDir, card, 'device');
    const vendor = VENDOR_IDS[await read(`${dev}/vendor`)];
    if (!vendor) continue;   // virtual and server management adapters are not GPUs
    const uevent = (await read(`${dev}/uevent`)) ?? '';
    const slot = /^PCI_SLOT_NAME=(.+)$/m.exec(uevent)?.[1] ?? null;
    const num = async (f) => { const v = await read(`${dev}/${f}`); return v === null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v); };
    const total = await num('mem_info_vram_total');
    const used = await num('mem_info_vram_used');
    out.push(adapter({
      vendor, slot, name: names[slot] ?? null, driver: /^DRIVER=(.+)$/m.exec(uevent)?.[1] ?? null,
      memoryTotalMb: total === null ? null : Math.round(total / MIB), memoryUsedMb: used === null ? null : Math.round(used / MIB),
      utilizationPercent: await num('gpu_busy_percent'),
    }));
  }
  return out;
}

// Win32_VideoController.AdapterRAM is 32 bit and stops at 4 GB, so dedicated memory comes from the driver's 64 bit registry value.
export const WINDOWS_QUERY = "$c = @(Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion,PNPDeviceID); $m = @(Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*' -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{ name = $_.DriverDesc; bytes = $_.'HardwareInformation.qwMemorySize' } }); ConvertTo-Json -Compress -Depth 3 @{ controllers = $c; memory = $m }";

export function parseWindowsAdapters(json) {
  let data;
  try { data = JSON.parse(String(json)); } catch { return []; }
  const list = (v) => (Array.isArray(v) ? v : v ? [v] : []);
  const memory = list(data?.memory);
  return list(data?.controllers)
    .filter((c) => c?.Name && !/basic display|basic render|remote|virtual|mirror|parsec|citrix|vmware|hyper-v/i.test(c.Name))
    .map((c) => {
      const bytes = Number(memory.find((m) => m?.name === c.Name && Number(m.bytes) > 0)?.bytes);
      const vendor = VENDOR_IDS[`0x${/VEN_([0-9A-F]{4})/i.exec(c.PNPDeviceID ?? '')?.[1]?.toLowerCase()}`] ?? vendorOf(c.Name);
      const a = adapter({ name: c.Name, vendor, driverVersion: c.DriverVersion ?? null, memoryTotalMb: bytes > 0 ? Math.round(bytes / MIB) : null });
      return a.integrated ? { ...a, memoryTotalMb: null } : a;   // shared memory is system memory, not a separate pool
    })
    .filter((a) => a.vendor);
}

/** The one reader of system_profiler's display list, shared with `badgr connect`. Sizes are bytes; null when not reported. */
export function macDisplays(profile) {
  const bytes = (text) => { const m = /([\d.]+)\s*(TB|GB|MB)/i.exec(text ?? ''); return m ? Math.round(Number(m[1]) * 1024 ** { MB: 2, GB: 3, TB: 4 }[m[2].toUpperCase()]) : null; };
  return (Array.isArray(profile?.SPDisplaysDataType) ? profile.SPDisplaysDataType : []).map((g) => {
    const name = g.sppci_model || g._name || null;
    const cores = Number.parseInt(String(g.sppci_cores ?? ''), 10);
    return { name, vendor: vendorOf(`${g.spdisplays_vendor ?? ''} ${name ?? ''}`), cores: Number.isFinite(cores) ? cores : null, vramBytes: bytes(g.spdisplays_vram), sharedBytes: bytes(g.spdisplays_vram_shared) };
  });
}

export function parseMacAdapters(json) {
  let data;
  try { data = JSON.parse(String(json)); } catch { return []; }
  return macDisplays(data).map((g) => adapter({ name: g.name, vendor: g.vendor, memoryTotalMb: g.vramBytes === null ? null : Math.round(g.vramBytes / MIB) })).filter((a) => a.vendor);
}

const cache = new WeakMap();   // exec -> {at, list}: PowerShell and system_profiler are slow, and the dashboard asks often
const CACHE_MS = 60000;

/** The adapters of this computer. Linux is read every time (cheap, and its memory use is live). */
export async function detectAdapters({ platform, exec, fsImpl = fs, now = Date.now } = {}) {
  if (platform === 'linux') return linuxAdapters({ exec, fsImpl });
  const hit = cache.get(exec);
  if (hit && now() - hit.at < CACHE_MS) return hit.list;
  let list = [];
  try {
    if (platform === 'win32') list = parseWindowsAdapters(await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_QUERY], { timeout: 20000 }));
    else if (platform === 'darwin') list = parseMacAdapters(await exec('/usr/sbin/system_profiler', ['-json', 'SPDisplaysDataType'], { timeout: 20000 }));
  } catch { return []; }
  cache.set(exec, { at: now(), list });
  return list;
}

/** nvidia-smi's live readings replace the plain adapter entry for the same card. An NVIDIA card it cannot read has no working driver. */
export function mergeAdapters(nvidia, adapters) {
  const smi = nvidia.map((g) => ({ ...g, vendor: 'nvidia', integrated: false, driver: 'nvidia-smi' }));
  const rest = adapters.filter((a) => !(a.vendor === 'nvidia' && smi.length > 0));
  return [...smi, ...rest].sort((a, b) => Number(a.integrated) - Number(b.integrated));
}
