"""
badgr-node — the BYO GPU (Phase 1) worker daemon.

Runs on a customer's own machine (registered via `badgr node connect`) and
implements the loop the locked spec requires: register -> heartbeat ->
receive job -> execute -> stream status -> complete. Talks only to
the backend's own /v1/nodes/{node_id}/* endpoints.

Execution is plain `docker run` with `--gpus all` (the standard NVIDIA
Container Toolkit flag) — no Slurm/Kubernetes, per this PR's locked scope.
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
import json
import subprocess
import sys
import time
import traceback
import urllib.error
import urllib.request

POLL_INTERVAL_SECONDS = 3
HEARTBEAT_INTERVAL_SECONDS = 20
LOG_TAIL_LINES = 200
READINESS_TIMEOUT_SECONDS = 300
READINESS_POLL_SECONDS = 3
# How often (in poll iterations) to log "still waiting on readiness" during
# a long model load, so a tail -f doesn't look hung for minutes at a time.
READINESS_LOG_EVERY_N_POLLS = 5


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


def _http_ok(method: str, url: str, body: dict | None = None, timeout: float = 5.0) -> tuple[bool, str]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, method=method,
                                  headers={"Content-Type": "application/json"} if data else {})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status == 200, ""
    except urllib.error.HTTPError as e:
        return False, f"HTTP {e.code}"
    except Exception as exc:  # noqa: BLE001 — a probe failure is evidence ("not ready yet"), not a crash
        return False, str(exc)


def _verify_endpoint_locally(port: int, health_path: str, model: str | None) -> tuple[bool, str]:
    """Same two checks the backend's own readiness/inference verification
    logic makes (same paths, same minimal completion payload) — run locally
    since this is the only place that can actually reach the container.
    See module docstring."""
    base = f"http://127.0.0.1:{port}"
    _log("INFO", f"readiness: polling GET {base}{health_path} (timeout {READINESS_TIMEOUT_SECONDS}s)")
    deadline = time.monotonic() + READINESS_TIMEOUT_SECONDS
    ready, detail = False, "readiness_timeout"
    attempt = 0
    while time.monotonic() < deadline:
        attempt += 1
        ready, detail = _http_ok("GET", base + health_path)
        if ready:
            _log("INFO", f"readiness: OK after {attempt} attempt(s)")
            break
        if attempt % READINESS_LOG_EVERY_N_POLLS == 0:
            _log("INFO", f"readiness: still waiting (attempt {attempt}, last result: {detail})")
        time.sleep(READINESS_POLL_SECONDS)
    if not ready:
        _log("ERROR", f"readiness: failed after {attempt} attempt(s): {detail}")
        return False, f"readiness check failed: {detail}"
    if not model:
        _log("INFO", "inference verification: skipped (no model on plan)")
        return True, ""
    _log("INFO", f"inference verification: POST {base}/v1/completions model={model}")
    ok, detail = _http_ok("POST", base + "/v1/completions", {"model": model, "prompt": "hi", "max_tokens": 1}, timeout=30.0)
    if not ok:
        _log("ERROR", f"inference verification: failed: {detail}")
        return False, f"inference verification failed: {detail}"
    _log("INFO", "inference verification: OK — real completion request succeeded")
    return True, ""


def _run_job(base_url: str, api_key: str, node_id: str, job_id: str, plan: dict) -> None:
    image = plan.get("image")
    command = plan.get("command") or []
    env = plan.get("env") or {}
    port = plan.get("port")
    is_endpoint = plan.get("workload_type") == "endpoint"
    health_path = plan.get("health_path") or "/v1/models"
    model = plan.get("model")

    docker_cmd = ["docker", "run", "--gpus", "all"]
    docker_cmd += ["--rm"] if not is_endpoint else ["-d"]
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
    _log("DEBUG", f"job {job_id} docker command: {' '.join(docker_cmd)}")

    if is_endpoint:
        _run_endpoint_job(job_id, docker_cmd, port, health_path, model, _report)
        return

    proc = subprocess.Popen(docker_cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    _log("INFO", f"job {job_id} container started, pid={proc.pid}, streaming logs")
    log_lines: list[str] = []
    while proc.poll() is None:
        line = proc.stdout.readline() if proc.stdout else ""
        if line:
            line = line.rstrip("\n")
            log_lines.append(line)
            log_lines = log_lines[-LOG_TAIL_LINES:]
            _log("DEBUG", f"job {job_id} | {line}")
        else:
            time.sleep(0.5)

    exit_code = proc.returncode
    tail = "\n".join(log_lines)
    if exit_code == 0:
        _log("INFO", f"job {job_id} exited 0")
        _report(status="exited", exit_code=exit_code, log_tail=tail)
    else:
        _log("ERROR", f"job {job_id} failed (exit {exit_code}); last {len(log_lines)} log line(s) attached to report")
        _report(status="error", exit_code=exit_code, log_tail=tail, error=f"container exited {exit_code}")


def _run_endpoint_job(job_id: str, docker_cmd: list, port: int | None, health_path: str, model: str | None, report) -> None:
    """`badgr serve --target <node>`: launch detached, then block until the
    workload is actually verified (readiness + real completion request) —
    never report "running" on "container started" or "port open" alone."""
    result = subprocess.run(docker_cmd, capture_output=True, text=True)
    if result.returncode != 0:
        _log("ERROR", f"job {job_id}: docker run failed (exit {result.returncode}): {result.stderr[-2000:]}")
        report(status="error", error=f"docker run failed: {result.stderr[-2000:]}")
        return
    container_id = result.stdout.strip()
    _log("INFO", f"job {job_id}: container started ({container_id[:12]}), port={port}, verifying before reporting running")
    if not port:
        _log("ERROR", f"job {job_id}: endpoint workload has no port to verify")
        report(status="error", error="endpoint workload has no port to verify")
        return

    ok, detail = _verify_endpoint_locally(port, health_path, model)
    if not ok:
        _log("ERROR", f"job {job_id}: endpoint verification failed: {detail} — run `docker logs {container_id[:12]}` on this machine to debug")
        report(status="error", error=detail)
        return

    _log("INFO", f"job {job_id}: endpoint verified — model={model or '(no model check)'} health_path={health_path}")
    report(status="running", endpoint_url=f"http://127.0.0.1:{port}", log_tail=f"verified: {detail or 'ok'}")


def main() -> None:
    parser = argparse.ArgumentParser(description="badgr-node — BYO GPU worker daemon")
    parser.add_argument("--node-id", required=True, help="node_… id from `badgr node connect`")
    parser.add_argument("--api-key", required=True, help="badgr CLI API key (same one `badgr login` stored)")
    parser.add_argument("--base-url", default="https://aibadgr.com/v1")
    args = parser.parse_args()

    _log("INFO", f"worker starting for node_id={args.node_id} against {args.base_url}")
    _log("INFO", f"heartbeat_interval={HEARTBEAT_INTERVAL_SECONDS}s poll_interval={POLL_INTERVAL_SECONDS}s")
    last_heartbeat = 0.0
    while True:
        now = time.time()
        if now - last_heartbeat >= HEARTBEAT_INTERVAL_SECONDS:
            try:
                _api(args.base_url, args.api_key, "POST", f"/nodes/{args.node_id}/heartbeat")
                last_heartbeat = now
                _log("DEBUG", "heartbeat OK")
            except Exception as exc:  # noqa: BLE001 — a missed heartbeat must not crash the worker loop
                _log("WARN", f"heartbeat failed (will retry next cycle): {exc}")

        try:
            job = _api(args.base_url, args.api_key, "GET", f"/nodes/{args.node_id}/jobs/next")
        except Exception as exc:  # noqa: BLE001 — a missed poll must not crash the worker loop
            _log("WARN", f"job poll failed (will retry next cycle): {exc}")
            job = {}

        if job.get("job_id"):
            _log("INFO", f"received job {job['job_id']} from poll")
            try:
                _run_job(args.base_url, args.api_key, args.node_id, job["job_id"], job.get("plan") or {})
            except Exception:  # noqa: BLE001 — a bug in job handling must not silently kill the worker loop
                _log("ERROR", f"unhandled exception while running job {job['job_id']}:\n{traceback.format_exc()}")
        else:
            time.sleep(POLL_INTERVAL_SECONDS)


if __name__ == "__main__":
    main()
