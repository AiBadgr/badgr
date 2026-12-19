"""
badgr-node — the BYO GPU (Phase 1) worker daemon.

Runs on a customer's own machine (registered via `badgr node connect`) and
implements the loop the locked spec requires: register -> heartbeat ->
receive job -> execute -> stream status -> complete. Talks only to
the backend's own /v1/nodes/{node_id}/* endpoints.

Execution is plain `docker run`, with GPU passthrough flags chosen from a
one-time local vendor probe (`_detect_gpu_vendor`): `--gpus all` (the
standard NVIDIA Container Toolkit flag) on NVIDIA, or the ROCm container
device flags (`--device=/dev/kfd --device=/dev/dri --group-add video
--group-add render --security-opt seccomp=unconfined`) on AMD — no
Slurm/Kubernetes, per this PR's locked scope.

The container starts with none of this machine's filesystem visible except
what's explicitly bind-mounted. A workload whose launch command depends on
host paths that already exist on this machine (a Python venv, a patched
source checkout, a model directory, a HuggingFace/pip cache) will not find
them inside the container unless this worker was started with `--mount
HOST:CONTAINER[:ro]` (repeatable; same shape as `docker run -v`) for each
one — see `--mount` in `main()`'s argparse setup and `badgr node connect
--mount`. These are static, host-bound paths configured once per node, not
part of a per-job plan: the backend has no visibility into what exists on
a customer's own machine, so it never sends mount paths — only this
worker, run by the machine's owner, can name them.
A "job" workload runs to completion and reports its real exit code. An
"endpoint" workload (badgr serve) runs detached and is reported "running"
only after a real readiness check (GET health_path) and, when a model was
requested, a real minimal completion request (POST /v1/completions) both
succeed against the container locally — the same two checks
the backend's own readiness/inference verification logic makes, same URL
paths and payload shape, just run from here instead of from the backend. That's not a stylistic choice: Badgr's
backend cannot reach a customer's own machine directly (outbound-only,
often behind NAT — see this PR's locked "no P2P networking" scope), so
the backend trusts this worker's self-reported "running" for a
customer_node target instead of re-probing an address it could never
route to (see the backend's own deployment logic for the
customer-node target case).
"""
import argparse
import collections
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import traceback
import urllib.error
import urllib.request
from pathlib import Path

POLL_INTERVAL_SECONDS = 3
HEARTBEAT_INTERVAL_SECONDS = 20
LOG_TAIL_LINES = 200
READINESS_TIMEOUT_SECONDS = 300
READINESS_POLL_SECONDS = 3
# How often this worker checks whether the backend has requested
# cancellation of the job it's currently running (badgr down / run cancel —
# see customer_node_registry.request_cancel). Only this worker can actually
# `docker kill` the container, so teardown confirmation depends on it
# noticing a cancel_requested job promptly rather than on the backend's own
# state, which it cannot reach (see module docstring's "no P2P networking").
CANCEL_POLL_SECONDS = 5
# A plan's own max_runtime_seconds always wins; this is only the backstop
# for a "job" workload that didn't set one, so a hung diagnostic can't wedge
# the worker's single-job-at-a-time loop forever (see module docstring).
DEFAULT_JOB_TIMEOUT_SECONDS = 900

# Minimum free disk this worker requires on the docker root filesystem
# before starting a pull -- a cold vLLM image is several GB; failing fast
# here with a clear message beats a pull that stalls/fails halfway through
# and leaves a customer staring at an opaque docker error.
MIN_FREE_DISK_GB = 20.0

# The exact string a canary chat-completions probe (see
# _verify_endpoint_locally) requires in the model's response content to
# call a served endpoint genuinely working -- readiness/HTTP-200 alone is
# not proof the model can actually answer, only that the server is up.
CHAT_CANARY = "BADGR_OK"

# A diagnostic script prints this on its own last line to declare a
# structured pass/fail verdict distinct from the container's exit code
# (see report_job_status's `result` field). Anything else is just a normal
# job with no verdict to report.
_RESULT_RE = re.compile(r"BADGR_RESULT=(PASS|FAIL)")
# How often (in poll iterations) to log "still waiting on readiness" during
# a long model load, so a tail -f doesn't look hung for minutes at a time.
READINESS_LOG_EVERY_N_POLLS = 5

# HOST:CONTAINER or HOST:CONTAINER:ro -- same shape docker itself takes for
# `-v`. Requires absolute paths on both sides so a relative path (which
# would resolve against whatever directory the worker daemon happens to be
# started from, not the customer's intent) fails fast at startup instead of
# silently mounting the wrong thing.
_MOUNT_RE = re.compile(r"^(/[^:]+):(/[^:]+)(?::(ro))?$")


def _parse_mount(spec: str) -> tuple[str, str, bool]:
    """Validates and splits one `--mount` value. Raises ValueError with a
    user-facing reason on anything malformed, since a bad mount spec should
    stop the worker from starting rather than fail confusingly on the first
    job."""
    m = _MOUNT_RE.match(spec)
    if not m:
        raise ValueError(
            f"invalid --mount {spec!r}: expected HOST:CONTAINER or HOST:CONTAINER:ro "
            "with absolute paths on both sides"
        )
    host, container, ro = m.group(1), m.group(2), m.group(3)
    return host, container, bool(ro)


def _mount_docker_args(mounts: list[str] | None) -> list[str]:
    """`-v` flags for every configured host mount. See module docstring."""
    args: list[str] = []
    for spec in mounts or []:
        host, container, ro = _parse_mount(spec)
        args += ["-v", f"{host}:{container}" + (":ro" if ro else "")]
    return args


def _detect_gpu_vendor() -> str | None:
    """One-time, read-only vendor probe (mirrors the CLI's own
    gpuDoctor/gpuInfo.js `detectGpus`, kept independent here since the
    worker runs as a separate long-lived process and can't import JS).
    `badgr node connect` already told the backend which vendor it saw at
    connect time, but the worker itself needs a local answer too, to pick
    the right `docker run` device flags per job — see module docstring.
    NVIDIA is checked first only because that's the incumbent path; a
    machine only ever has one or the other. Returns "nvidia", "amd", or
    None (no GPU tooling found — jobs will still be attempted, docker run
    just gets no device flags and will fail visibly instead of silently
    picking a vendor that isn't there)."""
    if shutil.which("nvidia-smi"):
        return "nvidia"
    if shutil.which("rocm-smi"):
        return "amd"
    return None


def _gpu_docker_args(gpu_vendor: str | None) -> list[str]:
    """GPU passthrough flags for `docker run`, per vendor. See
    module docstring."""
    if gpu_vendor == "amd":
        return [
            "--device=/dev/kfd", "--device=/dev/dri",
            "--group-add", "video", "--group-add", "render",
            "--security-opt", "seccomp=unconfined",
        ]
    # Default to the NVIDIA Container Toolkit flag -- matches this worker's
    # pre-ROCm behavior when vendor detection itself fails to find either
    # tool (rare: connect already required one to register the node).
    return ["--gpus", "all"]


# Reported on every heartbeat. The backend only gives research jobs to a worker that reports at least this level, which
# means it enforces _job_mounts / _isolation_docker_args(research=True) above. An older worker never sends it.
RESEARCH_ISOLATION_LEVEL = 2


def _job_mounts(plan: dict, startup_mounts: list[str] | None) -> list[str]:
    """Host mounts for one job. A donated research job gets none: the donor's own `--mount` paths and any per-job mounts
    stay out of a container that runs someone else's workload."""
    if plan.get("research"):
        return []
    return list(dict.fromkeys([*(startup_mounts or []), *(plan.get("mounts") or [])]))


def _isolation_docker_args(privileged: bool, research: bool = False) -> list[str]:
    """Isolation flags for an ordinary job or endpoint container: no privilege gain through setuid binaries and a
    bounded process count. The bounded host-diagnostics container (`privileged`) deliberately needs host access
    and keeps its own explicit flags. Capability dropping is not applied here: GPU and agent images differ too much
    to change it without a live GPU run."""
    if privileged:
        return []
    args = ["--security-opt", "no-new-privileges", "--pids-limit", "4096"]
    if research:
        # Donated research containers keep no Linux capabilities and get no network, so they cannot reach the donor's
        # local network or cloud metadata. A workload carries what it needs in its image; results come back as logs.
        args += ["--cap-drop", "ALL", "--network", "none"]
    return args


def _redact_docker_env(docker_cmd: list) -> list:
    """The docker command for logging: every `-e KEY=value` keeps its name but not its value, since the
    environment can carry job-scoped credentials and customer secrets."""
    out: list = []
    redact_next = False
    for part in docker_cmd:
        if redact_next:
            out.append(str(part).split("=", 1)[0] + "=***" if "=" in str(part) else str(part))
            redact_next = False
            continue
        out.append(part)
        redact_next = part == "-e"
    return out


def _log(level: str, msg: str) -> None:
    ts = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime())
    stream = sys.stderr if level in ("WARN", "ERROR") else sys.stdout
    print(f"{ts}Z [badgr-node] [{level}] {msg}", file=stream, flush=True)


def _api(base_url: str, api_key: str, method: str, path: str, body: dict | None = None) -> dict:
    url = f"{base_url}{path}"
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={
        "Content-Type": "application/json",
        "Authorization": f"Bearer {api_key}",
    })
    _log("DEBUG", f"-> {method} {path}" + (f" body={body}" if body else ""))
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            raw = resp.read()
            _log("DEBUG", f"<- {method} {path} HTTP {resp.status}")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")
        _log("ERROR", f"<- {method} {path} HTTP {e.code}: {detail}")
        raise RuntimeError(f"{method} {path} -> HTTP {e.code}: {detail}") from e


def _http_ok(method: str, url: str, body: dict | None = None, timeout: float = 5.0,
             endpoint_api_key: str | None = None) -> tuple[bool, str]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Content-Type": "application/json"} if data else {}
    if endpoint_api_key:
        headers["Authorization"] = f"Bearer {endpoint_api_key}"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status == 200, ""
    except urllib.error.HTTPError as e:
        return False, f"HTTP {e.code}"
    except Exception as exc:  # noqa: BLE001 — a probe failure is evidence ("not ready yet"), not a crash
        return False, str(exc)


def _check_disk_space(min_free_gb: float = MIN_FREE_DISK_GB) -> tuple[bool, str]:
    """Fails fast before a pull if the docker root filesystem doesn't have
    enough free space, rather than letting a multi-GB image pull stall or
    fail confusingly partway through (see MIN_FREE_DISK_GB)."""
    try:
        usage = shutil.disk_usage("/var/lib/docker") if os.path.exists("/var/lib/docker") else shutil.disk_usage("/")
    except OSError as exc:  # noqa: BLE001 — an unreadable filesystem is evidence, not a crash
        return False, f"disk check failed: {exc}"
    free_gb = usage.free / (1024 ** 3)
    if free_gb < min_free_gb:
        return False, f"only {free_gb:.1f}GB free, need at least {min_free_gb:.0f}GB"
    return True, f"{free_gb:.1f}GB free"


def _docker_pull(image: str, cancel_check) -> tuple[bool, bool, str]:
    """Runs `docker pull` as its own step (rather than letting `docker run`
    pull implicitly) so pull progress is visible in the worker log and a
    cancel_requested job can interrupt it — `docker run`'s implicit pull is
    an opaque, synchronous, uninterruptible blocking call.
    Returns (ok, cancelled, detail)."""
    _log("INFO", f"pulling image {image}")
    proc = subprocess.Popen(["docker", "pull", image], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    last_cancel_check = time.monotonic()
    last_line = ""
    while proc.poll() is None:
        if time.monotonic() - last_cancel_check > CANCEL_POLL_SECONDS:
            last_cancel_check = time.monotonic()
            if cancel_check():
                _log("INFO", f"pull of {image} cancelled — killing docker pull")
                proc.kill()
                proc.wait()
                return False, True, "cancelled during image pull"
        line = proc.stdout.readline() if proc.stdout else ""
        if line:
            last_line = line.rstrip("\n")
            _log("INFO", f"pull {image} | {last_line}")
        else:
            time.sleep(0.5)
    if proc.returncode != 0:
        return False, False, f"docker pull failed (exit {proc.returncode}): {last_line}"
    _log("INFO", f"pull of {image} complete")
    return True, False, "pulled"


def _extract_api_key(command: list) -> str | None:
    """Pulls the value of a `--api-key <value>` flag out of a vLLM launch
    command list. Live-diagnosed: the endpoint's per-deployment API key
    (ServeBody.endpoint_api_key, threaded into the vLLM launch command as
    `--api-key ...` server-side) is never a separate field on the job
    plan — it's only ever present inline in `command` — so this is the one
    place a caller who needs it (readiness/inference verification, which
    must authenticate against the very endpoint it just launched) can
    recover it."""
    command = [str(c) for c in (command or [])]
    for i, token in enumerate(command):
        if token == "--api-key" and i + 1 < len(command):
            return command[i + 1]
    return None


def _container_crash_detail(container_name: str) -> str | None:
    """Live-diagnosed: a vLLM launch-arg incompatibility (e.g. bfloat16 on
    a pre-Ampere GPU) crashes the container within seconds of start, but
    the readiness loop below was only polling HTTP -- it kept retrying a
    dead container for the full READINESS_TIMEOUT_SECONDS and then
    reported a bare "connection refused", giving the backend's failure
    classifier nothing to work with (an empty/unknown_failure diagnosis,
    no real recovery possible). Returns None while the container is still
    running; once it has exited, returns its exit code plus a log tail so
    the actual crash reason reaches classification immediately instead of
    after a wasted multi-minute timeout."""
    inspect = subprocess.run(
        ["docker", "inspect", "--format", "{{.State.Running}}|{{.State.ExitCode}}", container_name],
        capture_output=True, text=True,
    )
    if inspect.returncode != 0:
        return None  # container not found (yet) -- not a crash, just not up
    parts = inspect.stdout.strip().split("|")
    if len(parts) != 2 or parts[0] == "true":
        return None
    logs = subprocess.run(["docker", "logs", "--tail", "50", container_name], capture_output=True, text=True)
    tail = (logs.stdout or "") + (logs.stderr or "")
    return f"container exited (code {parts[1]}) before becoming ready:\n{tail[-2000:]}"


def _verify_endpoint_locally(port: int, health_path: str, model: str | None, cancel_check=None,
                              endpoint_api_key: str | None = None, container_name: str | None = None) -> tuple[bool, bool, str]:
    """Same two checks the backend's own readiness/inference verification
    logic makes (same paths, same minimal completion payload) — run locally
    since this is the only place that can actually reach the container.
    See module docstring. Returns (ok, cancelled, detail).

    endpoint_api_key (see _extract_api_key) is live-diagnosed: an endpoint
    launched with `--api-key` requires it on every request, readiness and
    inference-verification checks included — without it, both checks get a
    permanent HTTP 401 forever and this function times out reporting a
    healthy, correctly-serving endpoint as unverifiable.
    """
    base = f"http://127.0.0.1:{port}"
    _log("INFO", f"readiness: polling GET {base}{health_path} (timeout {READINESS_TIMEOUT_SECONDS}s)")
    deadline = time.monotonic() + READINESS_TIMEOUT_SECONDS
    ready, detail = False, "readiness_timeout"
    attempt = 0
    last_cancel_check = time.monotonic()
    while time.monotonic() < deadline:
        attempt += 1
        if cancel_check and time.monotonic() - last_cancel_check > CANCEL_POLL_SECONDS:
            last_cancel_check = time.monotonic()
            if cancel_check():
                return False, True, "cancelled during readiness/model loading"
        ready, detail = _http_ok("GET", base + health_path, endpoint_api_key=endpoint_api_key)
        if ready:
            _log("INFO", f"readiness: OK after {attempt} attempt(s)")
            break
        if container_name:
            crash_detail = _container_crash_detail(container_name)
            if crash_detail:
                _log("ERROR", f"readiness: container exited after {attempt} attempt(s): {crash_detail}")
                return False, False, f"readiness check failed: {crash_detail}"
        if attempt % READINESS_LOG_EVERY_N_POLLS == 0:
            _log("INFO", f"readiness: still waiting (attempt {attempt}, last result: {detail})")
        time.sleep(READINESS_POLL_SECONDS)
    if not ready:
        _log("ERROR", f"readiness: failed after {attempt} attempt(s): {detail}")
        return False, False, f"readiness check failed: {detail}"
    if not model:
        _log("INFO", "inference verification: skipped (no model on plan)")
        return True, False, ""
    if cancel_check and cancel_check():
        return False, True, "cancelled after readiness, before inference verification"
    prompt = f"Reply with exactly the single word {CHAT_CANARY} and nothing else."
    _log("INFO", f"inference verification: POST {base}/v1/chat/completions model={model}")
    body = json.dumps({
        "model": model, "messages": [{"role": "user", "content": prompt}], "max_tokens": 16, "temperature": 0,
    }).encode("utf-8")
    verify_headers = {"Content-Type": "application/json"}
    if endpoint_api_key:
        verify_headers["Authorization"] = f"Bearer {endpoint_api_key}"
    req = urllib.request.Request(base + "/v1/chat/completions", data=body, method="POST",
                                  headers=verify_headers)
    try:
        with urllib.request.urlopen(req, timeout=30.0) as resp:
            content = json.loads(resp.read())["choices"][0]["message"]["content"]
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")
        _log("ERROR", f"inference verification: request failed: HTTP {e.code}: {detail}")
        return False, False, f"inference verification failed: HTTP {e.code}: {detail}"
    except Exception as exc:  # noqa: BLE001 — a probe failure is evidence ("not answering"), not a crash
        _log("ERROR", f"inference verification: request failed: {exc}")
        return False, False, f"inference verification failed: {exc}"
    if CHAT_CANARY not in (content or ""):
        _log("ERROR", f"inference verification: canary missing from response: {content!r}")
        return False, False, f"inference verification failed: canary {CHAT_CANARY!r} not found in response {content!r}"
    _log("INFO", f"inference verification: OK — real chat completion returned canary {CHAT_CANARY!r}")
    return True, False, f"chat completion verified, response={content!r}"


def _run_check_paths_job(base_url: str, api_key: str, node_id: str, job_id: str, plan: dict) -> None:
    """badgr serve <script>'s remote host-path validation (see
    serveFromScript.js and node_routes.py's POST .../check-paths) -- a
    pure local os.path.exists check for each requested path, no docker/GPU
    involved. Exists because the CLI process asking isn't guaranteed to be
    running on this same machine, so it can't just stat the paths itself
    and trust the answer."""
    import os as _os
    paths = plan.get("paths") or []
    results = {p: _os.path.exists(p) for p in paths}
    _log("INFO", f"check_paths job {job_id}: {results}")
    try:
        _api(base_url, api_key, "POST", f"/nodes/{node_id}/jobs/{job_id}/status", {
            "status": "exited", "exit_code": 0, "log_tail": json.dumps(results),
        })
    except Exception as exc:  # noqa: BLE001 — best-effort status reporting must never crash the worker loop
        _log("ERROR", f"check_paths job {job_id}: status report failed: {exc}")


def _is_cancel_requested(base_url: str, api_key: str, node_id: str, job_id: str) -> bool:
    """Polled from both the batch-job and endpoint-job loops below to notice
    a customer_node_adapter.destroy_resource() call (badgr down / a run
    hitting its cost/runtime cap) — see customer_node_registry.
    request_cancel. Best-effort: a transport failure here must never be
    read as "cancelled" (that would kill a healthy job on a flaky network),
    so it only ever returns True on an explicit cancel_requested status."""
    try:
        job = _api(base_url, api_key, "GET", f"/nodes/{node_id}/jobs/{job_id}")
    except Exception as exc:  # noqa: BLE001 — a missed poll must not kill a healthy job
        _log("WARN", f"job {job_id}: cancel-status poll failed (will retry next cycle): {exc}")
        return False
    return job.get("status") == "cancel_requested"


def _parse_diagnostic_result(log_tail: str) -> str | None:
    """Pulls the workload's own BADGR_RESULT= verdict out of its log, if it
    printed one. Scans from the end since it's always the last thing a
    diagnostic script emits (see the module's diagnostic scripts under
    scripts/diagnostics/)."""
    for line in reversed(log_tail.splitlines()):
        m = _RESULT_RE.search(line)
        if m:
            return m.group(1)
    return None


def _drain_logs(stream, job_id: str, log_lines) -> None:
    for line in iter(stream.readline, "") if stream else ():
        line = line.rstrip("\n")
        log_lines.append(line)
        _log("DEBUG", f"job {job_id} | {line}")


def _run_job(base_url: str, api_key: str, node_id: str, job_id: str, plan: dict, gpu_vendor: str | None = None, startup_mounts: list[str] | None = None) -> None:
    image = plan.get("image")
    command = plan.get("command") or []
    env = plan.get("env") or {}
    port = plan.get("port")
    is_endpoint = plan.get("workload_type") == "endpoint"
    health_path = plan.get("health_path") or "/v1/models"
    model = plan.get("model")
    research = bool(plan.get("research"))
    privileged = bool(plan.get("privileged")) and not research  # never host access for donated research work
    max_runtime_seconds = plan.get("max_runtime_seconds") or DEFAULT_JOB_TIMEOUT_SECONDS
    # Per-job mounts (ServeBody.mounts -- e.g. `badgr serve <script>`'s own
    # auto-detected host paths) are additive to whatever this worker was
    # started with (badgr node connect --mount), deduped so the same path
    # given both ways doesn't produce two -v flags for the same mount.
    mounts = _job_mounts(plan, startup_mounts)

    container_name = f"badgr-job-{job_id}"
    docker_cmd = ["docker", "run", *_gpu_docker_args(gpu_vendor), *_mount_docker_args(mounts), "--name", container_name]
    docker_cmd += ["--rm"] if not is_endpoint else ["-d"]
    docker_cmd += _isolation_docker_args(privileged, research)
    if privileged:
        # Bounded host diagnostics (NVLink/P2P/FabricManager/dmesg checks)
        # need real host device + syslog access that a plain --gpus all
        # container never gets -- see module docstring's "no P2P networking"
        # note for why this still only ever talks to localhost/the host
        # itself, never anything the backend can't already see logs from.
        docker_cmd += ["--privileged", "--pid=host", "-v", "/dev:/dev", "-v", "/var/log:/var/log:ro"]
    for k, v in env.items():
        docker_cmd += ["-e", f"{k}={v}"]
    if is_endpoint and port:
        docker_cmd += ["-p", f"{port}:{port}"]
    docker_cmd.append(image)
    docker_cmd += [str(c) for c in command]

    def _report(**kwargs) -> None:
        _log("INFO", f"reporting status={kwargs.get('status')} for job {job_id}")
        try:
            _api(base_url, api_key, "POST", f"/nodes/{node_id}/jobs/{job_id}/status", kwargs)
        except Exception as exc:  # noqa: BLE001 — best-effort status reporting must never crash the worker loop
            _log("ERROR", f"status report failed for job {job_id}: {exc}")

    _log("INFO", f"starting job {job_id} (workload_type={'endpoint' if is_endpoint else 'job'}, image={image})")
    _log("DEBUG", f"job {job_id} docker command: {' '.join(_redact_docker_env(docker_cmd))}")

    disk_ok, disk_detail = _check_disk_space()
    if not disk_ok:
        _log("ERROR", f"job {job_id}: preflight disk check failed: {disk_detail}")
        _report(status="error", error=f"insufficient disk space: {disk_detail}")
        return
    _log("INFO", f"job {job_id}: preflight disk check OK ({disk_detail})")

    cancel_check = lambda: _is_cancel_requested(base_url, api_key, node_id, job_id)  # noqa: E731
    pull_ok, pull_cancelled, pull_detail = _docker_pull(image, cancel_check)
    if pull_cancelled:
        _log("INFO", f"job {job_id} confirmed stopped after cancel request (during image pull)")
        _report(status="cancelled", log_tail=pull_detail)
        return
    if not pull_ok:
        _log("ERROR", f"job {job_id}: image pull failed: {pull_detail}")
        _report(status="error", error=pull_detail)
        return

    if is_endpoint:
        _run_endpoint_job(base_url, api_key, node_id, job_id, docker_cmd, container_name, port, health_path, model, _report)
        return

    proc = subprocess.Popen(docker_cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
    _log("INFO", f"job {job_id} container started, pid={proc.pid}, streaming logs, "
                 f"max_runtime_seconds={max_runtime_seconds}")
    deadline = time.monotonic() + max_runtime_seconds
    log_lines: collections.deque[str] = collections.deque(maxlen=LOG_TAIL_LINES)
    # Logs are read on their own thread: reading in the loop below would block on a silent container, and then neither
    # the runtime limit nor a cancel request would ever be checked.
    reader = threading.Thread(target=_drain_logs, args=(proc.stdout, job_id, log_lines), daemon=True)
    reader.start()
    timed_out = False
    cancelled = False
    last_cancel_check = time.monotonic()
    while proc.poll() is None:
        if time.monotonic() > deadline:
            timed_out = True
            _log("ERROR", f"job {job_id} exceeded max_runtime_seconds={max_runtime_seconds}, killing container")
            # `docker kill` on the named container, not proc.pid -- pid is
            # the `docker run` CLI process, killing it alone would leave the
            # container itself running.
            subprocess.run(["docker", "kill", container_name], capture_output=True)
            proc.wait()
            break
        if time.monotonic() - last_cancel_check > CANCEL_POLL_SECONDS:
            last_cancel_check = time.monotonic()
            if _is_cancel_requested(base_url, api_key, node_id, job_id):
                cancelled = True
                _log("INFO", f"job {job_id} cancel_requested — killing container")
                subprocess.run(["docker", "kill", container_name], capture_output=True)
                proc.wait()
                break
        time.sleep(0.5)

    reader.join(timeout=10)  # the container has stopped; collect the rest of its output
    tail = "\n".join(list(log_lines))
    result = _parse_diagnostic_result(tail)
    if cancelled:
        _log("INFO", f"job {job_id} confirmed stopped after cancel request")
        _report(status="cancelled", log_tail=tail)
        return
    if timed_out:
        _log("ERROR", f"job {job_id} timed out after {max_runtime_seconds}s")
        _report(status="error", log_tail=tail, error=f"timed out after {max_runtime_seconds}s", result=result or "FAIL")
        return

    exit_code = proc.returncode
    if exit_code == 0:
        _log("INFO", f"job {job_id} exited 0" + (f", result={result}" if result else ""))
        _report(status="exited", exit_code=exit_code, log_tail=tail, result=result)
    else:
        _log("ERROR", f"job {job_id} failed (exit {exit_code}); last {len(log_lines)} log line(s) attached to report")
        _report(status="error", exit_code=exit_code, log_tail=tail, error=f"container exited {exit_code}", result=result or "FAIL")


def _kill_and_remove(container_name: str) -> None:
    """`docker kill` alone leaves an endpoint container (started with `-d`,
    no `--rm`) around in the `exited` state — a real resource left behind
    that a customer would have to notice and clean up by hand. `docker rm
    -f` after kill (or on its own, if the container already exited) is what
    actually confirms nothing of this job is left running or occupying
    disk, which is what backend teardown confirmation depends on."""
    subprocess.run(["docker", "kill", container_name], capture_output=True)
    subprocess.run(["docker", "rm", "-f", container_name], capture_output=True)


def _run_endpoint_job(base_url: str, api_key: str, node_id: str, job_id: str, docker_cmd: list, container_name: str,
                       port: int | None, health_path: str, model: str | None, report) -> None:
    """`badgr serve --target <node>`: launch detached, then block until the
    workload is actually verified (readiness + real completion request) —
    never report "running" on "container started" or "port open" alone.
    Once verified, blocks further watching for a cancel_requested job (see
    customer_node_registry.request_cancel) so `badgr down`/a cost-cap hit on
    a customer_node target actually stops the container instead of leaving
    it running and billing/occupying the node indefinitely — the backend
    can't reach in and kill it itself (see module docstring)."""
    def _stop_and_report(status: str, **kwargs) -> None:
        """Every non-"running" outcome below tears down the same way: kill
        and remove the container, then report -- collapses what used to be
        four separate copies of that pair."""
        _kill_and_remove(container_name)
        report(status=status, **kwargs)

    # A retry of the same job_id (e.g. after this worker crashed between
    # container-start and verification, or the backend re-dispatching the
    # same job) can find its own previous container still occupying this
    # name — clear it first so retries never fail on a stale "Conflict.
    # The container name ... is already in use" instead of actually retrying.
    _kill_and_remove(container_name)
    result = subprocess.run(docker_cmd, capture_output=True, text=True)
    if result.returncode != 0:
        _log("ERROR", f"job {job_id}: docker run failed (exit {result.returncode}): {result.stderr[-2000:]}")
        report(status="error", error=f"docker run failed: {result.stderr[-2000:]}")
        return
    container_id = result.stdout.strip()
    _log("INFO", f"job {job_id}: container started ({container_id[:12]}), port={port}, verifying before reporting running")
    if not port:
        _log("ERROR", f"job {job_id}: endpoint workload has no port to verify")
        _stop_and_report("error", error="endpoint workload has no port to verify")
        return

    cancel_check = lambda: _is_cancel_requested(base_url, api_key, node_id, job_id)  # noqa: E731
    ok, cancelled, detail = _verify_endpoint_locally(
        port, health_path, model, cancel_check, endpoint_api_key=_extract_api_key(docker_cmd),
        container_name=container_name,
    )
    if cancelled:
        _log("INFO", f"job {job_id}: cancel_requested during startup/readiness — killing endpoint container")
        _stop_and_report("cancelled", log_tail=detail)
        _log("INFO", f"job {job_id} confirmed stopped after cancel request")
        return
    if not ok:
        _log("ERROR", f"job {job_id}: endpoint verification failed: {detail} — run `docker logs {container_id[:12]}` on this machine to debug")
        _stop_and_report("error", error=detail)
        return

    _log("INFO", f"job {job_id}: endpoint verified — model={model or '(no model check)'} health_path={health_path}")
    report(status="running", endpoint_url=f"http://127.0.0.1:{port}", log_tail=f"verified: {detail or 'ok'}")

    while True:
        time.sleep(CANCEL_POLL_SECONDS)
        if _is_cancel_requested(base_url, api_key, node_id, job_id):
            _log("INFO", f"job {job_id} cancel_requested — killing endpoint container")
            _stop_and_report("cancelled")
            _log("INFO", f"job {job_id} confirmed stopped after cancel request")
            return


def _write_work_state(connect_dir: Path, node_id: str, job_id: str | None) -> None:
    if not re.fullmatch(r"node_[A-Za-z0-9_-]+", node_id):
        return
    pid = os.getpid()
    pending = connect_dir / f".work-{node_id}.{pid}.tmp"
    try:
        pending.write_text(json.dumps({"pid": pid, "job_id": job_id}), encoding="utf-8")
        pending.replace(connect_dir / f"work-{node_id}.json")
    except OSError:
        # A standalone worker can run without a Connect installation.
        pass


_EMERGENCY_KEYS = ("active", "result", "action", "reason", "helped", "started", "previous_session")


def _read_emergency(connect_dir: Path) -> dict:
    """Lightweight, name-free emergency summary from Connect's status.json. Process names stay on the Mac."""
    try:
        raw = json.loads((connect_dir / "status.json").read_text(encoding="utf-8")).get("emergency")
    except (OSError, ValueError, AttributeError):
        return {}
    if not isinstance(raw, dict) or not (raw.get("active") or raw.get("result") or raw.get("previous_session")):
        return {}
    return {k: raw[k] for k in _EMERGENCY_KEYS if k in raw}


def main() -> None:
    parser = argparse.ArgumentParser(description="badgr-node — BYO GPU worker daemon")
    parser.add_argument("--node-id", required=True, help="node_… id from `badgr node connect`")
    parser.add_argument("--api-key", required=True, help="badgr CLI API key (same one `badgr login` stored)")
    parser.add_argument("--base-url", default="https://aibadgr.com/v1")
    parser.add_argument(
        "--mount", action="append", default=[], metavar="HOST:CONTAINER[:ro]",
        help="Bind-mount a host path into every job's container (repeatable). "
             "Use for host-bound dependencies (venvs, patched source, model/cache "
             "dirs) this workload's command expects to already exist on disk.",
    )
    args = parser.parse_args()

    for spec in args.mount:
        _parse_mount(spec)  # fail fast at startup on a malformed --mount, not mid-job

    gpu_vendor = _detect_gpu_vendor()
    _log("INFO", f"worker starting for node_id={args.node_id} against {args.base_url}")
    _log("INFO", f"gpu_vendor={gpu_vendor or 'unknown'} (docker run device flags: {' '.join(_gpu_docker_args(gpu_vendor))})")
    if args.mount:
        _log("INFO", f"host mounts: {', '.join(args.mount)}")
    _log("INFO", f"heartbeat_interval={HEARTBEAT_INTERVAL_SECONDS}s poll_interval={POLL_INTERVAL_SECONDS}s")
    connect_dir = Path(os.environ.get("BADGR_CONNECT_DIR") or Path.home() / ".badgr" / "connect")
    admission_file = connect_dir / "admission.block"
    _write_work_state(connect_dir, args.node_id, None)
    last_heartbeat = 0.0
    last_paused = None
    last_emergency: dict | None = None
    while True:
        now = time.time()
        paused = admission_file.exists()
        emergency = _read_emergency(connect_dir)
        # An emergency change is sent at once, not on the next interval.
        if paused != last_paused or emergency != last_emergency or now - last_heartbeat >= HEARTBEAT_INTERVAL_SECONDS:
            try:
                _api(args.base_url, args.api_key, "POST", f"/nodes/{args.node_id}/heartbeat",
                     {"paused_by_device_protection": paused, "research_isolation": RESEARCH_ISOLATION_LEVEL,
                      "emergency": emergency})
                last_heartbeat = now
                last_paused = paused
                last_emergency = emergency
                _log("DEBUG", "heartbeat OK")
            except Exception as exc:  # noqa: BLE001 — a missed heartbeat must not crash the worker loop
                _log("WARN", f"heartbeat failed (will retry next cycle): {exc}")

        if last_paused is True or admission_file.exists():
            time.sleep(POLL_INTERVAL_SECONDS)
            continue

        try:
            job = _api(args.base_url, args.api_key, "GET", f"/nodes/{args.node_id}/jobs/next")
        except Exception as exc:  # noqa: BLE001 — a missed poll must not crash the worker loop
            _log("WARN", f"job poll failed (will retry next cycle): {exc}")
            job = {}

        if job.get("job_id"):
            _log("INFO", f"received job {job['job_id']} from poll")
            _write_work_state(connect_dir, args.node_id, job["job_id"])
            _plan = job.get("plan") or {}
            try:
                if _plan.get("type") == "check_paths":
                    _run_check_paths_job(args.base_url, args.api_key, args.node_id, job["job_id"], _plan)
                else:
                    _run_job(args.base_url, args.api_key, args.node_id, job["job_id"], _plan, gpu_vendor, args.mount)
            except Exception:  # noqa: BLE001 — a bug in job handling must not silently kill the worker loop
                _log("ERROR", f"unhandled exception while running job {job['job_id']}:\n{traceback.format_exc()}")
            finally:
                _write_work_state(connect_dir, args.node_id, None)
        else:
            time.sleep(POLL_INTERVAL_SECONDS)


if __name__ == "__main__":
    main()
