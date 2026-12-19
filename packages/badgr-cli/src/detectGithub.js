/**
 * Workload detection for a public GitHub repo source — the GitHub-URL
 * counterpart to detect.js's local-path detectWorkload(). Mirrors its
 * entry-point/workload-type heuristics as closely as possible given that
 * the repo isn't on disk: one directory listing (GitHub's contents API)
 * plus the raw text of whichever entrypoint/Dockerfile candidates that
 * listing actually contains, never a full clone or a deep recursive walk.
 *
 * Best-effort by design: a network failure, rate limit, or private repo
 * without credentials degrades to { confidence: 'low', command: null } —
 * callers already require --cmd whenever confidence is low, exactly like
 * a local path Badgr can't confidently read.
 */
import { ENTRYPOINT_CANDIDATES, classifyWorkload } from './detect.js';

const REQUIREMENTS_FILES = [
  'requirements.txt', 'pyproject.toml', 'environment.yml', 'environment.yaml',
  'Pipfile', 'package.json', 'setup.py', 'poetry.lock',
];

const GITHUB_URL_RE = /^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/#?]+?)(?:\.git)?(?:[/?#].*)?$/i;

export function parseGitHubUrl(url) {
  const m = GITHUB_URL_RE.exec(url || '');
  if (!m) return null;
  return { owner: m[1], repo: m[2] };
}

// Bounded so a slow/unreachable GitHub never hangs `badgr run` — a timeout
// or any other failure just degrades to low-confidence detection, same as
// an unrecognizable local project.
const GITHUB_FETCH_TIMEOUT_MS = 5000;

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  return res.json();
}

async function fetchRawText(owner, repo, filePath) {
  try {
    const res = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${filePath}`, {
      signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return '';
    return await res.text();
  } catch {
    return '';
  }
}

/**
 * Detects the shape of a GPU workload from a public GitHub repo's top-level
 * file listing, without cloning it. Returns the same report shape as
 * detect.js's detectWorkload() (rootDir replaced by the repo URL), so
 * run.js's existing confidence/report-rendering logic works unchanged for
 * either source.
 */
export async function detectWorkloadFromGitHub(repoUrl) {
  const parsed = parseGitHubUrl(repoUrl);
  const empty = {
    rootDir: repoUrl,
    workloadType: 'custom',
    confidence: 'low',
    command: null,
    image: undefined,
    dockerfile: null,
    requirements: [],
    models: [],
    inputs: [],
    outputs: [],
    checkpoints: [],
    ports: [],
    healthPath: null,
    vram: '16+ GB',
    runtimeEstimateMinutes: 30,
    cacheableAssets: [],
    signals: [],
  };
  if (!parsed) return { ...empty, error: 'not a recognizable GitHub URL' };

  let topLevel;
  try {
    topLevel = await fetchJson(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}/contents`);
  } catch {
    topLevel = null;
  }
  if (!Array.isArray(topLevel)) {
    return { ...empty, error: 'could not list repo contents (private repo, rate limit, or network error)' };
  }

  const topNames = topLevel.filter(e => e.type === 'file').map(e => e.name);
  const hasDockerfile = topNames.includes('Dockerfile');
  const requirements = REQUIREMENTS_FILES.filter(name => topNames.includes(name));
  const workflowJsonName = topNames.find(n => /workflow.*\.json$/i.test(n)) || null;

  let entry = null;
  for (const candidate of ENTRYPOINT_CANDIDATES) {
    if (topNames.includes(candidate)) { entry = { file: candidate, confidenceBoost: 2 }; break; }
  }
  if (!entry) {
    const topScripts = topNames.filter(f => /\.(py|js)$/.test(f));
    if (topScripts.length === 1) entry = { file: topScripts[0], confidenceBoost: 1 };
  }

  const [entrypointText, dockerfileText] = await Promise.all([
    entry ? fetchRawText(parsed.owner, parsed.repo, entry.file) : Promise.resolve(''),
    hasDockerfile ? fetchRawText(parsed.owner, parsed.repo, 'Dockerfile') : Promise.resolve(''),
  ]);
  const combinedText = entrypointText + '\n' + dockerfileText;

  const hasServeSignal = /(uvicorn|fastapi|flask|app\.run\(|vllm\s+serve|VLLM|litserve|gradio|\.listen\()/i.test(combinedText);
  const hasHandlerSignal = /(runpod\.serverless\.start|def\s+handler\s*\(|exports\.handler\s*=)/i.test(combinedText);
  const hasTrainSignal = /(\.backward\(\)|optimizer\.step\(|Trainer\(|axolotl|lora|qlora|peft|accelerate|kohya)/i.test(combinedText) ||
    (entry && /train|finetune/i.test(entry.file));
  const ports = [];
  for (const m of combinedText.matchAll(/\bEXPOSE\s+(\d{2,5})/gi)) ports.push(Number(m[1]));
  for (const m of combinedText.matchAll(/--port[= ](\d{2,5})/g)) ports.push(Number(m[1]));

  const { type: workloadType, score, signals } = classifyWorkload({
    entrypointText: combinedText,
    hasWorkflowJson: Boolean(workflowJsonName),
    hasDockerfile,
    hasTrainSignal,
    hasServeSignal,
    hasHandlerSignal,
    ports,
  });

  let command = null;
  if (entry) {
    if (/\.py$/.test(entry.file)) command = `python ${entry.file}`;
    else if (/\.js$/.test(entry.file)) command = `node ${entry.file}`;
  } else if (workflowJsonName) {
    command = `python main.py --workflow ${workflowJsonName}`;
  }

  const confidenceScore = score + (entry ? entry.confidenceBoost : 0) + (requirements.length > 0 ? 1 : 0);
  let confidence = 'low';
  if (confidenceScore >= 4) confidence = 'high';
  else if (confidenceScore >= 2) confidence = 'medium';

  if (entry) signals.push(`entry point: ${entry.file}`);
  if (requirements.length) signals.push(`dependency manifest: ${requirements.join(', ')}`);
  if (!entry && !workflowJsonName) signals.push('no recognizable entry point — command must be supplied');

  return {
    rootDir: repoUrl,
    workloadType,
    confidence,
    command,
    image: hasDockerfile ? null : undefined,
    dockerfile: hasDockerfile ? 'Dockerfile' : null,
    requirements,
    models: [],
    inputs: [],
    outputs: [],
    checkpoints: [],
    ports,
    healthPath: hasHandlerSignal ? null : (hasServeSignal ? '/health' : null),
    vram: '16+ GB',
    runtimeEstimateMinutes: workloadType === 'endpoint' ? null : 30,
    cacheableAssets: requirements,
    signals,
  };
}
