import { toCustomRunJob } from './contract.js';
import { waitForRun } from './runtime.js';

/** Adapter proof #1 for agent-toolkit's interchangeable backend interface. */
export async function runAgentToolkitLoop(client, options) {
  const {
    repository, ref, loopName, maxCost, maxRuntimeMinutes,
    githubToken, llmEnv = {}, resource = 'cpu', wait = true, onLogs,
  } = options;
  if (!loopName || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(loopName)) {
    throw new Error('loopName must be a valid agent-toolkit loop name');
  }
  const request = toCustomRunJob({
    source: repository,
    ref,
    command: ['agent-toolkit', 'loop', 'run', loopName],
    maxCost,
    maxRuntimeMinutes,
    resource,
    name: `agent-toolkit loop ${loopName}`,
    env: {
      ...(githubToken ? { GITHUB_TOKEN: githubToken, BADGR_GITHUB_TOKEN: githubToken } : {}),
      ...llmEnv,
    },
  });
  const created = await client.submit(request);
  if (!wait) return { id: created.deployment_id, status: 'submitted', request };
  const result = await waitForRun(client, created.deployment_id, { onLogs });
  return { id: created.deployment_id, status: result.status, result, request };
}
