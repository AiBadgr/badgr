import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';

/**
 * Evidence-based acceptance/"done" command inference for `badgr launch`
 * (spec §29-30). Reads only files the target repo itself declares
 * (AGENTS.md/README/package manifests/lockfiles/Dockerfiles/CI config/test
 * scripts) — never guesses an arbitrary shell command beyond what one of
 * these sources actually states. Returns `{ command, source }` describing
 * exactly which file justified the command, or null when no evidence is
 * strong enough to act on (the caller must then ask for --check rather
 * than fabricate one — never accept "the agent says it's done").
 */

function readJsonSafe(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

function readTextSafe(path) {
  try { return readFileSync(path, 'utf8'); } catch { return null; }
}

// A package.json's default placeholder test script — never real evidence.
const _NPM_PLACEHOLDER_TEST = /^echo\s+["']?error:?\s*no test specified["']?\s*&&\s*exit\s*1/i;

function fromPackageJson(repoDir) {
  const pkgPath = join(repoDir, 'package.json');
  if (!existsSync(pkgPath)) return null;
  const pkg = readJsonSafe(pkgPath);
  const testScript = pkg?.scripts?.test;
  if (testScript && !_NPM_PLACEHOLDER_TEST.test(testScript.trim())) {
    const pm = existsSync(join(repoDir, 'pnpm-lock.yaml')) ? 'pnpm'
      : existsSync(join(repoDir, 'yarn.lock')) ? 'yarn'
      : 'npm';
    return { command: `${pm} test`, source: `package.json scripts.test ("${testScript}")` };
  }
  return null;
}

function fromPython(repoDir) {
  const hasPytestIni = existsSync(join(repoDir, 'pytest.ini'));
  const hasSetupCfgPytest = (() => {
    const txt = readTextSafe(join(repoDir, 'setup.cfg'));
    return !!txt && /\[tool:pytest\]/.test(txt);
  })();
  const pyproject = readTextSafe(join(repoDir, 'pyproject.toml'));
  const hasPyprojectPytest = !!pyproject && /\[tool\.pytest\.ini_options\]/.test(pyproject);
  const hasTestsDir = ['tests', 'test'].some(d => existsSync(join(repoDir, d)));
  if (hasPytestIni) return { command: 'pytest', source: 'pytest.ini' };
  if (hasSetupCfgPytest) return { command: 'pytest', source: 'setup.cfg [tool:pytest]' };
  if (hasPyprojectPytest) return { command: 'pytest', source: 'pyproject.toml [tool.pytest.ini_options]' };
  if (hasTestsDir && existsSync(join(repoDir, 'requirements.txt'))) {
    const req = readTextSafe(join(repoDir, 'requirements.txt')) || '';
    if (/\bpytest\b/i.test(req)) return { command: 'pytest', source: 'requirements.txt (pytest) + tests/ directory' };
  }
  return null;
}

function fromMakefile(repoDir) {
  const path = ['Makefile', 'makefile'].map(f => join(repoDir, f)).find(existsSync);
  if (!path) return null;
  const txt = readTextSafe(path);
  if (!txt) return null;
  if (/^test:/m.test(txt)) return { command: 'make test', source: `${path.split('/').pop()} test: target` };
  return null;
}

// Recognizes a real test-invocation line inside a GitHub Actions `run:` step
// — never a full YAML parse, just the same evidence a human would read.
const _CI_TEST_RUN_LINE = /^\s*run:\s*(.+(?:pytest|npm\s+test|yarn\s+test|pnpm\s+test|go\s+test|cargo\s+test|make\s+test)[^\n]*)$/im;

function fromCiConfig(repoDir) {
  const workflowsDir = join(repoDir, '.github', 'workflows');
  if (!existsSync(workflowsDir)) return null;
  let files = [];
  try { files = readdirSync(workflowsDir).filter(f => f.endsWith('.yml') || f.endsWith('.yaml')); } catch { return null; }
  for (const file of files) {
    const txt = readTextSafe(join(workflowsDir, file));
    if (!txt) continue;
    const match = txt.match(_CI_TEST_RUN_LINE);
    if (match) {
      return { command: match[1].trim(), source: `.github/workflows/${file} (run: step)` };
    }
  }
  return null;
}

// Order matters: language-specific manifests/config are the strongest,
// most current-state evidence (spec §13's "current-state evidence beats
// keyword confidence"); CI config is checked last since it can be stale or
// reference a partial matrix, not necessarily the full local acceptance bar.
const _INFERENCE_ORDER = [fromPackageJson, fromPython, fromMakefile, fromCiConfig];

export function inferAcceptanceCommand(repoDir) {
  if (!repoDir || !existsSync(repoDir)) return null;
  for (const infer of _INFERENCE_ORDER) {
    const result = infer(repoDir);
    if (result) return result;
  }
  return null;
}

/** AGENTS.md/README repo-setup context (runtime/setup hints), surfaced to
 * the agent as extra instruction context — never itself the acceptance
 * command, since prose can't be mechanically verified the way a declared
 * script/CI step can. Best-effort, truncated to keep the task prompt sane. */
export function readRepoSetupNotes(repoDir, maxChars = 2000) {
  for (const name of ['AGENTS.md', 'CLAUDE.md', 'README.md']) {
    const txt = readTextSafe(join(repoDir, name));
    if (txt) return { text: txt.slice(0, maxChars), source: name };
  }
  return null;
}
