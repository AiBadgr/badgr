import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { ensureLoggedInReady, withReauthRetry } from '../onboarding.js';
import { downloadAndExtractArtifact } from '../artifactDownload.js';

function runGit(args, options = {}) {
  return spawnSync('git', args, { encoding: 'utf8', ...options });
}

export function parsePullArgs(args) {
  const flags = { branch: false, diffOnly: false, yes: false };
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--branch') { flags.branch = true; continue; }
    if (a === '--diff-only') { flags.diffOnly = true; continue; }
    if (a === '--yes' || a === '-y') { flags.yes = true; continue; }
    positional.push(a);
  }
  return { deploymentId: positional[0], flags };
}

export function changedFilesFromPatch(patchText) {
  const files = new Set();
  for (const line of patchText.split('\n')) {
    if (line.startsWith('+++ b/')) files.add(line.slice('+++ b/'.length));
    if (line.startsWith('--- a/')) files.add(line.slice('--- a/'.length));
  }
  files.delete('/dev/null');
  return [...files].sort();
}

export function localChangedFiles(git = runGit) {
  const res = git(['status', '--porcelain']);
  if (res.status !== 0) throw new Error(res.stderr || 'git status failed');
  // Porcelain lines are a fixed-width "XY " status prefix (2 status chars,
  // often a literal space, + 1 separator space) followed by the path —
  // trim()ing the line first eats that leading status space and shifts the
  // slice(3), corrupting the filename. Only strip a trailing \r/\n.
  return res.stdout
    .split('\n')
    .map(l => l.replace(/\r$/, ''))
    .filter(l => l.length > 0)
    .map(l => l.slice(3).split(' -> ').pop())
    .filter(Boolean)
    .sort();
}

export function intersectFiles(a, b) {
  const right = new Set(b);
  return a.filter(x => right.has(x));
}

function findPatchFile(dir) {
  const candidates = [];
  function walk(p) {
    for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
      const full = path.join(p, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.patch')) candidates.push(full);
    }
  }
  walk(dir);
  return candidates.find(p => path.basename(p) === 'badgr-agent.patch') || candidates[0] || null;
}

export async function pullCommand(config, args, chalk) {
  config = await ensureLoggedInReady(config, chalk);
  const { deploymentId, flags } = parsePullArgs(args);
  if (!deploymentId) {
    console.error(chalk.red('\n  Usage: badgr pull <deployment-id> [--diff-only|--branch|--yes]\n'));
    process.exitCode = 1;
    return;
  }

  const inside = runGit(['rev-parse', '--is-inside-work-tree']);
  if (inside.status !== 0 || inside.stdout.trim() !== 'true') {
    console.error(chalk.red('\n  ✗ badgr pull must be run inside a git worktree.\n'));
    process.exitCode = 1;
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `badgr-pull-${deploymentId}-`));
  try {
    const refreshed = await withReauthRetry(config, chalk, cfg => downloadAndExtractArtifact(cfg, deploymentId, tmp));
    config = refreshed.config;
    const patchFile = findPatchFile(tmp);
    if (!patchFile) {
      // Not every run changes code — a test/eval command with --artifacts
      // paths (or no output capture at all) has nothing for `pull` to apply.
      console.log(chalk.dim(`\n  No code-patch artifact for ${deploymentId} — nothing to apply.`));
      console.log(chalk.dim('  This is normal for a run that only produced logs or --artifacts output (test reports, screenshots, etc).'));
      console.log(chalk.dim(`  Run \`badgr artifacts ${deploymentId}\` to download any non-patch output instead.\n`));
      return;
    }
    const patch = fs.readFileSync(patchFile, 'utf8');
    const cloudFiles = changedFilesFromPatch(patch);
    const localFiles = localChangedFiles();
    const conflicts = intersectFiles(cloudFiles, localFiles);

    if (flags.diffOnly) {
      process.stdout.write(patch);
      return;
    }

    if (conflicts.length > 0 && !flags.branch) {
      console.error(chalk.yellow(`\n  Cloud changes touch ${cloudFiles.length} file(s); ${conflicts.length} conflict with local edits.`));
      for (const f of conflicts) console.error(chalk.yellow(`  - ${f}`));
      console.error(chalk.dim('\n  No files were changed. Re-run with --branch to apply on a new local branch, or --diff-only to inspect.\n'));
      process.exitCode = 1;
      return;
    }

    if (flags.branch) {
      const branch = `badgr/${deploymentId}`;
      const checkout = runGit(['checkout', '-b', branch]);
      if (checkout.status !== 0) throw new Error(checkout.stderr || `could not create branch ${branch}`);
      console.log(chalk.dim(`  Created branch ${branch}`));
    }

    const check = runGit(['apply', '--check', patchFile]);
    if (check.status !== 0) throw new Error(check.stderr || 'patch does not apply cleanly');
    const apply = runGit(['apply', patchFile]);
    if (apply.status !== 0) throw new Error(apply.stderr || 'patch apply failed');

    console.log(chalk.green(`\n  Applied cloud changes from ${deploymentId}.`));
    console.log(`  Files changed: ${cloudFiles.length}`);
    for (const f of cloudFiles) console.log(`  - ${f}`);
    console.log();
  } catch (err) {
    console.error(chalk.red(`\n  ✗ Could not pull ${deploymentId}: ${err.message}\n`));
    process.exitCode = 1;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
