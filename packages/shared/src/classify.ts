// Detects what kind of thing a user pasted -- an existing case link, a
// GitHub issue URL, a GitHub repo URL, a bare Docker image reference, or
// free-form text/conversation -- from the shape of the string alone, no
// network call. Shared so `badgr diagnose` (packages/badgr-cli) and the
// `/run-issue` web page classify identically instead of drifting apart:
// a customer should never get a different result from pasting the same
// input into the CLI vs. the browser. This module has no Node built-in
// imports (unlike ./index.ts's telemetry helpers) so a browser bundler can
// import it directly. A caller with filesystem access (the CLI) layers its
// own local-file/ComfyUI-workflow-file detection on top of this for inputs
// that resolve to `text` here but are actually a path on disk.

export type PastedInputKind = "existing_case" | "github_issue" | "repo_url" | "docker_image" | "command" | "text";

export interface ClassifiedInput {
  kind: PastedInputKind;
  body: Record<string, string>;
}

const _CASE_ID_BARE_RE = /^repro_[a-zA-Z0-9]+$/;
const _CASE_ID_PATH_RE = /\/repro\/(repro_[a-zA-Z0-9]+)/;
const _CASE_ID_QUERY_RE = /[?&]case_id=(repro_[a-zA-Z0-9]+)/;
const _GITHUB_ISSUE_RE = /^https?:\/\/(www\.)?github\.com\/[^/]+\/[^/]+\/issues\/\d/;
const _GITHUB_REPO_RE = /^https?:\/\/(www\.)?github\.com\//;
const _DOCKER_IMAGE_RE = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9._-]+)*(?::[a-zA-Z0-9._-]+)?$/;
// Ollama model tags use the same `name:tag` shape as a one-segment Docker
// image. Keep known model families as pasted text so the workload resolver
// can turn them into a model workload instead of attempting registry lookup.
const _OLLAMA_MODEL_REF_RE = /^(?:qwen|llama|gemma|mistral|mixtral|deepseek|phi|command-r|nomic|llava)[\w.-]*:[\w.-]+$/i;
// A recognized launch verb at the very start -- mirrors
// backend/run_issue_routes.py's _COMMAND_LIKE_RE (kept in sync
// deliberately, not re-derived) for the interpreter/tool-name half of that
// check. The AI-extracted-candidate context that regex was built for is
// narrower than raw user paste, though (see _NATURAL_LANGUAGE_HINT_RE
// below for why the loose "contains a --flag anywhere" half of that regex
// is deliberately NOT reused here).
const _COMMAND_PREFIX_RE = /^(?:\$\s*)?(?:sudo\s+)?(?:docker|python3?|badgr|torchrun|deepspeed|accelerate|bash|sh|pip3?|apt(?:-get)?|conda|curl|wget|npm|node|uvicorn|gunicorn|nvidia-smi)\b|^(?:\$\s*)?(?:comfyui\s+--|vllm\s+(?:serve|run|bench)\b)/i;
// A custom launcher script/binary invocation ("./my_gpu_app --workers 8",
// "/opt/app/run.sh --foo") -- no recognized interpreter/tool name at all,
// just a relative or absolute executable path followed by at least one
// argument. Distinct from _COMMAND_PREFIX_RE (which keys off a known
// launcher name) since this has no name to key off; the executable-path
// shape itself is the signal. Still gated by _NATURAL_LANGUAGE_HINT_RE
// below like every other command-prefix check.
const _CUSTOM_BINARY_PREFIX_RE = /^(?:\$\s*)?(?:\.\/|\/)[\w./-]+\s+\S/;
// A command-shaped prefix match alone isn't enough: "vllm serve crashes
// with CUDA OOM when I set --gpu-memory-utilization 0.95" starts with
// "vllm serve" but is troubleshooting prose describing a failing command,
// not the command itself -- a real invocation never contains connector
// words like these. Anything that looks like a description of a command
// (rather than the command) stays "text" even if it has a command-shaped
// start.
const _NATURAL_LANGUAGE_HINT_RE = /\b(crash|crashes|crashed|error|errors|issue|issues|problem|problems|trying|failing|fails|failed|broken|help|please|because|since|why|how do|what is|doesn't|does not|won't|can't|cannot|when i|i set|i get|i tried|i'm|i am)\b/i;

export function classifyPastedInput(raw: string): ClassifiedInput {
  const trimmed = raw.trim();

  const bareCaseMatch = _CASE_ID_BARE_RE.exec(trimmed);
  const urlCaseMatch = _CASE_ID_PATH_RE.exec(trimmed) || _CASE_ID_QUERY_RE.exec(trimmed);
  const caseId = bareCaseMatch?.[0] || urlCaseMatch?.[1];
  if (caseId) {
    return { kind: "existing_case", body: { case_id: caseId } };
  }

  if (_GITHUB_ISSUE_RE.test(trimmed)) {
    return { kind: "github_issue", body: { github_url: trimmed } };
  }

  if (_GITHUB_REPO_RE.test(trimmed)) {
    return { kind: "repo_url", body: { repo_url: trimmed } };
  }

  if (!trimmed.startsWith("http") && trimmed.length < 200 && !_OLLAMA_MODEL_REF_RE.test(trimmed) && _DOCKER_IMAGE_RE.test(trimmed)) {
    return { kind: "docker_image", body: { docker_image: trimmed } };
  }

  // Single-line and reasonably short (same bound the docker-image check
  // above uses) -- a real command is one invocation, not a paragraph; a
  // multi-line or long paste is far more likely to be a log/description
  // even if its first line happens to look command-shaped.
  if (
    !trimmed.includes("\n") && trimmed.length < 200 &&
    (_COMMAND_PREFIX_RE.test(trimmed) || _CUSTOM_BINARY_PREFIX_RE.test(trimmed)) &&
    !_NATURAL_LANGUAGE_HINT_RE.test(trimmed)
  ) {
    return { kind: "command", body: { text: raw.slice(0, 50_000) } };
  }

  return { kind: "text", body: { text: raw.slice(0, 50_000) } };
}
