// The server refuses a second Serve with the same launch spec (409 DUPLICATE_SERVE) unless the request carries
// allow_duplicate (`--yes`). This is the one place the CLI explains that, shared by serve.js and comfyui.js.
export function isDuplicateServe(err) {
  return err?.httpStatus === 409 && err?.errorData?.code === 'DUPLICATE_SERVE';
}

export function printDuplicateServe(err, chalk) {
  const d = err.errorData || {};
  console.log(chalk.yellow('\n  ⚠ This workload is already running:\n'));
  console.log(`    ${chalk.cyan(d.deployment_id || '')}  ${d.status || ''}`);
  if (d.endpoint_url) console.log(`    URL: ${chalk.cyan(d.endpoint_url)}`);
  console.log();
  console.log(chalk.dim('    Reuse:       Use the URL above'));
  if (d.deployment_id) console.log(chalk.dim(`    Stop first:  badgr down ${d.deployment_id}`));
  console.log(chalk.dim('    Launch new:  add --yes to this command\n'));
}
