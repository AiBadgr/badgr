/**
 * Finds, or installs, the llama-server binary. Reuse comes first: an explicit BADGR_LLAMA_SERVER path, the copy Badgr Local installed
 * earlier, then the user's PATH and the usual package-manager folders. Badgr Local only downloads a build that is PINNED here with
 * its SHA-256: a download whose hash differs is discarded and nothing is run. A platform with no pinned build is told how to install
 * llama.cpp itself; nothing unverified is ever fetched or executed.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync, execFile } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { vendorOf, isIntegrated } from './gpuDetect.js';
import { gb } from './units.js';

const RELEASE = 'https://github.com/ggml-org/llama.cpp/releases/download/b13000';
const build = (name, sha256) => Object.freeze({ name, url: `${RELEASE}/${name}`, sha256 });
// llama.cpp release b13000. Each hash is the SHA-256 of the file actually downloaded from that release. CPU builds for Linux and
// Windows, Metal-enabled builds for macOS. These are the base install; on Linux and Windows a GPU build (below) is added beside it.
export const PINNED_BUILDS = Object.freeze({
  'darwin-arm64': build('llama-b13000-bin-macos-arm64.tar.gz', '45beee869ac4b17626406e58dfc8bc94935aabe34551b235fd1fbf3f67e6fca2'),
  'darwin-x64': build('llama-b13000-bin-macos-x64.tar.gz', 'bfb6da6661087f965e53f23b3de8819f4a0bc64e4181c18da30160a2cad8af6e'),
  'linux-x64': build('llama-b13000-bin-ubuntu-x64.tar.gz', 'a36d4c8c7e7cd80f6bef6d99289a6141d5adc6810c3854eaf3e0fe193179ed7a'),
  'linux-arm64': build('llama-b13000-bin-ubuntu-arm64.tar.gz', '73e2bfccacd7c951a93fb56d5d068c8600710b2347c72c47556414d849de1a5a'),
  'win32-x64': build('llama-b13000-bin-win-cpu-x64.zip', '1aede794052099e77726f36176073ed263c1dd266462ca65d677483db0d59555'),
  'win32-arm64': build('llama-b13000-bin-win-cpu-arm64.zip', 'e32daca654e0ef4e75fa2de152b500c510a228a95481b6a03fb9c68529b78620'),
});

const accel = (backend, name, sha256, rest = {}) => Object.freeze({ backend, ...build(name, sha256), ...rest });
const vulkan = (name, sha256, bytes) => accel('vulkan', name, sha256, { bytes });   // AMD, Intel and NVIDIA through the driver's own Vulkan
/** GPU builds of the same release, best first. The first one that lists a GPU on this computer is used. */
export const ACCEL_BUILDS = Object.freeze({
  'linux-x64': [vulkan('llama-b13000-bin-ubuntu-vulkan-x64.tar.gz', 'b10e56895982fbfcfb2c48863715b3d23a85a73235a52a8fead4925eda69915c', 36525209)],
  'linux-arm64': [vulkan('llama-b13000-bin-ubuntu-vulkan-arm64.tar.gz', '96a637c33f969393208349229e91f064149106d641b4eba534c3fc786c3a103d', 29320092)],
  'win32-x64': [
    // CUDA 12.4 needs NVIDIA driver 551.61 or newer, and its runtime libraries as a second download. Large, so only with approval.
    accel('cuda', 'llama-b13000-bin-win-cuda-12.4-x64.zip', 'eef21a75ff6ae6ee989b035b747f801a4751105d0f7ccdc7345e0606bd827155', { vendor: 'nvidia', minDriver: 551.61, large: true, bytes: 767047149, extra: [build('cudart-llama-bin-win-cuda-12.4-x64.zip', '8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6')] }),
    vulkan('llama-b13000-bin-win-vulkan-x64.zip', '4e78b39b8816fff9458b1ace49026b6a282512b73c6d813f4a2e7a95c0aba32b', 38612726),
  ],
});
export const BACKEND_LABELS = Object.freeze({ cuda: 'CUDA', vulkan: 'Vulkan', rocm: 'ROCm', hip: 'ROCm', metal: 'Metal', mtl: 'Metal', sycl: 'SYCL' });

const exe = (platform) => (platform === 'win32' ? 'llama-server.exe' : 'llama-server');
export const managedBinaryPath = (dir, platform = process.platform, backend = null) => path.join(dir, backend ? `runtime-${backend}` : 'runtime', exe(platform));
const MARKER = 'badgr-gpu.json';   // beside a GPU build: whether it listed a GPU when last asked
const gpuFailures = new Map();   // binary path -> why its GPU did not start, for this process only
const deviceCache = new Map();   // binary path -> devices it listed

export function markGpuFailed(bin, reason) { gpuFailures.set(bin, reason); }
export function clearGpuFailed(bin) { gpuFailures.delete(bin); }
export const gpuFailure = () => [...gpuFailures.values()].pop() ?? null;

const usable = (bin) => { try { return JSON.parse(fs.readFileSync(path.join(path.dirname(bin), MARKER), 'utf8')).usable === true; } catch { return false; } };

export function installHelp(platform = process.platform) {
  return platform === 'darwin' ? 'Install llama.cpp with "brew install llama.cpp"'
    : platform === 'win32' ? 'Install llama.cpp with "winget install llama.cpp"'
      : 'Install llama.cpp from https://github.com/ggml-org/llama.cpp/releases (or your package manager)';
}

/** Path to llama-server, or null. Synchronous and cheap, so it can run on every status check. */
export function findLlamaServer({ dir, env = process.env, platform = process.platform, exists = fs.existsSync } = {}) {
  const name = exe(platform);
  if (env.BADGR_LLAMA_SERVER && exists(env.BADGR_LLAMA_SERVER)) return env.BADGR_LLAMA_SERVER;
  if (dir) {
    for (const backend of ['cuda', 'vulkan']) { const f = managedBinaryPath(dir, platform, backend); if (exists(f) && usable(f) && !gpuFailures.has(f)) return f; }
    if (exists(managedBinaryPath(dir, platform))) return managedBinaryPath(dir, platform);
  }
  const extra = platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : platform === 'win32' ? [] : ['/usr/local/bin', '/usr/bin'];
  for (const d of [...(env.PATH || '').split(path.delimiter).filter(Boolean), ...extra]) { const f = path.join(d, name); if (exists(f)) return f; }
  return null;
}

/**
 * Downloads and installs the pinned build for this platform into <dir>/runtime. Returns {ok:true, path} or {ok:false, code, message}.
 * `builds` is injectable for tests.
 */
export async function installLlamaServer({ dir, platform = process.platform, arch = process.arch, builds = PINNED_BUILDS, entry = builds[`${platform}-${arch}`], backend = null, fetchImpl = globalThis.fetch } = {}) {
  if (!entry) return { ok: false, code: 'no_verified_build', message: `Badgr Local has no verified llama.cpp build for ${platform}-${arch}. ${installHelp(platform)}, then run this again.` };
  const target = managedBinaryPath(dir, platform, backend);
  const work = path.join(dir, path.basename(path.dirname(target)), '.download');
  fs.rmSync(work, { recursive: true, force: true });
  const unpacked = path.join(work, 'files');
  fs.mkdirSync(unpacked, { recursive: true });
  try {
    // Every part is checked against its own pin before anything is unpacked from it.
    for (const part of [entry, ...(entry.extra ?? [])]) {
    const archive = path.join(work, part.name);
    let h;
    for (let attempt = 1; ; attempt += 1) {      // one retry for a dropped connection; the hash covers the final file either way
      try {
        const res = await fetchImpl(part.url, { redirect: 'follow' });
        if (!res.ok || !res.body) return { ok: false, code: 'download_failed', message: `The llama.cpp download answered HTTP ${res.status}.` };
        h = crypto.createHash('sha256');
        await pipeline(Readable.fromWeb(res.body), async function* (source) { for await (const chunk of source) { h.update(chunk); yield chunk; } }, fs.createWriteStream(archive));
        break;
      } catch (e) { if (attempt >= 2) throw e; }
    }
    if (h.digest('hex') !== String(part.sha256).toLowerCase()) return { ok: false, code: 'checksum_mismatch', message: 'The llama.cpp download did not match its pinned checksum and was discarded. Nothing was installed.' };
    // Windows's build is a .zip; Windows 10+ ships a real tar at System32\tar.exe that extracts it, but Git for Windows puts its own
    // GNU tar (no zip support) earlier on PATH for most developers, so a bare "tar" here silently fails for them. The managed system
    // one, by its fixed path, is used on win32 instead of whatever "tar" resolves to.
    const tarBin = platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    const x = spawnSync(tarBin, ['-xf', archive, '-C', unpacked], { stdio: 'ignore' });
    if (x.status !== 0) return { ok: false, code: 'extract_failed', message: 'The llama.cpp download could not be unpacked.' };
    }
    const found = (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) { const r = walk(f); if (r) return r; } else if (e.name === exe(platform)) return f; } return null; })(unpacked);
    if (!found) return { ok: false, code: 'extract_failed', message: 'llama-server was not in the llama.cpp download.' };
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // The whole unpacked folder moves with it: llama-server loads its libraries from beside itself.
    for (const e of fs.readdirSync(path.dirname(found))) fs.cpSync(path.join(path.dirname(found), e), path.join(path.dirname(target), e), { recursive: true, verbatimSymlinks: true });
    fs.chmodSync(target, 0o755);
    return { ok: true, path: target };
  } catch (e) {
    return { ok: false, code: 'download_failed', message: `The llama.cpp download failed: ${e?.code ?? e?.message ?? 'error'}.` };
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

/**
 * Whether THIS llama.cpp build can load a model architecture, read from the names its own library holds, so a newer build
 * needs no list here. Returns (architecture) => boolean, or => null when the library cannot be found or read.
 */
export function runtimeSupports(bin, { platform = process.platform } = {}) {
  let library = null;
  try {
    const dir = path.dirname(fs.realpathSync(bin));
    const name = platform === 'win32' ? /^llama\.dll$/i : platform === 'darwin' ? /^libllama(\.[\d.]+)?\.dylib$/ : /^libllama\.so(\.[\d.]+)?$/;
    for (const d of [dir, path.join(dir, '..', 'lib')]) {
      const file = fs.existsSync(d) ? fs.readdirSync(d).find((f) => name.test(f)) : null;
      if (file) { library = fs.readFileSync(path.join(d, file)); break; }
    }
  } catch { /* unknown: nothing is filtered, and a model that cannot load is reported by the run */ }
  return (architecture) => (library ? library.includes(`${architecture}\0`) : null);
}

const NOT_A_GPU = /llvmpipe|swiftshader|software|microsoft basic/i;

/** `llama-server --list-devices` -> [{id, backend, name, totalMb, freeMb}]. CPU, BLAS and software renderers are not GPUs. */
export function parseDevices(text) {
  const lines = String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  const at = lines.findIndex((l) => /^available devices:?$/i.test(l));
  if (at < 0) return [];
  return lines.slice(at + 1).flatMap((l) => {
    const m = /^([A-Za-z]+\d*):\s*(.*?)(?:\s*\((\d+) MiB, (\d+) MiB free\))?$/.exec(l);
    if (!m || /^(cpu|blas|rpc)/i.test(m[1]) || NOT_A_GPU.test(m[2])) return [];
    const prefix = m[1].replace(/\d+$/, '').toLowerCase();
    return [{ id: m[1], backend: BACKEND_LABELS[prefix] ?? prefix, name: m[2], totalMb: m[3] ? Number(m[3]) : null, freeMb: m[4] ? Number(m[4]) : null }];
  });
}

/** 'gpu' when any device listed can take layers, else 'cpu'. */
export const parseListDevices = (text) => (parseDevices(text).length ? 'gpu' : 'cpu');

const defaultList = (f, a) => new Promise((res, rej) => execFile(f, a, { timeout: 15000, windowsHide: true }, (e, out, err) => (e ? rej(e) : res(`${out}\n${err}`))));

/** The GPUs THIS llama-server can use, asked of the binary itself. Anything that cannot be read counts as none: the cautious answer. */
export async function listDevices(bin, { exec = defaultList, fresh = false } = {}) {
  if (!bin) return [];
  if (!fresh && deviceCache.has(bin)) return deviceCache.get(bin);
  let devices = [];
  try { devices = parseDevices(await exec(bin, ['--list-devices'])); } catch { /* an older or odd build: assume CPU */ }
  deviceCache.set(bin, devices);
  return devices;
}

/** 'gpu' or 'cpu': what this llama-server is used for. A GPU that failed to start counts as 'cpu'. */
export async function detectAcceleration(bin, opts) {
  return gpuFailures.has(bin) ? 'cpu' : ((await listDevices(bin, opts)).length ? 'gpu' : 'cpu');
}

/**
 * How llama-server will run: {kind, backend: 'CUDA'|'Vulkan'|'Metal'|'ROCm'|'CPU'..., devices, args, note}. A computer with both a
 * graphics card and built-in graphics uses the card only, because splitting a model across them is slower.
 */
export async function runtimeBackend(bin, opts) {
  if (!bin) return undefined;   // no runtime yet: nothing is claimed about where a model would run
  const listed = await listDevices(bin, opts);
  if (gpuFailures.has(bin)) return { kind: 'cpu', backend: 'CPU', devices: [], args: ['--device', 'none'], note: `GPU acceleration failed to start, so the CPU is used. ${gpuFailures.get(bin)}` };
  const cards = listed.filter((d) => !isIntegrated({ vendor: vendorOf(d.name), name: d.name }));
  const devices = cards.length ? cards : listed;
  if (!devices.length) return { kind: 'cpu', backend: 'CPU', devices: [], args: [], note: gpuFailure() ? `GPU acceleration failed to start, so the CPU is used. ${gpuFailure()}` : null };
  return { kind: 'gpu', backend: devices[0].backend, devices, args: devices.length < listed.length ? ['--device', devices.map((d) => d.id).join(',')] : [], note: gpuFailure() ? `Using ${devices[0].backend} after another GPU runtime failed to start.` : null };
}

const driverAtLeast = (version, min) => Number.parseFloat(version) >= min;

/** The GPU builds worth trying for these adapters, best first. */
export function accelLadder({ platform, arch, gpus, builds = ACCEL_BUILDS }) {
  const known = (gpus ?? []).filter((g) => ['nvidia', 'amd', 'intel', 'qualcomm'].includes(g.vendor));
  return (builds[`${platform}-${arch}`] ?? []).filter((e) => (e.vendor ? known.some((g) => g.vendor === e.vendor && (!e.minDriver || driverAtLeast(g.driverVersion, e.minDriver))) : known.length > 0));
}

/** Bytes of a large GPU build this computer could add and has not yet (it is downloaded only with approval), else null. */
export function pendingLargeRuntime({ dir, gpus, platform = process.platform, arch = process.arch, accelBuilds = ACCEL_BUILDS }) {
  const entry = accelLadder({ platform, arch, gpus, builds: accelBuilds }).find((e) => e.large);
  return entry && !fs.existsSync(managedBinaryPath(dir, platform, entry.backend)) ? entry.bytes : null;
}

/**
 * The one entry point for installing and upgrading the managed runtime. Installs the base build when there is no llama-server at
 * all, then adds the best GPU build for this computer beside it, so an existing CPU-only install is upgraded and still there to
 * fall back to. A llama.cpp the user installed or pointed at is left alone. A large download needs `approveLarge`.
 * Returns {ok, path, backend, note}; a GPU build that cannot be installed or used is a note, never a failure.
 */
export async function ensureRuntimeBuild({ dir, gpus = [], env = process.env, platform = process.platform, arch = process.arch, builds = PINNED_BUILDS, accelBuilds = ACCEL_BUILDS, fetchImpl = globalThis.fetch, approveLarge = async () => false, say = () => {}, exec, installBase = true, retryDelayMs = 1500 } = {}) {
  const current = findLlamaServer({ dir, env, platform });
  if (env.BADGR_LLAMA_SERVER && current === env.BADGR_LLAMA_SERVER) return { ok: true, path: current, note: null };
  if (!current) {
    if (!installBase) return { ok: true, path: null, note: null };
    const r = await installLlamaServer({ dir, platform, arch, builds, fetchImpl });
    if (!r.ok) return r;
    say('Installed the llama.cpp runtime.');
  }
  const base = managedBinaryPath(dir, platform);
  if (!fs.existsSync(base)) return { ok: true, path: current, note: null };
  let note = null;
  for (const entry of accelLadder({ platform, arch, gpus, builds: accelBuilds })) {
    const bin = managedBinaryPath(dir, platform, entry.backend);
    const label = BACKEND_LABELS[entry.backend] ?? entry.backend;
    if (!fs.existsSync(bin)) {
      if (entry.large && !(await approveLarge(entry))) continue;
      say(`Installing the ${label} GPU runtime (about ${Math.max(1, Math.round(entry.bytes / 1e6))} MB)...`);
      const r = await installLlamaServer({ dir, platform, arch, entry, backend: entry.backend, fetchImpl });
      if (!r.ok) { note = `The ${label} runtime could not be installed: ${r.message}`; say(note); continue; }
    }
    let devices = await listDevices(bin, { exec, fresh: true });   // asked every time: a driver may have been added or removed
    // A build unpacked a moment ago can fail its first launch (a virus scan holding the new .exe), which looks the same as no GPU.
    // Ask once more before telling anyone to update a driver that is fine.
    if (!devices.length) { await new Promise((r) => setTimeout(r, retryDelayMs)); devices = await listDevices(bin, { exec, fresh: true }); }
    fs.writeFileSync(path.join(path.dirname(bin), MARKER), JSON.stringify({ usable: devices.length > 0 }));
    if (devices.length) return { ok: true, path: bin, backend: label, note: null };
    note = `The ${label} runtime found no usable GPU. Install or update your graphics driver${platform === 'linux' ? ' and its Vulkan support (libvulkan1 and mesa-vulkan-drivers, or the NVIDIA driver)' : ''}.`;
    say(note);
  }
  return { ok: true, path: findLlamaServer({ dir, env, platform }), note };
}
