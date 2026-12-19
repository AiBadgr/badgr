/**
 * BYO GPU eligibility and connect/disconnect. Badgr Local does not register or run a worker itself: it checks the
 * requirements of the existing worker and then calls the existing `badgr node` commands. Registration and heartbeats
 * live in the cloud account (My GPUs), so they are reported here as unavailable rather than guessed.
 */
import { spawn } from 'node:child_process';
import { defaultExec } from './machine.js';

const NODE_ID = /^node_[A-Za-z0-9_-]{1,64}$/;

export async function byoEligibility(machine, { exec = defaultExec } = {}) {
  const checks = [];
  const add = (id, label, ok, detail) => checks.push({ id, label, ok, detail });

  add('os', 'Linux', machine.platform === 'linux', machine.platform === 'linux' ? 'Linux detected.' : `${machine.platform} is not supported by the BYO GPU worker.`);
  add('gpu', 'NVIDIA GPU', machine.accelerator === 'nvidia', machine.accelerator === 'nvidia' ? `${machine.gpus[0].name} detected.` : 'No NVIDIA GPU was detected (nvidia-smi unavailable).');

  let docker = false;
  let nvidiaRuntime = false;
  try {
    const out = await exec('docker', ['info', '--format', '{{json .Runtimes}}']);
    docker = true;
    nvidiaRuntime = /nvidia/i.test(out);
  } catch {
    docker = false;
  }
  add('docker', 'Docker daemon', docker, docker ? 'Docker is running.' : 'Docker is not installed or its daemon is not running.');
  add('nvidia-runtime', 'NVIDIA container runtime', nvidiaRuntime, nvidiaRuntime ? 'NVIDIA runtime is configured in Docker.' : 'Docker does not list an NVIDIA runtime.');

  let cli = false;
  try {
    // The CLI has no --version flag (it exits 1), so ask for --help, which exits 0 when the CLI is installed.
    await exec('badgr', ['--help']);
    cli = true;
  } catch {
    cli = false;
  }
  add('cli', 'Badgr CLI', cli, cli ? 'badgr is installed.' : 'Install it with: npm install -g badgr-cli');

  const hardwareOk = checks.filter((c) => c.id !== 'cli').every((c) => c.ok);
  return {
    eligible: hardwareOk && cli,
    hardwareEligible: hardwareOk,
    checks,
    registration: { available: false, reason: 'Registration and worker health are shown in My GPUs in your Badgr account.' },
    connectCommand: 'badgr node connect',
  };
}

function runCli(args, { spawnImpl = spawn, timeoutMs = 120000 } = {}) {
  return new Promise((resolve) => {
    let output = '';
    const child = spawnImpl('badgr', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const timer = setTimeout(() => {
      child.kill();
      resolve({ ok: false, output: output.slice(-2000) + '\nTimed out. Run the command in a terminal to finish.' });
    }, timeoutMs);
    const take = (d) => { output = (output + d).slice(-8000); };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, output: e.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, output: output.trim().slice(-2000) }); });
  });
}

export async function connectNode(machine, opts = {}) {
  const eligibility = await byoEligibility(machine, opts);
  if (!eligibility.eligible) return { ok: false, refused: true, output: 'This machine does not meet the BYO GPU requirements.', eligibility };
  const name = machine.hostname.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 60) || 'my-gpu';
  return runCli(['node', 'connect', '--name', name], opts);
}

export async function disconnectNode(nodeId, opts = {}) {
  if (!NODE_ID.test(String(nodeId ?? ''))) return { ok: false, refused: true, output: 'A valid node id is required (node_...).' };
  return runCli(['node', 'disconnect', nodeId], opts);
}
