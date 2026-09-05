/**
 * badgr comfyui run workflow.json [--gpu RTX_4090] [--max-cost N] [--check-nodes node1,node2]
 *
 * Launches ComfyUI, health-checks /system_stats, and returns the URL.
 * The workflow file is base64-encoded into COMFYUI_WORKFLOW_B64 so the container
 * can queue it at startup.
 */
import { readFileSync, existsSync } from 'fs';
import { ensureBadgrReady } from '../onboarding.js';
import { requireApiKey } from '../config.js';
import { callApi, listDeployments } from '../api.js';
import { addDeployment, addReceipt, updateReceipt, generateReceiptId } from '../store.js';
import { normalizeTier, callWithFallback } from '../fallback.js';
import { formatCliError } from '../errors.js';
import { BLESSED_COMFY_WORKFLOWS } from '../catalog.js';
import { parseEnvFlag } from '../envFlag.js';
import { pollJobUntilTerminal, renderJobClosingBlock, stage as _stage, stageDone as _stageDone, writeBlock as _writeBlock, clearBlock as _clearBlock, renderLiveBlock as _renderLiveBlock, printFailureClass as _printFailureClass, printCapacityPreview, formatTierLabel } from '../progress.js';

const COMFYUI_IMAGE   = process.env.COMFYUI_IMAGE || 'yanwk/comfyui-boot:cu126-megapak';
const HEALTH_PATH     = '/system_stats';
const WAIT_TIMEOUT_MS = 10 * 60 * 1000; // 10 min — model downloads on first boot
const MAX_WORKFLOW_B  = 1 * 1024 * 1024; // 1 MB workflow limit

export function parseComfyuiArgs(args) {
  const flags = {};
  const positional = [];
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === 'run') { i++; continue; } // optional subcommand
    if (a === '--gpu')         { flags.gpu = args[++i]; i++; continue; }
    if (a === '--max-cost')    { flags.maxCost = parseFloat(args[++i]); i++; continue; }
    if (a === '--max-price')   { flags.maxPrice = parseFloat(args[++i]); i++; continue; }
    if (a === '--tier')        { flags.tier = args[++i]; i++; continue; }
    if (a === '--region')      { flags.region = args[++i]; i++; continue; }
    if (a === '--no-wait')     { flags.noWait = true; i++; continue; }
    if (a === '--check-nodes') { flags.checkNodes = args[++i]; i++; continue; }
    if (a === '--persistent')  { flags.persistent = true; i++; continue; }
    if (a === '--yes' || a === '-y') { flags.yes = true; i++; continue; }
    if (a === '--dry-run')     { flags.dryRun = true; i++; continue; }
    if (a === '--env') {
      const kv = args[++i]; i++;
      if (!flags.env) flags.env = [];
      flags.env.push(kv);
      continue;
    }
    positional.push(args[i++]);
  }
  return { workflow: positional[0] || null, flags };
}

// Live block while ComfyUI comes up — same generic "Checking health" stage
// line and status block as every other launch path (see serve.js's
// waitForEndpoint), so ComfyUI doesn't read as a different UX than vLLM.
async function waitForComfyUI(endpointUrl, depId, config, chalk, costCtx = {}) {
  const { costPerHour = 0, stageLine = '' } = costCtx;
  const startMs  = Date.now();
  const deadline = startMs + WAIT_TIMEOUT_MS;
  let blockLines = 0;

  while (Date.now() < deadline) {
    try {
      const dep = await callApi(`/deployments/${depId}`, {
        apiKey: config.apiKey, baseUrl: config.baseUrl, timeoutMs: 10_000,
      });
      if (['failed', 'terminated', 'error', 'stopped'].includes(dep.status)) {
        if (blockLines > 0) { _clearBlock(blockLines); blockLines = 0; }
        return {
          ready: false, timedOut: false, depFailed: true,
          failReason: dep.error || dep.status,
          failureClass: dep.failure_class ?? null,
          nextAction: dep.next_action ?? null,
        };
      }
    } catch {}

    try {
      const res = await fetch(`${endpointUrl}${HEALTH_PATH}`, { signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        if (blockLines > 0) { _clearBlock(blockLines); blockLines = 0; }
        return { ready: true, timedOut: false, depFailed: false };
      }
    } catch {}

    const elapsedSec = Math.round((Date.now() - startMs) / 1000);
    const spend = costPerHour * (elapsedSec / 3600);
    blockLines = _writeBlock(blockLines, _renderLiveBlock(chalk, {
      stageLine, elapsedSec, statusWord: 'starting', spend, id: depId,
    }));
    await new Promise(r => setTimeout(r, 8000));
  }

  return { ready: false, timedOut: true, depFailed: false };
}

async function validateComfyNodes(endpointUrl, nodeList, chalk) {
  const nodes = nodeList.split(',').map(n => n.trim()).filter(Boolean);
  if (!nodes.length) return;
  const objectInfoUrl = endpointUrl.replace(/\/v1\/?$/, '') + '/object_info';
  console.log(chalk.dim(`\n  Checking custom nodes via ${objectInfoUrl}…`));
  try {
    const res = await fetch(objectInfoUrl, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) { console.log(chalk.yellow(`  ⚠ Could not verify nodes (HTTP ${res.status})`)); return; }
    const available = await res.json();
    const found   = nodes.filter(n => Object.prototype.hasOwnProperty.call(available, n));
    const missing = nodes.filter(n => !Object.prototype.hasOwnProperty.call(available, n));
    if (found.length)   console.log(chalk.green(`  ✓ Nodes confirmed: ${found.join(', ')}`));
    if (missing.length) {
      console.log(chalk.yellow(`  ⚠ Nodes not found: ${missing.join(', ')}`));
      console.log(chalk.dim('    These may not be installed in this image.'));
    }
  } catch (err) {
    console.log(chalk.yellow(`  ⚠ Node check failed: ${err.message}`));
  }
}

// ---------------------------------------------------------------------------
// badgr comfyui batch — productized batch via POST /v1/jobs comfy.batch
// ---------------------------------------------------------------------------

export function parseComfyBatchArgs(args) {
  const flags = {};
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === '--workflow')    { flags.workflow = args[++i]; i++; continue; }
    if (a === '--prompts')     { flags.prompts = args[++i]; i++; continue; }
    if (a === '--prompt')      { if (!flags.inlinePrompts) flags.inlinePrompts = []; flags.inlinePrompts.push(args[++i]); i++; continue; }
    if (a === '--max-cost')    { flags.maxCost = parseFloat(args[++i]); i++; continue; }
    if (a === '--max-runtime') { flags.maxRuntime = parseFloat(args[++i]); i++; continue; }
    if (a === '--tier')        { flags.tier = args[++i]; i++; continue; }
    if (a === '--gpu-type')    { flags.gpuType = args[++i]; i++; continue; }
    if (a === '--dry-run')     { flags.dryRun = true; i++; continue; }
    i++;
  }
  return flags;
}

export async function comfyBatchCommand(config, args, chalk) {
  const { readFileSync, existsSync } = await import('fs');
  const { callApi } = await import('../api.js');
  const { addReceipt, generateReceiptId } = await import('../store.js');
  const flags = parseComfyBatchArgs(args);

  if (!flags.workflow) {
    console.error(chalk.red('\n  Usage: badgr comfyui batch --workflow sdxl-basic --prompts prompts.txt --max-cost 10\n'));
    console.error(chalk.dim('  Runs a batch of prompts through a blessed ComfyUI workflow and returns image URLs.\n'));
    console.error(chalk.dim(`  Blessed workflows: ${Object.keys(BLESSED_COMFY_WORKFLOWS).join(', ')}\n`));
    process.exitCode = 1;
    return;
  }

  if (!flags.maxCost && !flags.dryRun) {
    console.error(chalk.red('\n  ✗ --max-cost is required.\n'));
    process.exitCode = 1;
    return;
  }

  // Collect prompts from file or --prompt flags
  let prompts = flags.inlinePrompts || [];
  if (flags.prompts) {
    if (!existsSync(flags.prompts)) {
      console.error(chalk.red(`\n  ✗ Prompts file not found: ${flags.prompts}\n`));
      process.exitCode = 1;
      return;
    }
    const lines = readFileSync(flags.prompts, 'utf8')
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean);
    prompts = prompts.concat(lines);
  }

  if (flags.dryRun) {
    const workflowSpec = BLESSED_COMFY_WORKFLOWS[flags.workflow];
    const resolvedGpu = flags.gpuType || workflowSpec?.gpu_type;
    console.log(chalk.bold('\n⚡ Dry run — no GPU will be provisioned\n'));
    console.log(`  ${chalk.bold('Workflow:')}     ${flags.workflow}${workflowSpec ? '' : chalk.yellow(' (unknown — server will reject this)')}`);
    if (workflowSpec) {
      console.log(`  ${chalk.bold('GPU:')}          ${resolvedGpu}`);
      console.log(`  ${chalk.dim(workflowSpec.description)}`);
    }
    console.log(`  ${chalk.bold('Prompts:')}      ${prompts.length}${prompts.length > 20 ? chalk.yellow(' (exceeds the 20-prompt limit — server will reject this)') : ''}`);
    console.log(`  ${chalk.bold('Tier:')}         ${formatTierLabel(normalizeTier(flags.tier))}`);
    if (flags.maxCost)    console.log(`  ${chalk.bold('Max cost:')}     $${flags.maxCost}`);
    console.log(`  ${chalk.bold('Max runtime:')}  ${flags.maxRuntime ?? 60}min`);
    console.log();
    if (resolvedGpu) await printCapacityPreview(chalk, config, { gpu: resolvedGpu });
    console.log(chalk.dim('  Remove --dry-run to submit.\n'));
    return;
  }

  config = await ensureBadgrReady(config, chalk);

  if (prompts.length === 0) {
    console.error(chalk.red('\n  ✗ No prompts provided. Use --prompts file.txt or --prompt "text"\n'));
    process.exitCode = 1;
    return;
  }

  if (prompts.length > 20) {
    console.error(chalk.red(`\n  ✗ Max 20 prompts per batch (got ${prompts.length})\n`));
    process.exitCode = 1;
    return;
  }

  const input = { workflow_id: flags.workflow, prompts };
  if (flags.gpuType) input.gpu_type = flags.gpuType;

  const rcptId = generateReceiptId();
  const maxRuntime = flags.maxRuntime ?? 60;

  console.log(chalk.bold('\n⚡ Starting ComfyUI batch\n'));
  console.log(`  ${chalk.bold('Workflow:')}   ${flags.workflow}`);
  console.log(`  ${chalk.bold('Prompts:')}    ${prompts.length}`);
  console.log(`  ${chalk.bold('Max cost:')}   $${flags.maxCost}`);
  console.log(`  ${chalk.bold('Max runtime:')} ${maxRuntime} min\n`);

  let job;
  try {
    job = await callApi('/jobs', {
      method: 'POST',
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      body: {
        type: 'comfy.batch',
        input,
        policy: { max_cost: flags.maxCost, max_runtime_minutes: maxRuntime, tier: flags.tier },
      },
    });
  } catch (err) {
    console.error(chalk.red(`\n  ✗ Failed to submit job: ${err.message}\n`));
    process.exitCode = 1;
    return;
  }

  addReceipt({ id: rcptId, type: 'comfy.batch', job_id: job.job_id, started_at: Date.now() });
  console.log(`  ${chalk.bold('Job ID:')}  ${job.job_id}`);
  console.log(`  ${chalk.bold('Receipt:')} ${chalk.dim(rcptId)}`);
  console.log(chalk.dim('\n  Polling for completion…\n'));

  const maxMs = maxRuntime * 60 * 1000;
  const { outcome, detail } = await pollJobUntilTerminal(callApi, config, job.job_id, { chalk, maxMs });

  if (outcome === 'polling_failed') {
    console.error(chalk.red(`\n\n  ✗ Lost contact with Badgr — could not confirm job status.\n`));
    console.error(chalk.dim(`    badgr status\n    badgr logs ${job.job_id}\n`));
    process.exitCode = 1;
    return;
  }
  if (outcome === 'timed_out') {
    console.error(chalk.yellow('\n\n  Batch still running — detached. Check status:\n'));
    console.error(chalk.dim(`    badgr status\n`));
    return;
  }

  if (outcome === 'completed') {
    const out = detail.output || {};
    if (out.image_urls && out.image_urls.length > 0) {
      console.log(`\n  ${chalk.bold(`Images (${out.image_urls.length}):`)}`);
      out.image_urls.forEach((url, i) => console.log(`    ${i + 1}. ${url}`));
    }
  }
  console.log(renderJobClosingBlock(chalk, detail, rcptId));
  if (outcome === 'failed') process.exitCode = 1;
}

export async function comfyuiCommand(config, args, chalk) {
  // Route subcommands
  const sub = args[0];
  if (sub === 'batch') return comfyBatchCommand(config, args.slice(1), chalk);

  const { workflow, flags } = parseComfyuiArgs(args);

  if (!workflow) {
    console.error(chalk.red('\n  Usage: badgr comfyui run workflow.json\n'));
    console.error(chalk.dim('  Batch mode: badgr comfyui batch --workflow sdxl-basic --prompts prompts.txt --max-cost 10\n'));
    console.error(chalk.dim('  Launches ComfyUI, queues your workflow, and returns the URL.\n'));
    process.exitCode = 1;
    return;
  }

  // A dry run previews the plan only and never provisions or spends anything,
  // so it doesn't need the interactive browser login — just a stored key.
  if (flags.dryRun) {
    requireApiKey(config);
  } else {
    config = await ensureBadgrReady(config, chalk);
  }

  if (!flags.maxCost && !flags.persistent && !flags.dryRun) {
    console.error(chalk.red('\n  ✗ ComfyUI endpoints bill continuously. Specify a spending limit:\n'));
    console.error(chalk.dim('    --max-cost 5           auto-stop when $5 is reached'));
    console.error(chalk.dim('    --persistent           run until you stop it manually\n'));
    console.error(chalk.dim('  Example:'));
    console.error(chalk.dim(`    badgr comfyui run ${workflow} --max-cost 10\n`));
    process.exitCode = 1;
    return;
  }

  if (!existsSync(workflow)) {
    console.error(chalk.red(`\n  ✗ Workflow file not found: ${workflow}\n`));
    process.exitCode = 1;
    return;
  }

  let workflowRaw;
  let workflowJson;
  try {
    workflowRaw  = readFileSync(workflow, 'utf8');
    workflowJson = JSON.parse(workflowRaw);
  } catch (err) {
    console.error(chalk.red(`\n  ✗ Could not read ${workflow}: ${err.message}\n`));
    process.exitCode = 1;
    return;
  }

  if (Buffer.byteLength(workflowRaw) > MAX_WORKFLOW_B) {
    console.error(chalk.red(`\n  ✗ Workflow file exceeds 1 MB (${(Buffer.byteLength(workflowRaw) / 1024).toFixed(0)} KB).\n`));
    console.error(chalk.dim('  Split your workflow into smaller segments.\n'));
    process.exitCode = 1;
    return;
  }

  const nodeCount   = Object.keys(workflowJson).length;
  const workflowB64 = Buffer.from(workflowRaw).toString('base64');

  const gpu           = flags.gpu ? flags.gpu.toUpperCase().replace('-', '_') : 'AUTO';
  const effectiveTier = normalizeTier(flags.tier);
  const envObj        = { ...parseEnvFlag(flags.env), COMFYUI_WORKFLOW_B64: workflowB64 };

  const STAGE_TOTAL = 4;
  let stageN = 1;

  console.log(chalk.bold(flags.dryRun
    ? '\n⚡ Dry run — no GPU will be provisioned — ComfyUI\n'
    : '\n⚡ Running ComfyUI\n'));
  console.log(`  ${chalk.bold('Workflow:')} ${workflow} (${nodeCount} nodes)`);
  console.log(`  ${chalk.bold('Image:')}    ${COMFYUI_IMAGE}`);
  console.log(`  ${chalk.bold('GPU:')}      ${gpu === 'AUTO' ? chalk.dim('auto (16+ GB VRAM)') : gpu}`);
  if (flags.env?.length) console.log(`  ${chalk.bold('Env:')}      ${flags.env.join(', ')}`);
  if (flags.dryRun) console.log(`  ${chalk.bold('Tier:')}     ${formatTierLabel(effectiveTier)}`);
  if (flags.maxCost) {
    console.log(`  ${chalk.bold('Max cost:')} $${flags.maxCost.toFixed(2)} (auto-stop)`);
  } else if (flags.dryRun) {
    console.log(`  ${chalk.bold('Max cost:')} ${chalk.dim('none')}`);
  } else {
    console.log(chalk.yellow('  ⚠  Persistent — billing until: badgr down <id>'));
  }
  console.log();

  if (flags.dryRun) {
    await printCapacityPreview(chalk, config, { gpu, region: flags.region?.toUpperCase(), maxPrice: flags.maxPrice });
    console.log(chalk.dim('  Remove --dry-run to provision.\n'));
    return;
  }

  // Duplicate check
  if (config.apiKey) {
    try {
      const existing = await listDeployments(config);
      const ACTIVE = new Set(['running', 'provisioning', 'starting', 'queued']);
      const dup = (existing.deployments ?? []).find(d =>
        ACTIVE.has(d.status) && d.workload_type === 'endpoint' && d.image === COMFYUI_IMAGE
      );
      if (dup && !flags.yes) {
        console.log(chalk.yellow('\n  ⚠ ComfyUI is already running:\n'));
        console.log(`    ${chalk.cyan(dup.deployment_id)}  $${(dup.cost_per_hour || 0).toFixed(2)}/hr`);
        if (dup.endpoint_url) console.log(`    URL: ${chalk.cyan(dup.endpoint_url)}`);
        console.log();
        console.log(chalk.dim('    Reuse:       Use the URL above'));
        console.log(chalk.dim(`    Stop first:  badgr down ${dup.deployment_id}`));
        console.log(chalk.dim('    Launch new:  add --yes to this command\n'));
        process.exitCode = 1;
        return;
      }
    } catch {}
  }

  function buildBody(tierOverride) {
    return {
      image:              COMFYUI_IMAGE,
      gpu,
      gpu_count:          1,
      ...(flags.region ? { region: flags.region.toUpperCase() } : {}),
      max_price_per_hour: flags.maxPrice,
      tier:               tierOverride || effectiveTier,
      env:                envObj,
      ...(flags.maxCost ? { max_cost_usd: flags.maxCost } : {}),
    };
  }

  let dep;
  try {
    dep = await callWithFallback(
      '/serve',
      { apiKey: config.apiKey, baseUrl: config.baseUrl },
      (tierOverride) => buildBody(tierOverride),
      effectiveTier,
      chalk,
      { thing: 'ComfyUI endpoint', cmd: 'badgr comfyui run' },
    );
  } catch (err) {
    if (err.isPaymentRequired) { console.error(chalk.yellow(err.message)); process.exitCode = 1; return; }
    console.error(err.message);
    process.exitCode = 1;
    return;
  }

  addDeployment({
    id:            dep.deployment_id,
    type:          'endpoint',
    gpu:           dep.gpu_type,
    count:         dep.gpu_count,
    status:        dep.status,
    endpointUrl:   dep.endpoint_url || dep.openai_base_url,
    receiptId:     dep.receipt_id,
    createdAt:     new Date().toISOString(),
    costPerHour:   dep.cost_per_hour || 0,
    providerRoute: dep.provider ?? null,
    tier:          dep.tier ?? null,
  });

  const rcptId = dep.receipt_id || generateReceiptId();
  addReceipt({
    receiptId:     rcptId,
    action:        'badgr comfyui run',
    deploymentId:  dep.deployment_id,
    gpu:           dep.gpu_type,
    providerRoute: dep.provider ?? null,
    tier:          dep.tier ?? null,
    status:        dep.status,
    createdAt:     new Date().toISOString(),
  });

  console.log(chalk.dim(_stageDone(stageN, STAGE_TOTAL, 'Finding a working route...')));
  stageN++;
  console.log(chalk.dim(_stageDone(stageN, STAGE_TOTAL, 'Starting runtime...')));
  stageN++;

  const endpointUrl = dep.endpoint_url || dep.openai_base_url;
  if (!endpointUrl) {
    console.error(chalk.red(`\n  ✗ No endpoint URL returned. Run: badgr status ${dep.deployment_id}\n`));
    updateReceipt(rcptId, { status: 'no_endpoint_url' });
    process.exitCode = 1;
    return;
  }

  const healthStageN = stageN;
  const readyStageN  = stageN + 1;

  let endpointReady = false;
  if (flags.noWait) {
    console.log(chalk.dim(_stage(healthStageN, STAGE_TOTAL, 'Checking health...')) + chalk.yellow('  (skipped — --no-wait)'));
  } else {
    const stageLine = _stage(healthStageN, STAGE_TOTAL, 'Checking health...');
    const result = await waitForComfyUI(endpointUrl, dep.deployment_id, config, chalk, {
      costPerHour: dep.cost_per_hour || 0, stageLine,
    });

    if (result.depFailed) {
      console.error(formatCliError('HEALTH_CHECK_DEPLOY_FAILED', {
        deploymentId: dep.deployment_id,
        failReason:   result.failReason,
      }, chalk));
      _printFailureClass(chalk, { failure_class: result.failureClass, next_action: result.nextAction });
      updateReceipt(rcptId, { status: 'failed', failReason: result.failReason });
      process.exitCode = 1;
      return;
    }

    endpointReady = result.ready;
    if (endpointReady) {
      console.log(chalk.dim(_stage(healthStageN, STAGE_TOTAL, 'Checking health...')));
      console.log(chalk.green(_stage(readyStageN, STAGE_TOTAL, 'Ready')));
    } else {
      updateReceipt(rcptId, { status: 'health_check_timeout' });
    }
  }

  if (flags.checkNodes && endpointReady) {
    await validateComfyNodes(endpointUrl, flags.checkNodes, chalk);
  }

  updateReceipt(rcptId, {
    status:    endpointReady ? 'ready' : 'starting',
    endpointUrl,
    updatedAt: new Date().toISOString(),
  });

  if (endpointReady) {
    console.log(chalk.green('\n  ✓ ComfyUI ready\n'));
  } else {
    console.log(chalk.yellow('\n  ⏳ ComfyUI still starting.\n'));
    console.log(`  ${chalk.bold('Continue watching:')}  ${chalk.dim(`badgr logs ${dep.deployment_id}`)}`);
    console.log(`  ${chalk.bold('Stop billing now:')}   ${chalk.dim(`badgr down ${dep.deployment_id}`)}`);
    console.log();
  }

  console.log(`  ${chalk.bold('URL:')}          ${chalk.cyan(endpointUrl)}`);
  if (flags.maxCost)  console.log(`  ${chalk.bold('Max cost:')}     $${flags.maxCost.toFixed(2)}`);
  console.log(`  ${chalk.bold('Receipt:')}      ${chalk.dim(rcptId)}`);
  console.log(`  ${chalk.bold('Logs:')}         ${chalk.dim(`badgr logs ${dep.deployment_id}`)}`);
  console.log(`  ${chalk.bold('Stop billing:')} ${chalk.cyan(`badgr down ${dep.deployment_id}`)}`);
  console.log();
  console.log(chalk.dim('  Billing continues until you run: ') + chalk.cyan(`badgr down ${dep.deployment_id}`));
}
