import fs from 'fs';
import path from 'path';
import { CONFIG_DIR } from '../config.js';
import { ensureLoggedInReady, withReauthRetry } from '../onboarding.js';
import { downloadAndExtractArtifact } from '../artifactDownload.js';

/**
 * badgr artifacts <id> [--output <dir>]
 *
 * Generic artifact retrieval for `badgr launch`/`badgr run` output paths
 * (e.g. --artifacts playwright-report --artifacts test-results) — anything
 * captured that isn't a git patch. `badgr pull` is for code changes;
 * `badgr artifacts` is for everything else a command produced.
 */

function defaultDestDir(deploymentId) {
  return path.join(CONFIG_DIR, 'artifacts', deploymentId);
}

export function parseArtifactsArgs(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--output') { flags.output = args[++i]; continue; }
    positional.push(args[i]);
  }
  return { deploymentId: positional[0], flags };
}

export function listFilesRecursive(dir, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFilesRecursive(path.join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out.sort();
}

export async function artifactsCommand(config, args, chalk) {
  config = await ensureLoggedInReady(config, chalk);
  const { deploymentId, flags } = parseArtifactsArgs(args);
  if (!deploymentId) {
    console.error(chalk.red('\n  Usage: badgr artifacts <deployment-id> [--output <dir>]\n'));
    console.error(chalk.dim('  Example: badgr artifacts dep-abc123\n'));
    process.exitCode = 1;
    return;
  }

  const destDir = flags.output ? path.resolve(flags.output) : defaultDestDir(deploymentId);

  try {
    const refreshed = await withReauthRetry(config, chalk, cfg => downloadAndExtractArtifact(cfg, deploymentId, destDir));
    config = refreshed.config;
  } catch (err) {
    if (err.httpStatus === 404) {
      console.error(chalk.red(`\n  ✗ No artifact found for ${deploymentId}.\n`));
      console.error(chalk.dim('  This means either the run had no --artifacts paths declared, it failed before'));
      console.error(chalk.dim('  producing any of them, or it is still running. Check `badgr logs ' + deploymentId + '`.\n'));
    } else if (err.httpStatus !== undefined) {
      console.error(chalk.red(`\n  ✗ Artifact download failed: ${err.httpStatus} ${err.statusText}${err.bodyText ? ` — ${err.bodyText}` : ''}\n`));
    } else {
      console.error(chalk.red(`\n  ✗ Could not reach Badgr: ${err.message}\n`));
    }
    process.exitCode = 1;
    return;
  }

  const files = listFilesRecursive(destDir);
  console.log(chalk.green(`\n  Downloaded artifacts for ${deploymentId} → ${destDir}\n`));
  if (files.length === 0) {
    console.log(chalk.dim('  (artifact was empty)'));
  } else {
    for (const f of files) console.log(`  - ${f}`);
  }
  console.log();
}
