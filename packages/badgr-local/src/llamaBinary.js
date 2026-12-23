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

const RELEASE = 'https://github.com/ggml-org/llama.cpp/releases/download/b13000';
const build = (name, sha256) => Object.freeze({ name, url: `${RELEASE}/${name}`, sha256 });
// llama.cpp release b13000. Each hash is the SHA-256 of the file actually downloaded from that release. CPU builds for Linux and
// Windows, Metal-enabled builds for macOS. NVIDIA CUDA builds are not pinned: they need separate CUDA runtime files.
export const PINNED_BUILDS = Object.freeze({
  'darwin-arm64': build('llama-b13000-bin-macos-arm64.tar.gz', '45beee869ac4b17626406e58dfc8bc94935aabe34551b235fd1fbf3f67e6fca2'),
  'darwin-x64': build('llama-b13000-bin-macos-x64.tar.gz', 'bfb6da6661087f965e53f23b3de8819f4a0bc64e4181c18da30160a2cad8af6e'),
  'linux-x64': build('llama-b13000-bin-ubuntu-x64.tar.gz', 'a36d4c8c7e7cd80f6bef6d99289a6141d5adc6810c3854eaf3e0fe193179ed7a'),
  'linux-arm64': build('llama-b13000-bin-ubuntu-arm64.tar.gz', '73e2bfccacd7c951a93fb56d5d068c8600710b2347c72c47556414d849de1a5a'),
  'win32-x64': build('llama-b13000-bin-win-cpu-x64.zip', '1aede794052099e77726f36176073ed263c1dd266462ca65d677483db0d59555'),
});

const exe = (platform) => (platform === 'win32' ? 'llama-server.exe' : 'llama-server');
export const managedBinaryPath = (dir, platform = process.platform) => path.join(dir, 'runtime', exe(platform));

export function installHelp(platform = process.platform) {
  return platform === 'darwin' ? 'Install llama.cpp with "brew install llama.cpp"'
    : platform === 'win32' ? 'Install llama.cpp with "winget install llama.cpp"'
      : 'Install llama.cpp from https://github.com/ggml-org/llama.cpp/releases (or your package manager)';
}

/** Path to llama-server, or null. Synchronous and cheap, so it can run on every status check. */
export function findLlamaServer({ dir, env = process.env, platform = process.platform, exists = fs.existsSync } = {}) {
  const name = exe(platform);
  if (env.BADGR_LLAMA_SERVER && exists(env.BADGR_LLAMA_SERVER)) return env.BADGR_LLAMA_SERVER;
  if (dir && exists(managedBinaryPath(dir, platform))) return managedBinaryPath(dir, platform);
  const extra = platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : platform === 'win32' ? [] : ['/usr/local/bin', '/usr/bin'];
  for (const d of [...(env.PATH || '').split(path.delimiter).filter(Boolean), ...extra]) { const f = path.join(d, name); if (exists(f)) return f; }
  return null;
}

/**
 * Downloads and installs the pinned build for this platform into <dir>/runtime. Returns {ok:true, path} or {ok:false, code, message}.
 * `builds` is injectable for tests.
 */
export async function installLlamaServer({ dir, platform = process.platform, arch = process.arch, builds = PINNED_BUILDS, fetchImpl = globalThis.fetch } = {}) {
  const entry = builds[`${platform}-${arch}`];
  if (!entry) return { ok: false, code: 'no_verified_build', message: `Badgr Local has no verified llama.cpp build for ${platform}-${arch}. ${installHelp(platform)}, then run this again.` };
  const target = managedBinaryPath(dir, platform);
  const work = path.join(dir, 'runtime', '.download');
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });
  const archive = path.join(work, entry.name);
  try {
    let h;
    for (let attempt = 1; ; attempt += 1) {      // one retry for a dropped connection; the hash covers the final file either way
      try {
        const res = await fetchImpl(entry.url, { redirect: 'follow' });
        if (!res.ok || !res.body) return { ok: false, code: 'download_failed', message: `The llama.cpp download answered HTTP ${res.status}.` };
        h = crypto.createHash('sha256');
        await pipeline(Readable.fromWeb(res.body), async function* (source) { for await (const chunk of source) { h.update(chunk); yield chunk; } }, fs.createWriteStream(archive));
        break;
      } catch (e) { if (attempt >= 2) throw e; }
    }
    if (h.digest('hex') !== String(entry.sha256).toLowerCase()) return { ok: false, code: 'checksum_mismatch', message: 'The llama.cpp download did not match its pinned checksum and was discarded. Nothing was installed.' };
    // Windows's build is a .zip; Windows 10+ ships a real tar at System32\tar.exe that extracts it, but Git for Windows puts its own
    // GNU tar (no zip support) earlier on PATH for most developers, so a bare "tar" here silently fails for them. The managed system
    // one, by its fixed path, is used on win32 instead of whatever "tar" resolves to.
    const tarBin = platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    const x = spawnSync(tarBin, ['-xf', archive, '-C', work], { stdio: 'ignore' });
    if (x.status !== 0) return { ok: false, code: 'extract_failed', message: 'The llama.cpp download could not be unpacked.' };
    const found = (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) { const r = walk(f); if (r) return r; } else if (e.name === exe(platform)) return f; } return null; })(work);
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

const accelerationCache = new Map();   // binary path -> 'gpu' | 'cpu'

/** Parses `llama-server --list-devices`: any listed device (CUDA, Metal, Vulkan...) other than the CPU means layers can be offloaded. */
export function parseListDevices(text) {
  const lines = String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  const at = lines.findIndex((l) => /^available devices:?$/i.test(l));
  if (at < 0) return 'cpu';
  return lines.slice(at + 1).some((l) => !/^\(none\)$/i.test(l) && !/^cpu\b/i.test(l)) ? 'gpu' : 'cpu';
}

/**
 * What THIS llama-server can really use: 'gpu' or 'cpu'. Asked of the binary itself, so a CPU-only build (the pinned Linux and
 * Windows builds) is budgeted from RAM even on a computer with an NVIDIA card. Anything that cannot be read counts as 'cpu'.
 */
export async function detectAcceleration(bin, { exec = (f, a) => new Promise((res, rej) => execFile(f, a, { timeout: 8000, windowsHide: true }, (e, out, err) => (e ? rej(e) : res(`${out}\n${err}`)))) } = {}) {
  if (!bin) return 'cpu';
  if (accelerationCache.has(bin)) return accelerationCache.get(bin);
  let kind = 'cpu';
  try { kind = parseListDevices(await exec(bin, ['--list-devices'])); } catch { /* an older or odd build: assume CPU, the cautious answer */ }
  accelerationCache.set(bin, kind);
  return kind;
}
