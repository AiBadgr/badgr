/**
 * Badgr Apps: thin wrapper over the customer's own Docker CLI. Every call goes through one injectable `run`
 * function, so tests never touch a real Docker engine. Arguments are passed as an argv array (no shell).
 */
import { execFile, spawn } from 'child_process';
import { detectGpus } from '../gpuDoctor/gpuInfo.js';

export function defaultRun(args, { cmd = 'docker', timeoutMs = 120_000 } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT') return resolve({ code: 127, stdout: '', stderr: `${cmd} not found` });
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

export function followLogs(name, { tail = 200, onData }, spawnFn = spawn) {
  const child = spawnFn('docker', ['logs', '--tail', String(tail), '--follow', name], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => onData(String(d)));
  child.stderr.on('data', (d) => onData(String(d)));
  return new Promise((resolve) => child.on('close', resolve));
}

export function createDocker(run = defaultRun, { gpuProbe = detectGpus } = {}) {
  const ok = (r) => r.code === 0;
  return {
    async detect() {
      const r = await run(['version', '--format', '{{.Server.Version}}'], { timeoutMs: 10_000 });
      if (ok(r) && r.stdout.trim()) return { available: true, version: r.stdout.trim() };
      const detail = (r.stderr || r.stdout).trim().split('\n')[0];
      return { available: false, error: r.code === 127 ? 'the docker command was not found' : detail || 'the Docker engine did not answer' };
    },
    /** NVIDIA GPU facts for Docker's --gpus flag, from the existing GPU Doctor probe (gpuDoctor/gpuInfo.js). */
    async detectGpu() {
      const info = gpuProbe();
      if (!info.available || info.vendor !== 'nvidia' || !info.gpus.length) {
        return { available: false, count: 0, maxVramGb: 0, vendor: info.vendor ?? null };
      }
      const totals = info.gpus.map((g) => g.vramTotalGb).filter(Number.isFinite);
      const frees = info.gpus.map((g) => g.vramFreeGb).filter(Number.isFinite);
      return {
        available: true, vendor: 'nvidia', count: info.gpus.length,
        maxVramGb: totals.length ? Math.floor(Math.max(...totals)) : 0,
        freeVramGb: frees.length ? Math.floor(Math.max(...frees)) : null,
        driverVersion: info.driverVersion ?? null,
      };
    },
    async run(args) {
      const r = await run(['run', '-d', ...args], { timeoutMs: 600_000 });
      return ok(r) ? { ok: true, containerId: r.stdout.trim() } : { ok: false, error: (r.stderr || r.stdout).trim() };
    },
    async start(name) { return ok(await run(['start', name])); },
    async stop(name) { return ok(await run(['stop', '--time', '30', name], { timeoutMs: 90_000 })); },
    async remove(name) {
      const r = await run(['rm', '-f', name]);
      return ok(r) || /no such container/i.test(r.stderr);
    },
    async state(name) {
      const r = await run(['inspect', '--format', '{{.State.Status}}', name], { timeoutMs: 10_000 });
      if (ok(r)) return r.stdout.trim();
      return /no such/i.test(r.stderr) ? 'missing' : 'unknown';
    },
    async logs(name, tail = 200) {
      const r = await run(['logs', '--tail', String(tail), name], { timeoutMs: 20_000 });
      return { ok: ok(r), text: `${r.stdout}${r.stderr}`, error: ok(r) ? null : r.stderr.trim() };
    },
    async exec(name, args, timeoutMs = 900_000) {
      const r = await run(['exec', name, ...args], { timeoutMs });
      return { ok: ok(r), text: `${r.stdout}${r.stderr}` };
    },
    /** True when any container, started by Badgr or not, already mounts this volume. */
    async volumeInUse(volume) {
      const r = await run(['ps', '-aq', '--filter', `volume=${volume}`], { timeoutMs: 10_000 });
      return ok(r) && r.stdout.trim().length > 0;
    },
    async volumeExists(volume) {
      return ok(await run(['volume', 'inspect', volume], { timeoutMs: 10_000 }));
    },
    async removeVolume(volume) {
      const r = await run(['volume', 'rm', volume]);
      return ok(r) || /no such volume/i.test(r.stderr);
    },
  };
}
