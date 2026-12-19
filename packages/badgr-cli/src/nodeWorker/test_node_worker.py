"""
Unit tests for node_worker.py's three additions to the customer_node BYO GPU
worker (see backend/customer_node_adapter.py / backend/node_routes.py for
the control-plane side of the same feature):
  - privileged/host diagnostic execution (docker flags only, no live docker)
  - hard timeout enforcement in the job-streaming loop
  - structured BADGR_RESULT= parsing

No real docker/network calls are made -- subprocess.Popen/run are stubbed.
"""
import json
import os
import subprocess
import sys
import time

import pytest

sys.path.insert(0, os.path.dirname(__file__))

import node_worker  # noqa: E402

# Saved before the autouse fixture below stubs these out, so tests that
# exercise the real implementations directly (not through _run_job) aren't
# silently testing the stub instead.
_real_docker_pull = node_worker._docker_pull
_real_verify_endpoint_locally = node_worker._verify_endpoint_locally


@pytest.fixture(autouse=True)
def _skip_disk_and_pull(monkeypatch):
    """Every _run_job test below exercises `docker run` behavior, not the
    preflight disk check or the pull step added for the clean-install PR —
    stub both to their trivial "already fine" outcome by default so those
    tests keep exercising just what they were written to exercise. Tests
    for the disk/pull behavior itself override these explicitly."""
    monkeypatch.setattr(node_worker, "_check_disk_space", lambda *a, **kw: (True, "999.0GB free"))
    monkeypatch.setattr(node_worker, "_docker_pull", lambda image, cancel_check: (True, False, "pulled"))


def test_parse_diagnostic_result_pass():
    log = "=== RESULT ===\nBADGR_RESULT=PASS\n"
    assert node_worker._parse_diagnostic_result(log) == "PASS"


def test_parse_diagnostic_result_fail():
    log = "some noise\nBADGR_RESULT=FAIL\nmore noise after\n"
    assert node_worker._parse_diagnostic_result(log) == "FAIL"


def test_parse_diagnostic_result_absent_for_ordinary_job():
    assert node_worker._parse_diagnostic_result("epoch 1/1 done\n") is None


def test_privileged_plan_adds_host_diagnostic_docker_flags(monkeypatch):
    captured_cmds = []

    class _FakeProc:
        pid = 4242
        returncode = 0
        stdout = None

        def poll(self):
            return 0

    def fake_popen(cmd, **kwargs):
        captured_cmds.append(cmd)
        return _FakeProc()

    def fake_run(cmd, **kwargs):
        captured_cmds.append(cmd)

        class _R:
            returncode = 0
        return _R()

    reports = []
    monkeypatch.setattr(node_worker.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(node_worker.subprocess, "run", fake_run)
    monkeypatch.setattr(node_worker, "_api", lambda *a, **kw: reports.append(kw) or {})

    node_worker._run_job(
        "https://x/v1", "key", "node_1", "job_1",
        {"image": "badgr/diagnostics:latest", "command": ["./nvlink_p2p_check.sh"], "privileged": True},
    )

    docker_cmd = captured_cmds[0]
    assert "--privileged" in docker_cmd
    assert "--pid=host" in docker_cmd
    assert "/dev:/dev" in docker_cmd


def test_ordinary_job_has_no_privileged_flags(monkeypatch):
    captured_cmds = []

    class _FakeProc:
        pid = 4242
        returncode = 0
        stdout = None

        def poll(self):
            return 0

    monkeypatch.setattr(node_worker.subprocess, "Popen", lambda cmd, **kw: captured_cmds.append(cmd) or _FakeProc())
    monkeypatch.setattr(node_worker, "_api", lambda *a, **kw: {})

    node_worker._run_job(
        "https://x/v1", "key", "node_1", "job_2",
        {"image": "python:3.11-slim", "command": ["python", "train.py"]},
    )

    assert "--privileged" not in captured_cmds[0]
    cmd = captured_cmds[0]
    assert "no-new-privileges" in cmd and "--pids-limit" in cmd          # ordinary jobs get the isolation flags


def test_nvidia_job_uses_gpus_all_flag_by_default(monkeypatch):
    captured_cmds = []

    class _FakeProc:
        pid = 4242
        returncode = 0
        stdout = None

        def poll(self):
            return 0

    monkeypatch.setattr(node_worker.subprocess, "Popen", lambda cmd, **kw: captured_cmds.append(cmd) or _FakeProc())
    monkeypatch.setattr(node_worker, "_api", lambda *a, **kw: {})

    node_worker._run_job(
        "https://x/v1", "key", "node_1", "job_4",
        {"image": "python:3.11-slim", "command": ["python", "train.py"]},
        "nvidia",
    )

    docker_cmd = captured_cmds[0]
    assert "--gpus" in docker_cmd and "all" in docker_cmd
    assert "--device=/dev/kfd" not in docker_cmd


def test_amd_job_uses_rocm_device_flags(monkeypatch):
    captured_cmds = []

    class _FakeProc:
        pid = 4242
        returncode = 0
        stdout = None

        def poll(self):
            return 0

    monkeypatch.setattr(node_worker.subprocess, "Popen", lambda cmd, **kw: captured_cmds.append(cmd) or _FakeProc())
    monkeypatch.setattr(node_worker, "_api", lambda *a, **kw: {})

    node_worker._run_job(
        "https://x/v1", "key", "node_1", "job_5",
        {"image": "rocm/vllm:latest", "command": ["python", "train.py"]},
        "amd",
    )

    docker_cmd = captured_cmds[0]
    assert "--device=/dev/kfd" in docker_cmd
    assert "--device=/dev/dri" in docker_cmd
    assert "--gpus" not in docker_cmd


def test_gpu_docker_args_defaults_to_nvidia_flag_when_vendor_unknown():
    assert node_worker._gpu_docker_args(None) == ["--gpus", "all"]


def test_mount_docker_args_builds_v_flags():
    args = node_worker._mount_docker_args([
        "/home/faisal/venvs/vllm:/opt/venv",
        "/home/faisal/.cache:/root/.cache:ro",
    ])
    assert args == [
        "-v", "/home/faisal/venvs/vllm:/opt/venv",
        "-v", "/home/faisal/.cache:/root/.cache:ro",
    ]


def test_mount_docker_args_empty_when_no_mounts():
    assert node_worker._mount_docker_args(None) == []
    assert node_worker._mount_docker_args([]) == []


def test_parse_mount_rejects_relative_path():
    import pytest
    with pytest.raises(ValueError):
        node_worker._parse_mount("relative/path:/container/path")


def test_parse_mount_rejects_malformed_spec():
    import pytest
    with pytest.raises(ValueError):
        node_worker._parse_mount("/only/one/path")


def test_run_check_paths_job_reports_real_local_existence(monkeypatch, tmp_path):
    reports = []
    monkeypatch.setattr(node_worker, "_api", lambda *a, **kw: reports.append(a[-1]) or {})

    real_dir = tmp_path / "exists"
    real_dir.mkdir()
    fake_dir = str(tmp_path / "does_not_exist")

    node_worker._run_check_paths_job(
        "https://x/v1", "key", "node_1", "job_paths_1",
        {"type": "check_paths", "paths": [str(real_dir), fake_dir]},
    )

    assert len(reports) == 1
    report = reports[0]
    assert report["status"] == "exited"
    results = json.loads(report["log_tail"])
    assert results[str(real_dir)] is True
    assert results[fake_dir] is False


def test_check_paths_job_never_touches_docker(monkeypatch):
    monkeypatch.setattr(node_worker.subprocess, "Popen", lambda *a, **kw: (_ for _ in ()).throw(AssertionError("must not shell out to docker")))
    monkeypatch.setattr(node_worker.subprocess, "run", lambda *a, **kw: (_ for _ in ()).throw(AssertionError("must not shell out to docker")))
    monkeypatch.setattr(node_worker, "_api", lambda *a, **kw: {})

    node_worker._run_check_paths_job("https://x/v1", "key", "node_1", "job_paths_2", {"type": "check_paths", "paths": ["/tmp"]})


def test_run_job_merges_per_job_plan_mounts_with_startup_mounts(monkeypatch):
    """badgr serve <script>'s own auto-detected host paths (plan["mounts"])
    must be additive to whatever this worker was started with (badgr node
    connect --mount), and deduped if the same path appears both ways."""
    captured_cmds = []

    class _FakeProc:
        pid = 4242
        returncode = 0
        stdout = None

        def poll(self):
            return 0

    monkeypatch.setattr(node_worker.subprocess, "Popen", lambda cmd, **kw: captured_cmds.append(cmd) or _FakeProc())
    monkeypatch.setattr(node_worker, "_api", lambda *a, **kw: {})

    node_worker._run_job(
        "https://x/v1", "key", "node_1", "job_7",
        {
            "image": "vllm/vllm-openai:latest", "command": ["python", "train.py"],
            "mounts": ["/sync/Models:/sync/Models:ro", "/home/faisal/venvs/vllm:/home/faisal/venvs/vllm"],
        },
        "nvidia",
        ["/home/faisal/venvs/vllm:/home/faisal/venvs/vllm"],  # already configured at connect time
    )

    docker_cmd = captured_cmds[0]
    assert docker_cmd.count("-v") == 2  # deduped, not 3
    assert "/sync/Models:/sync/Models:ro" in docker_cmd
    assert "/home/faisal/venvs/vllm:/home/faisal/venvs/vllm" in docker_cmd


def test_run_job_includes_configured_mounts_in_docker_command(monkeypatch):
    captured_cmds = []

    class _FakeProc:
        pid = 4242
        returncode = 0
        stdout = None

        def poll(self):
            return 0

    monkeypatch.setattr(node_worker.subprocess, "Popen", lambda cmd, **kw: captured_cmds.append(cmd) or _FakeProc())
    monkeypatch.setattr(node_worker, "_api", lambda *a, **kw: {})

    node_worker._run_job(
        "https://x/v1", "key", "node_1", "job_6",
        {"image": "vllm/vllm-openai:latest", "command": ["python", "-m", "vllm.entrypoints.openai.api_server"]},
        "nvidia",
        ["/home/faisal/vllm-src:/opt/vllm-src", "/sync/Models:/models:ro"],
    )

    docker_cmd = captured_cmds[0]
    assert "-v" in docker_cmd
    assert "/home/faisal/vllm-src:/opt/vllm-src" in docker_cmd
    assert "/sync/Models:/models:ro" in docker_cmd


def test_job_exceeding_max_runtime_is_killed_and_reported(monkeypatch):
    """A hung diagnostic must not wedge the worker forever -- the loop kills
    the named container once max_runtime_seconds elapses and reports a
    FAIL result rather than hanging indefinitely."""
    kill_calls = []

    class _FakeProc:
        pid = 4242
        returncode = None
        stdout = None

        def poll(self):
            return None  # never exits on its own -- simulates a hang

        def wait(self):
            self.returncode = -9

    fake_proc = _FakeProc()
    monkeypatch.setattr(node_worker.subprocess, "Popen", lambda cmd, **kw: fake_proc)
    monkeypatch.setattr(node_worker.subprocess, "run", lambda cmd, **kw: kill_calls.append(cmd))

    # Force the deadline to already be in the past on the very first loop
    # check, instead of sleeping in the test.
    clock = iter([1000.0, 1000.0, 2000.0])
    monkeypatch.setattr(node_worker.time, "monotonic", lambda: next(clock))

    reports = []
    monkeypatch.setattr(node_worker, "_api", lambda *a, **kw: reports.append(a[-1]) or {})

    node_worker._run_job(
        "https://x/v1", "key", "node_1", "job_3",
        {"image": "badgr/diagnostics:latest", "privileged": True, "max_runtime_seconds": 5},
    )

    assert any("badgr-job-job_3" in cmd for cmd in kill_calls)
    assert reports, "worker must report a status even on timeout"
    report = reports[0]
    assert report["status"] == "error"
    assert "timed out" in report["error"]
    assert report["result"] == "FAIL"


def test_run_job_fails_fast_on_insufficient_disk(monkeypatch):
    """Preflight disk check must reject before any docker pull/run call."""
    monkeypatch.setattr(node_worker, "_check_disk_space", lambda *a, **kw: (False, "only 1.0GB free, need at least 20GB"))
    monkeypatch.setattr(node_worker.subprocess, "Popen",
                         lambda *a, **kw: (_ for _ in ()).throw(AssertionError("must not pull/run without disk space")))

    reports = []
    monkeypatch.setattr(node_worker, "_api", lambda *a, **kw: reports.append(a[-1]) or {})

    node_worker._run_job("https://x/v1", "key", "node_1", "job_disk", {"image": "vllm/vllm-openai:v0.6.6"})

    assert reports[0]["status"] == "error"
    assert "disk" in reports[0]["error"]


def test_docker_pull_streams_and_succeeds(monkeypatch):
    lines = iter(["Pulling layer abc\n", "Pull complete\n", ""])

    class _FakeProc:
        returncode = 0
        stdout = type("S", (), {"readline": staticmethod(lambda: next(lines))})()
        calls = 0

        def poll(self):
            self.calls += 1
            return None if self.calls < 3 else 0

    fake = _FakeProc()
    monkeypatch.setattr(node_worker.subprocess, "Popen", lambda cmd, **kw: fake)

    ok, cancelled, detail = _real_docker_pull("vllm/vllm-openai:v0.6.6", lambda: False)
    assert ok is True
    assert cancelled is False


def test_docker_pull_cancelled_mid_pull(monkeypatch):
    class _FakeProc:
        returncode = None
        stdout = type("S", (), {"readline": staticmethod(lambda: "")})()

        def poll(self):
            return None  # never finishes on its own

        def kill(self):
            pass

        def wait(self):
            self.returncode = -9

    fake = _FakeProc()
    monkeypatch.setattr(node_worker.subprocess, "Popen", lambda cmd, **kw: fake)
    # First call seeds last_cancel_check; every call after jumps far enough
    # ahead to trip the CANCEL_POLL_SECONDS gate on the very next check.
    state = {"t": 0.0}

    def _clock():
        state["t"] += 1000.0
        return state["t"]
    monkeypatch.setattr(node_worker.time, "monotonic", _clock)

    ok, cancelled, detail = _real_docker_pull("vllm/vllm-openai:v0.6.6", lambda: True)
    assert cancelled is True
    assert ok is False


def test_verify_endpoint_locally_requires_canary_in_chat_response(monkeypatch):
    """Readiness alone (HTTP 200) must not be treated as success -- the
    chat-completions response body must actually contain the canary."""
    monkeypatch.setattr(node_worker, "_http_ok", lambda method, url, body=None, timeout=5.0, endpoint_api_key=None: (True, ""))

    class _FakeResp:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self):
            return json.dumps({"choices": [{"message": {"content": "I am not sure."}}]}).encode()

    monkeypatch.setattr(node_worker.urllib.request, "urlopen", lambda req, timeout=30.0: _FakeResp())

    ok, cancelled, detail = _real_verify_endpoint_locally(8000, "/v1/models", "smollm2-135m")
    assert ok is False
    assert cancelled is False
    assert "canary" in detail


def test_verify_endpoint_locally_passes_with_canary_in_response(monkeypatch):
    monkeypatch.setattr(node_worker, "_http_ok", lambda method, url, body=None, timeout=5.0, endpoint_api_key=None: (True, ""))

    class _FakeResp:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self):
            return json.dumps({"choices": [{"message": {"content": "BADGR_OK"}}]}).encode()

    monkeypatch.setattr(node_worker.urllib.request, "urlopen", lambda req, timeout=30.0: _FakeResp())

    ok, cancelled, detail = _real_verify_endpoint_locally(8000, "/v1/models", "smollm2-135m")
    assert ok is True


def test_extract_api_key_finds_flag_value():
    cmd = ["--model", "m", "--api-key", "bge_secret123", "--port", "8000"]
    assert node_worker._extract_api_key(cmd) == "bge_secret123"


def test_extract_api_key_none_when_flag_absent():
    assert node_worker._extract_api_key(["--model", "m"]) is None
    assert node_worker._extract_api_key([]) is None
    assert node_worker._extract_api_key(None) is None


def test_extract_api_key_none_when_flag_is_last_token():
    # Malformed/truncated command -- no value follows the flag.
    assert node_worker._extract_api_key(["--model", "m", "--api-key"]) is None


def test_verify_endpoint_locally_sends_bearer_token_on_readiness_and_inference_checks(monkeypatch):
    """Live-diagnosed: an endpoint launched with --api-key requires it on
    EVERY request. Readiness and inference-verification checks that omit
    it get a permanent HTTP 401 and this function times out reporting a
    healthy, correctly-serving endpoint as unverifiable."""
    seen_readiness_headers = {}
    seen_verify_headers = {}

    def fake_http_ok(method, url, body=None, timeout=5.0, endpoint_api_key=None):
        seen_readiness_headers["endpoint_api_key"] = endpoint_api_key
        return True, ""

    monkeypatch.setattr(node_worker, "_http_ok", fake_http_ok)

    class _FakeResp:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self):
            return json.dumps({"choices": [{"message": {"content": "BADGR_OK"}}]}).encode()

    def fake_urlopen(req, timeout=30.0):
        seen_verify_headers.update(req.headers)
        return _FakeResp()

    monkeypatch.setattr(node_worker.urllib.request, "urlopen", fake_urlopen)

    ok, cancelled, detail = _real_verify_endpoint_locally(
        8000, "/v1/models", "smollm2-135m", endpoint_api_key="bge_secret123",
    )
    assert ok is True
    assert seen_readiness_headers["endpoint_api_key"] == "bge_secret123"
    # urllib.request.Request title-cases header names it's given.
    assert seen_verify_headers.get("Authorization") == "Bearer bge_secret123"
    assert cancelled is False
    assert "BADGR_OK" in detail


def test_verify_endpoint_locally_bails_immediately_when_container_already_exited(monkeypatch):
    """Live-diagnosed: a vLLM launch-arg incompatibility (bfloat16 on a
    pre-Ampere GPU) crashes the container within seconds, but readiness
    used to poll HTTP blindly for the full timeout (~5 minutes) and then
    report a bare connection-refused -- no real crash reason ever reached
    the backend's failure classifier. Checking container liveness each
    poll must short-circuit that wait and surface the actual crash."""
    monkeypatch.setattr(node_worker, "_http_ok", lambda *a, **kw: (False, "connection refused"))
    monkeypatch.setattr(node_worker, "_container_crash_detail",
                         lambda name: "container exited (code 1) before becoming ready:\nRuntimeError: BFloat16 is only supported on GPUs with compute capability >= 8.0")
    ok, cancelled, detail = _real_verify_endpoint_locally(
        8000, "/v1/models", "smollm2-135m", container_name="badgr-job-x",
    )
    assert ok is False
    assert cancelled is False
    assert "BFloat16" in detail


def test_verify_endpoint_locally_keeps_polling_while_container_still_running(monkeypatch):
    calls = {"n": 0}

    def fake_http_ok(*a, **kw):
        calls["n"] += 1
        return (True, "") if calls["n"] >= 3 else (False, "not ready")

    monkeypatch.setattr(node_worker, "_http_ok", fake_http_ok)
    monkeypatch.setattr(node_worker, "_container_crash_detail", lambda name: None)
    monkeypatch.setattr(node_worker.time, "sleep", lambda s: None)
    ok, cancelled, detail = _real_verify_endpoint_locally(
        8000, "/v1/models", None, container_name="badgr-job-x",
    )
    assert ok is True
    assert cancelled is False


def test_container_crash_detail_returns_none_while_running(monkeypatch):
    monkeypatch.setattr(node_worker.subprocess, "run",
                         lambda cmd, **kw: _FakeRunResult(returncode=0, stdout="true|0\n"))
    assert node_worker._container_crash_detail("badgr-job-x") is None


def test_container_crash_detail_returns_none_when_container_not_found(monkeypatch):
    monkeypatch.setattr(node_worker.subprocess, "run", lambda cmd, **kw: _FakeRunResult(returncode=1, stdout=""))
    assert node_worker._container_crash_detail("badgr-job-x") is None


def test_container_crash_detail_includes_exit_code_and_log_tail_when_exited(monkeypatch):
    calls = []

    def fake_run(cmd, **kw):
        calls.append(cmd)
        if cmd[1] == "inspect":
            return _FakeRunResult(returncode=0, stdout="false|1\n")
        return _FakeRunResult(returncode=0, stdout="RuntimeError: BFloat16 is only supported on GPUs with compute capability >= 8.0\n", stderr="")

    monkeypatch.setattr(node_worker.subprocess, "run", fake_run)
    detail = node_worker._container_crash_detail("badgr-job-x")
    assert "code 1" in detail
    assert "BFloat16" in detail


def test_verify_endpoint_locally_cancellable_during_readiness(monkeypatch):
    monkeypatch.setattr(node_worker, "_http_ok", lambda *a, **kw: (False, "not ready"))
    monkeypatch.setattr(node_worker.time, "sleep", lambda s: None)
    state = {"t": 0.0}

    def _clock():
        state["t"] += 10.0
        return state["t"]
    monkeypatch.setattr(node_worker.time, "monotonic", _clock)

    ok, cancelled, detail = _real_verify_endpoint_locally(8000, "/v1/models", "smollm2-135m", cancel_check=lambda: True)
    assert cancelled is True
    assert ok is False


def test_kill_and_remove_calls_kill_then_rm(monkeypatch):
    calls = []
    monkeypatch.setattr(node_worker.subprocess, "run", lambda cmd, **kw: calls.append(cmd))
    node_worker._kill_and_remove("badgr-job-x")
    assert calls[0] == ["docker", "kill", "badgr-job-x"]
    assert calls[1] == ["docker", "rm", "-f", "badgr-job-x"]


class _FakeRunResult:
    def __init__(self, returncode=0, stdout="containerid123", stderr=""):
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


def test_run_endpoint_job_passes_docker_cmd_to_extract_api_key_not_undefined_command(monkeypatch):
    """Live-diagnosed regression: _run_endpoint_job's readiness/inference
    verification call referenced a bare `command` name that this function
    never receives (only `docker_cmd`, the full docker invocation) -- a
    NameError on every real endpoint launch that no test caught because
    nothing exercised _run_endpoint_job directly. docker_cmd already
    contains everything `command` would have (see _run_job, which appends
    the vLLM command onto docker_cmd), so extraction must read from it."""
    docker_cmd = ["docker", "run", "--name", "badgr-job-x", "-d", "image",
                  "--model", "m", "--api-key", "bge_secret123"]
    seen = {}

    def fake_verify(port, health_path, model, cancel_check=None, endpoint_api_key=None, container_name=None):
        seen["endpoint_api_key"] = endpoint_api_key
        return True, False, "ok"

    monkeypatch.setattr(node_worker, "_verify_endpoint_locally", fake_verify)
    monkeypatch.setattr(node_worker.subprocess, "run", lambda cmd, **kw: _FakeRunResult())
    # Once verified, _run_endpoint_job watches for cancellation forever by
    # design (see its docstring) -- force the first watch-loop iteration to
    # see cancel_requested=True so the call returns instead of blocking.
    monkeypatch.setattr(node_worker.time, "sleep", lambda s: None)
    monkeypatch.setattr(node_worker, "_is_cancel_requested", lambda *a, **kw: True)
    reports = []
    node_worker._run_endpoint_job(
        "http://base", "api-key", "node1", "job1", docker_cmd, "badgr-job-x",
        8000, "/v1/models", "m", lambda **kw: reports.append(kw),
    )
    assert seen["endpoint_api_key"] == "bge_secret123"
    assert reports[0]["status"] == "running"


def test_run_endpoint_job_clears_stale_same_name_container_before_launch(monkeypatch):
    """Live-diagnosed regression: a worker crash (or a same-job_id retry)
    between container-start and verification leaves a container occupying
    this job's name, so the next attempt fails with docker's "Conflict...
    already in use" instead of actually retrying. _run_endpoint_job must
    proactively clear any stale container by this name before every
    docker run, not only on its own cleanup path."""
    calls = []
    monkeypatch.setattr(node_worker, "_kill_and_remove", lambda name: calls.append(("kill_and_remove", name)))
    monkeypatch.setattr(node_worker.subprocess, "run",
                         lambda cmd, **kw: calls.append(("run", cmd)) or _FakeRunResult())
    monkeypatch.setattr(node_worker, "_verify_endpoint_locally", lambda *a, **kw: (True, False, "ok"))
    # See the sibling test above: the post-verification watch loop blocks
    # forever by design unless cancellation is observed.
    monkeypatch.setattr(node_worker.time, "sleep", lambda s: None)
    monkeypatch.setattr(node_worker, "_is_cancel_requested", lambda *a, **kw: True)
    node_worker._run_endpoint_job(
        "http://base", "api-key", "node1", "job1", ["docker", "run", "--name", "badgr-job-x"],
        "badgr-job-x", 8000, "/v1/models", "m", lambda **kw: None,
    )
    assert calls[0] == ("kill_and_remove", "badgr-job-x")
    assert calls[1][0] == "run"


def test_logged_docker_command_never_contains_env_values():
    cmd = ["docker", "run", "-e", "ANTHROPIC_API_KEY=badgr_agent_job1.secrettoken", "-e", "PLAIN=1", "--name", "x", "img"]
    logged = " ".join(node_worker._redact_docker_env(cmd))
    assert "secrettoken" not in logged and "PLAIN=1" not in logged
    assert "ANTHROPIC_API_KEY=***" in logged and "PLAIN=***" in logged
    assert "--name x img" in logged
    assert cmd[3].endswith("secrettoken")  # the real command is untouched


def test_isolation_flags_apply_to_ordinary_containers_only():
    assert node_worker._isolation_docker_args(False) == ["--security-opt", "no-new-privileges", "--pids-limit", "4096"]
    assert node_worker._isolation_docker_args(True) == []               # the host-diagnostics container keeps its own flags


def test_device_protection_finishes_accepted_job_then_pauses_and_recovers(monkeypatch, tmp_path):
    marker = tmp_path / "admission.block"
    node_id = "node_local"
    work_file = tmp_path / f"work-{node_id}.json"
    events = []
    monkeypatch.setenv("BADGR_CONNECT_DIR", str(tmp_path))
    monkeypatch.setattr(sys, "argv", ["node_worker.py", "--node-id", node_id, "--api-key", "test"])
    monkeypatch.setattr(node_worker, "_detect_gpu_vendor", lambda: None)
    monkeypatch.setattr(node_worker.time, "time", lambda: 100)

    def api(_base, _key, method, _path, body=None):
        if method == "POST":
            events.append(("heartbeat", body["paused_by_device_protection"]))
            return {}
        assert not marker.exists()
        events.append("poll")
        return {"job_id": "job_accepted"} if events.count("poll") == 1 else {}

    def run_job(*args):
        assert json.loads(work_file.read_text())["job_id"] == "job_accepted"
        marker.touch()
        events.append("finished")

    def sleep(_duration):
        if marker.exists():
            assert json.loads(work_file.read_text())["job_id"] is None
            marker.unlink()
        else:
            raise KeyboardInterrupt

    monkeypatch.setattr(node_worker, "_api", api)
    monkeypatch.setattr(node_worker, "_run_job", run_job)
    monkeypatch.setattr(node_worker.time, "sleep", sleep)
    with pytest.raises(KeyboardInterrupt):
        node_worker.main()
    assert events == [
        ("heartbeat", False), "poll", "finished",
        ("heartbeat", True), ("heartbeat", False), "poll",
    ]


def test_research_jobs_get_no_host_mounts_and_drop_capabilities():
    startup = ["/data:/data"]
    assert node_worker._job_mounts({}, startup) == startup                                   # commercial jobs unchanged
    assert node_worker._job_mounts({"mounts": ["/x:/x"]}, startup) == ["/data:/data", "/x:/x"]
    assert node_worker._job_mounts({"research": True, "mounts": ["/x:/x"]}, startup) == []   # donor paths never reach research
    assert node_worker._isolation_docker_args(False, True) == [
        "--security-opt", "no-new-privileges", "--pids-limit", "4096", "--cap-drop", "ALL", "--network", "none"]
    assert node_worker._isolation_docker_args(False) == ["--security-opt", "no-new-privileges", "--pids-limit", "4096"]


def test_worker_advertises_research_isolation_in_its_heartbeat():
    import inspect
    assert node_worker.RESEARCH_ISOLATION_LEVEL >= 2
    assert '"research_isolation": RESEARCH_ISOLATION_LEVEL' in inspect.getsource(node_worker.main)


@pytest.mark.parametrize("trigger", ["runtime_limit", "cancel"])
def test_a_silent_container_is_still_stopped(monkeypatch, trigger):
    """A container that prints nothing must not hide the runtime limit or a cancel behind a blocking log read.
    Uses a real silent child process in place of `docker run`."""
    real_popen = subprocess.Popen
    children = []

    def fake_popen(cmd, **kwargs):
        children.append(real_popen([sys.executable, "-c", "import time; time.sleep(30)"], **kwargs))
        return children[-1]

    reports = []
    monkeypatch.setattr(node_worker.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(node_worker.subprocess, "run", lambda cmd, **kw: children[-1].kill())  # `docker kill`
    monkeypatch.setattr(node_worker, "_api", lambda *a, **kw: reports.append(a[-1]) or {})
    monkeypatch.setattr(node_worker, "CANCEL_POLL_SECONDS", 0)
    polls = []   # the cancel arrives on the second poll, after the loop has already started reading
    monkeypatch.setattr(node_worker, "_is_cancel_requested",
                        lambda *a: trigger == "cancel" and bool(polls.append(1) or len(polls) > 1))

    started = time.monotonic()
    node_worker._run_job("https://x/v1", "key", "node_1", "job_silent",
                         {"image": "img", "max_runtime_seconds": 2 if trigger == "runtime_limit" else 60})

    assert time.monotonic() - started < 15
    assert reports[-1]["status"] == ("cancelled" if trigger == "cancel" else "error")


def test_container_output_reaches_the_report(monkeypatch):
    real_popen = subprocess.Popen
    monkeypatch.setattr(node_worker.subprocess, "Popen", lambda cmd, **kw: real_popen(
        [sys.executable, "-c", "print('hello'); print('BADGR_RESULT=PASS')"], **kw))
    reports = []
    monkeypatch.setattr(node_worker, "_api", lambda *a, **kw: reports.append(a[-1]) or {})

    node_worker._run_job("https://x/v1", "key", "node_1", "job_out", {"image": "img"})

    assert reports[-1]["status"] == "exited"
    assert "hello" in reports[-1]["log_tail"]
    assert reports[-1]["result"] == "PASS"


def test_read_emergency_reports_state_without_process_names(tmp_path):
    assert node_worker._read_emergency(tmp_path) == {}                       # no Connect installation
    status = tmp_path / "status.json"
    status.write_text(json.dumps({"emergency": {"active": 0, "result": "", "action": "none", "reason": "", "helped": 0,
                                                "started": 0, "previous_session": 0}}))
    assert node_worker._read_emergency(tmp_path) == {}                       # idle: nothing to report
    status.write_text(json.dumps({"emergency": {"active": 1, "result": "paused", "action": "pause",
                                                "reason": "sustained critical pressure", "helped": 0, "started": 5,
                                                "previous_session": 0, "target": "ffmpeg"}}))
    seen = node_worker._read_emergency(tmp_path)
    assert seen["active"] == 1 and seen["result"] == "paused" and "target" not in seen
    status.write_text(json.dumps({"emergency": {"active": 0, "result": "", "previous_session": 1}}))
    assert node_worker._read_emergency(tmp_path)["previous_session"] == 1   # reported after a reboot
    status.write_text("{broken")
    assert node_worker._read_emergency(tmp_path) == {}
