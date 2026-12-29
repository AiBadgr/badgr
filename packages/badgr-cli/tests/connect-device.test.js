import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'node:url';

const chalk = new Proxy({}, { get: () => (s) => s });
const { parseSize, parseVmStat, detectDevice, withAllGpus } = await import('../src/connect/hardware.js');
const { findExistingNodes, ensureIdentity, readIdentity } = await import('../src/connect/device.js');
const runtime = await import('../src/connect/runtime.js');
const { connectDevice } = await import('../src/connect/index.js');
const { connectCommand } = await import('../src/commands/connect.js');

let tmp;
let calls;
let loaded;

/** Fake machine: records launchctl/clang calls, never runs anything real. */
function ctxFor(platform, extra = {}) {
  return {
    fs,
    os: { ...os, release: () => '24.1.0', arch: () => 'arm64', cpus: () => [{ model: 'Test CPU' }], totalmem: () => 16 * 1024 ** 3, freemem: () => 4 * 1024 ** 3 },
    home: tmp,
    dir: path.join(tmp, '.badgr', 'connect'),
    platform,
    uid: 501,
    nativeDir: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'native', 'macos'),
    now: () => 1_700_000_000_000,
    detectGpus: () => ({ vendor: null, gpus: [], driverVersion: null }),
    listAdapters: async () => [],
    exec(file, args) {
      calls.push([file, ...args].join(' '));
      if (file === '/bin/launchctl') {
        const [verb, , label] = args;
        if (verb === 'print') { if (loaded.has(args[1].split('/')[2])) return ''; throw new Error('not loaded'); }
        if (verb === 'bootstrap') { loaded.add(path.basename(args[2], '.plist')); return ''; }
        if (verb === 'bootout') { loaded.delete(args[1].split('/')[2]); return ''; }
        return '';
      }
      if (file === '/usr/bin/clang') {
        const out = args[args.indexOf('-o') + 1];
        fs.writeFileSync(out, 'binary');
        return '';
      }
      if (file.endsWith('/badgrd')) return 'released 0, not confirmed 0\n';
      if (file === '/usr/sbin/sysctl') {
        const v = { 'hw.optional.arm64': '1\n', 'hw.memsize': String(16 * 1024 ** 3) + '\n', 'hw.ncpu': '10\n', 'machdep.cpu.brand_string': 'Apple M1 Pro\n', 'hw.model': 'MacBookPro18,3\n' }[args[1]];
        if (v === undefined) throw new Error('unknown key');
        return v;
      }
      if (file === '/usr/sbin/system_profiler') return JSON.stringify({ SPHardwareDataType: [{ machine_name: 'MacBook Pro' }], SPDisplaysDataType: [{ sppci_model: 'Apple M1 Pro', spdisplays_vendor: 'sppci_vendor_Apple', sppci_cores: '16' }] });
      if (file === '/usr/bin/vm_stat') return 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 100.\nPages inactive: 200.\nPages speculative: 10.\nPages purgeable: 5.\n';
      if (file === '/bin/ps') return '';
      throw new Error(`unexpected exec ${file}`);
    },
    ...extra,
  };
}

function capture() {
  const lines = [];
  return { lines, out: (l) => lines.push(l), text: () => lines.join('\n') };
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-connect-'));
  calls = [];
  loaded = new Set();
  process.exitCode = undefined;
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe('hardware discovery', () => {
  it('parses sizes and vm_stat without guessing', () => {
    expect(parseSize('4 GB')).toBe(4 * 1024 ** 3);
    expect(parseSize('1536 MB')).toBe(1536 * 1024 ** 2);
    expect(parseSize('unknown')).toBeNull();
    expect(parseVmStat(null)).toBeNull();
    expect(parseVmStat('no page size here')).toBeNull();
    expect(parseVmStat('(page size of 4096 bytes)\nPages free: 10.\nPages inactive: 10.')).toBe(20 * 4096);
  });

  it('reports Apple Silicon memory as unified, not dedicated VRAM', () => {
    const hw = detectDevice(ctxFor('darwin'));
    expect(hw).toMatchObject({ os: 'macos', model: 'MacBook Pro', appleSilicon: true, architecture: 'arm64', cpuCores: 10, memoryKind: 'unified' });
    expect(hw.gpus[0]).toMatchObject({ vendor: 'apple', memoryKind: 'unified', cores: 16 });
    expect(hw.memoryAvailableBytes).toBe(315 * 16384);
  });

  it('marks unavailable capabilities as null on an Intel Mac with a discrete GPU', () => {
    const ctx = ctxFor('darwin', {
      exec(file, args) {
        if (file === '/usr/sbin/sysctl') { if (args[1] === 'hw.optional.arm64') return '0\n'; throw new Error('x'); }
        if (file === '/usr/sbin/system_profiler') return JSON.stringify({ SPDisplaysDataType: [{ sppci_model: 'AMD Radeon Pro 5500M', spdisplays_vendor: 'sppci_vendor_amd', spdisplays_vram: '8 GB' }] });
        throw new Error('missing');
      },
    });
    const hw = detectDevice(ctx);
    expect(hw.appleSilicon).toBe(false);
    expect(hw.architecture).toBe('x86_64');
    expect(hw.cpuCores).toBeNull();
    expect(hw.memoryTotalBytes).toBeNull();
    expect(hw.memoryAvailableBytes).toBeNull();
    expect(hw.gpus[0]).toMatchObject({ vendor: 'amd', memoryKind: 'dedicated', memoryBytes: 8 * 1024 ** 3 });
  });

  it('names a GPU that nvidia-smi and rocm-smi cannot see', async () => {
    const ctx = ctxFor('linux', { listAdapters: async () => [{ vendor: 'intel', name: 'Intel Arc A770', integrated: false, memoryTotalMb: 16384 }] });
    const hw = await withAllGpus(ctx, detectDevice(ctx));
    expect(hw.gpus).toEqual([{ vendor: 'intel', name: 'Intel Arc A770', cores: null, memoryKind: 'dedicated', memoryBytes: 16 * 1024 ** 3 }]);
  });

  it('keeps existing NVIDIA discovery for non-macOS hosts', () => {
    const ctx = ctxFor('linux', { detectGpus: () => ({ vendor: 'nvidia', driverVersion: '550', gpus: [{ name: 'RTX 4090', vramTotalGb: 24, architecture: '8.9' }] }) });
    const hw = detectDevice(ctx);
    expect(hw.gpus[0]).toMatchObject({ vendor: 'nvidia', name: 'RTX 4090', memoryKind: 'dedicated', memoryBytes: 24 * 1024 ** 3 });
    expect(hw.gpuArchitecture).toBe('8.9');
  });
});

describe('device identity', () => {
  it('creates one identity and does not rewrite it on repeat runs', () => {
    const ctx = ctxFor('darwin');
    const a = ensureIdentity(ctx, []);
    const b = ensureIdentity(ctx, []);
    expect(a.changed).toBe(true);
    expect(b.changed).toBe(false);
    expect(b.identity.device_id).toBe(a.identity.device_id);
    expect(a.identity.device_id).toMatch(/^dev_/);
  });

  it('reuses an existing worker identity and links a later node without replacing the device id', () => {
    const ctx = ctxFor('linux');
    const first = ensureIdentity(ctx, [{ node_id: 'node_abc123' }]);
    expect(first.identity.device_id).toBe('node_abc123');
    const ctx2 = ctxFor('darwin', { home: tmp, dir: path.join(tmp, 'other') });
    const local = ensureIdentity(ctx2, []);
    const linked = ensureIdentity(ctx2, [{ node_id: 'node_zzz' }]);
    expect(linked.identity.device_id).toBe(local.identity.device_id);
    expect(linked.identity.node_id).toBe('node_zzz');
  });

  it('reports a linked private node when protection is stopped and no worker log exists', async () => {
    const ctx = ctxFor('darwin');
    const cap = capture();
    const first = ensureIdentity(ctx);
    ensureIdentity(ctx, [], { node_id: 'node_linked' });
    await connectDevice(['status'], chalk, { ctx, out: cap.out });
    expect(cap.text()).toContain(first.identity.device_id);
    expect(cap.text()).toMatch(/Private compute\s+node_linked \(Worker offline\)/);
    expect(cap.text()).toMatch(/Supplier compute\s+Disabled/);
  });

  it('shows a private job, a local supplier worker and the account under one device', async () => {
    const cap = capture();
    const ctx = ctxFor('linux', { exec: () => '4242 python3 node_worker.py --node-id node_shared' });
    const { identity } = ensureIdentity(ctx, [], { node_id: 'node_shared' });
    const logs = path.join(tmp, '.badgr', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, 'node-node_shared.log'), '');
    fs.writeFileSync(path.join(ctx.dir, 'work-node_shared.json'), JSON.stringify({ pid: 4242, job_id: 'job_private' }));
    fs.writeFileSync(path.join(ctx.dir, 'supplier-worker_shared.json'), JSON.stringify({
      worker_id: 'worker_shared', updated: ctx.now() / 1000, job_id: 'job_supply',
    }));
    await connectDevice(['status'], chalk, { ctx, out: cap.out, accountLabel: async () => 'example@test.test' });
    expect(cap.text()).toContain(identity.device_id);
    expect(cap.text()).toMatch(/Private compute\s+node_shared \(Running\)/);
    expect(cap.text()).toMatch(/Supplier compute\s+worker_shared \(Running\)/);
    expect(cap.text()).toMatch(/Account\s+example@test.test/);
    expect(cap.text()).toMatch(/Current work\s+job_private, job_supply/);
  });

  it('links an existing local supplier only after signing in and confirming account ownership', async () => {
    const ctx = ctxFor('linux');
    const { identity } = ensureIdentity(ctx, [], { node_id: 'node_shared' });
    fs.writeFileSync(path.join(ctx.dir, 'supplier-worker_shared.json'), JSON.stringify({
      worker_id: 'worker_shared', updated: ctx.now() / 1000,
    }));
    const login = vi.fn(async () => ({ apiKey: 'test-key', baseUrl: 'http://localhost' }));
    const api = vi.fn().mockResolvedValueOnce({ owns_worker: false }).mockResolvedValueOnce({ owns_worker: true });
    const deps = { login, api, device: { ctx } };
    await connectCommand(['supply'], chalk, deps);
    expect(readIdentity(ctx)).toEqual(identity);
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    await connectCommand(['supply'], chalk, deps);
    expect(login).toHaveBeenCalledTimes(2);
    expect(api).toHaveBeenLastCalledWith('/cli/account?worker_id=worker_shared', {
      apiKey: 'test-key', baseUrl: 'http://localhost',
    });
    expect(readIdentity(ctx)).toMatchObject({
      device_id: identity.device_id, node_id: 'node_shared', worker_id: 'worker_shared',
    });
  });

  it('recognises existing nodes from worker logs without any network call', () => {
    const logs = path.join(tmp, '.badgr', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, 'node-node_abc123.log'), '');
    fs.writeFileSync(path.join(logs, 'unrelated.log'), '');
    const nodes = findExistingNodes(ctxFor('linux', { exec: () => '4242 python3 node_worker.py --node-id node_abc123' }));
    expect(nodes).toEqual([expect.objectContaining({ node_id: 'node_abc123', running: true })]);
    expect(findExistingNodes(ctxFor('linux', { home: path.join(tmp, 'empty') }))).toEqual([]);
  });
});

describe('badgr connect on macOS', () => {
  it('installs the native runtime and two launchd agents, with no backend access', async () => {
    const cap = capture();
    await connectDevice([], chalk, { ctx: ctxFor('darwin'), out: cap.out });
    const text = cap.text();
    expect(text).toContain('Resource protection enabled');
    expect(text).toMatch(/Compute sharing\s+Disabled/);
    expect(text).toMatch(/Cloud connection\s+Local only/);
    expect(text).toContain('unified');
    expect(calls.filter((c) => c.includes('bootstrap'))).toHaveLength(2);
    expect(calls.some((c) => c.includes('-arch arm64 -arch x86_64'))).toBe(true);
    const plist = fs.readFileSync(path.join(tmp, 'Library', 'LaunchAgents', 'com.aibadgr.connect.plist'), 'utf8');
    expect(plist).toContain('<key>RunAtLoad</key><true/>');
    expect(plist).toContain('<string>run</string>');
    expect(fs.readFileSync(path.join(tmp, 'Library', 'LaunchAgents', 'com.aibadgr.connect.watchdog.plist'), 'utf8')).toContain('<string>watchdog</string>');
    expect(process.exitCode).toBeUndefined();
  });

  it('tells the daemon which folder to use when it is not the default, so the CLI and the daemon agree on where state lives', async () => {
    const dir = path.join(tmp, process.platform === 'win32' ? 'a custom & odd folder' : 'a custom & <odd> folder'); // < and > are not valid in Windows file names
    await connectDevice([], chalk, { ctx: ctxFor('darwin', { dir }), out: capture().out });
    for (const label of ['com.aibadgr.connect', 'com.aibadgr.connect.watchdog']) {
      const plist = fs.readFileSync(path.join(tmp, 'Library', 'LaunchAgents', `${label}.plist`), 'utf8');
      expect(plist).toContain('<key>EnvironmentVariables</key>');
      expect(plist).toContain('<key>BADGR_CONNECT_DIR</key><string>' + dir.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</string>');
    }
  });

  it('leaves the plist of a default install exactly as it was: no environment, so an existing install is not rewritten', async () => {
    await connectDevice([], chalk, { ctx: ctxFor('darwin'), out: capture().out });
    const plist = fs.readFileSync(path.join(tmp, 'Library', 'LaunchAgents', 'com.aibadgr.connect.plist'), 'utf8');
    expect(plist).not.toContain('EnvironmentVariables');
    expect(runtime.plistFor('l', '/bin/x', 'run')).toBe(runtime.plistFor('l', '/bin/x', 'run', {}));
  });

  it('is idempotent: a second run builds nothing and starts nothing', async () => {
    const ctx = ctxFor('darwin');
    await connectDevice([], chalk, { ctx, out: () => {} });
    calls.length = 0;
    const cap = capture();
    await connectDevice([], chalk, { ctx, out: cap.out });
    expect(calls.filter((c) => c.includes('clang') || c.includes('bootstrap') || c.includes('kickstart'))).toHaveLength(0);
    expect(cap.text()).toContain('already running');
    expect(cap.text()).toContain('identity recognised');
  });

  it('falls back to a host-architecture build and explains a missing toolchain', async () => {
    let n = 0;
    const base = ctxFor('darwin');
    const ctx = { ...base, exec(file, args) { if (file === '/usr/bin/clang') { n++; throw Object.assign(new Error('boom'), { stderr: 'clang: error' }); } return base.exec(file, args); } };
    const cap = capture();
    await connectDevice([], chalk, { ctx, out: cap.out });
    expect(n).toBe(2);
    expect(cap.text()).toContain('xcode-select --install');
    expect(process.exitCode).toBe(1);
  });

  it('rebuilds and restarts agents when the shipped source changed', () => {
    const ctx = ctxFor('darwin');
    runtime.install(ctx);
    fs.writeFileSync(runtime.paths(ctx).stamp, 'old-hash\n');
    calls.length = 0;
    runtime.install(ctx);
    expect(calls.some((c) => c.includes('clang'))).toBe(true);
    expect(calls.filter((c) => c.includes('kickstart -k'))).toHaveLength(2);
  });

  it('stop releases managed processes before removing agents, then verifies', () => {
    const ctx = ctxFor('darwin');
    runtime.install(ctx);
    calls.length = 0;
    const r = runtime.stop(ctx);
    const order = calls.map((c) => (c.endsWith('badgrd release') ? 'release' : c.includes('bootout') ? 'bootout' : c.includes('disable') ? 'disable' : '-'));
    expect(order.indexOf('release')).toBeLessThan(order.indexOf('bootout'));
    expect(order.lastIndexOf('release')).toBeGreaterThan(order.lastIndexOf('bootout'));
    expect(loaded.size).toBe(0);
    expect(r.remaining).toBe(0);
  });

  it('stop reports managed workloads that could not be confirmed restored', async () => {
    const ctx = ctxFor('darwin');
    runtime.install(ctx);
    fs.writeFileSync(runtime.paths(ctx).ledger, 'P\t1\t1\t1\t501\t0\t1\t0\t1\t0\tffmpeg\n');
    const cap = capture();
    await connectDevice(['stop'], chalk, { ctx, out: cap.out });
    expect(cap.text()).toContain('could not be confirmed restored');
    expect(process.exitCode).toBe(1);
  });

  it('uninstall removes the agents and runtime but keeps settings and identity', async () => {
    const ctx = ctxFor('darwin');
    await connectDevice([], chalk, { ctx, out: () => {} });
    const p = runtime.paths(ctx);
    await connectDevice(['uninstall'], chalk, { ctx, out: () => {} });
    expect(fs.existsSync(p.plist(runtime.LABEL))).toBe(false);
    expect(fs.existsSync(p.plist(runtime.WATCHDOG_LABEL))).toBe(false);
    expect(fs.existsSync(p.bin)).toBe(false);
    expect(fs.existsSync(p.config)).toBe(true);
    expect(fs.existsSync(path.join(ctx.dir, 'device.json'))).toBe(true);
    expect(loaded.size).toBe(0);
  });

  it('uninstall keeps the binary while managed workloads remain', async () => {
    const ctx = ctxFor('darwin');
    await connectDevice([], chalk, { ctx, out: () => {} });
    fs.writeFileSync(runtime.paths(ctx).ledger, 'P\t1\t1\t1\t501\t0\t1\t0\t1\t0\tffmpeg\n');
    await connectDevice(['uninstall'], chalk, { ctx, out: () => {} });
    expect(fs.existsSync(runtime.paths(ctx).bin)).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it('never overwrites the user config on repeat runs', async () => {
    const ctx = ctxFor('darwin');
    await connectDevice([], chalk, { ctx, out: () => {} });
    fs.writeFileSync(runtime.paths(ctx).config, 'protect = Xcode\n');
    await connectDevice([], chalk, { ctx, out: () => {} });
    expect(fs.readFileSync(runtime.paths(ctx).config, 'utf8')).toBe('protect = Xcode\n');
  });
});

describe('status and logs', () => {
  it('shows live protection status, suspended workloads and measured Connect usage', async () => {
    const ctx = ctxFor('darwin');
    loaded.add(runtime.LABEL);
    fs.mkdirSync(ctx.dir, { recursive: true });
    fs.writeFileSync(runtime.paths(ctx).status, JSON.stringify({
      updated: ctx.now() / 1000 - 3, state: 'WARNING', memory_pressure: 'WARNING', cpu_pct: 34, ram_used: 13.2 * 1024 ** 3, ram_total: 16 * 1024 ** 3,
      swap_used: 2.4 * 1024 ** 3, swap_growth_per_min: 0, disk_free: 86 * 1024 ** 3, self_rss: 1, self_cpu_pct: 0.1,
      suspended_count: 1, suspended: [{ pid: 9, name: 'ffmpeg' }], admission_blocked: 1, last_intervention: 'suspended ffmpeg (pid 9)',
    }));
    const base = ctx.exec;
    ctx.exec = (file, args) => (file === '/bin/ps' ? ' 4300  0.1 /Users/x/.badgr/connect/bin/badgrd run\n 1800  0.0 /Users/x/.badgr/connect/bin/badgrd watchdog\n 999 5.0 /usr/bin/other\n' : base(file, args));
    const cap = capture();
    await connectDevice(['status'], chalk, { ctx, out: cap.out });
    const t = cap.text();
    expect(t).toContain('ACTIVE');
    expect(t).toContain('13.2 GB / 16.0 GB');
    expect(t).toMatch(/Connect RAM\s+6\.0 MB/);
    expect(t).toContain('ffmpeg (pid 9)');
    expect(t).toContain('Blocked (memory pressure)');
    expect(t).toContain('Last intervention: suspended ffmpeg (pid 9)');
  });

  it('reports a stale status file as not running instead of showing old numbers', async () => {
    const ctx = ctxFor('darwin');
    fs.mkdirSync(ctx.dir, { recursive: true });
    fs.writeFileSync(runtime.paths(ctx).status, JSON.stringify({ updated: ctx.now() / 1000 - 600, state: 'NORMAL' }));
    const cap = capture();
    await connectDevice(['status'], chalk, { ctx, out: cap.out });
    expect(cap.text()).toContain('NOT RUNNING');
    expect(cap.text()).toContain('out of date');
  });

  it('says NOT RUNNING right after stop, even though the last report on disk is only seconds old', async () => {
    const ctx = ctxFor('darwin');
    fs.mkdirSync(ctx.dir, { recursive: true });
    fs.writeFileSync(runtime.paths(ctx).status, JSON.stringify({ updated: ctx.now() / 1000 - 2, state: 'NORMAL', memory_pressure: 'NORMAL', suspended: [] }));
    loaded.add(runtime.LABEL);
    const running = capture();
    await connectDevice(['status'], chalk, { ctx, out: running.out });
    expect(running.text()).toContain('ACTIVE');                                       // the daemon is loaded and its report is fresh
    loaded.delete(runtime.LABEL);                                                    // `badgr connect stop` unloads the daemon; the report file stays
    const stopped = capture();
    await connectDevice(['status'], chalk, { ctx, out: stopped.out });
    expect(stopped.text()).toContain('NOT RUNNING');
    expect(stopped.text()).not.toContain('ACTIVE');
  });

  it('prints the intervention history, bounded by -n', async () => {
    const ctx = ctxFor('darwin');
    fs.mkdirSync(ctx.dir, { recursive: true });
    fs.writeFileSync(runtime.paths(ctx).events, Array.from({ length: 10 }, (_, i) => `2026-11-30T00:00:0${i}Z INFO line ${i}`).join('\n') + '\n');
    const cap = capture();
    await connectDevice(['logs', '-n', '3'], chalk, { ctx, out: cap.out });
    expect(cap.lines.filter((l) => l.includes('INFO'))).toHaveLength(3);
    const none = capture();
    await connectDevice(['logs'], chalk, { ctx: ctxFor('darwin', { dir: path.join(tmp, 'nothing') }), out: none.out });
    expect(none.text()).toContain('No interventions recorded');
  });
});

describe('existing nodes and other platforms', () => {
  it('recognises an existing node, preserves it and changes nothing', async () => {
    const logs = path.join(tmp, '.badgr', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, 'node-node_abc123.log'), '');
    const ctx = ctxFor('linux', {
      detectGpus: () => ({ vendor: 'nvidia', driverVersion: '550', gpus: [{ name: 'RTX 4090', vramTotalGb: 24 }] }),
      exec: () => '4242 python3 node_worker.py --node-id node_abc123',
    });
    const cap = capture();
    await connectDevice([], chalk, { ctx, out: cap.out });
    const t = cap.text();
    expect(t).toContain('Existing node detected');
    expect(t).toContain('Configuration preserved');
    expect(t).toContain('Existing identity (node_abc123)');
    expect(t).toContain('RTX 4090');
    expect(fs.existsSync(path.join(tmp, '.badgr', 'connect'))).toBe(false); // no files written, nothing registered
    expect(fs.existsSync(path.join(tmp, 'Library'))).toBe(false);
  });

  it('on Linux without a node, points at badgr connect private and registers nothing', async () => {
    const cap = capture();
    await connectDevice([], chalk, { ctx: ctxFor('linux'), out: cap.out });
    expect(cap.text()).toContain('macOS only');
    expect(cap.text()).toContain('badgr connect private');
  });

  it('stop, resume and uninstall do nothing on non-macOS hosts', async () => {
    for (const sub of ['stop', 'resume', 'uninstall']) {
      const cap = capture();
      await connectDevice([sub], chalk, { ctx: ctxFor('linux'), out: cap.out });
      expect(cap.text()).toContain('macOS only');
    }
    expect(calls).toHaveLength(0);
  });
});

describe('existing connect behaviour is preserved', () => {
  it('routes device subcommands to Connect and provider names to credential storage', async () => {
    const device = { ctx: ctxFor('linux'), out: () => {} };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await connectCommand(['status'], chalk, { device });
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('Connected providers'));
    await connectCommand(['aws'], chalk);
    expect(process.exitCode).toBe(1);
    expect(console.error.mock.calls.flat().join(' ')).toContain('Unknown provider');
  });
});

const hasCc = (() => { try { execFileSync('cc', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
describe.skipIf(!hasCc)('native protection engine (C, portable tests)', () => {
  it('passes the policy engine test suite', () => {
    const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'native', 'macos');
    const out = execFileSync('make', ['test', `OUT=${path.join(tmp, 'build')}`], { cwd: dir, encoding: 'utf8', timeout: 120000 });
    expect(out).toContain('ALL PASSED');
  }, 130000);                                   // compiles the engine with sanitizers (about 6 s here, longer on a loaded runner): the vitest default of 5 s is not enough
});
