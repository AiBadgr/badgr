import json
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

import agent


def test_pressure_during_accepted_work_defers_fetch_until_recovery(monkeypatch, tmp_path):
    marker = tmp_path / "admission.block"
    state = tmp_path / "supplier-worker_local.json"
    events = []
    monkeypatch.setenv("BADGR_CONNECT_DIR", str(tmp_path))
    monkeypatch.setattr(agent, "WORKER_ID", "worker_local")
    monkeypatch.setattr(agent.time, "time", lambda: 100)

    def heartbeat(paused):
        events.append(("heartbeat", paused))
        return True

    def post(url, **kwargs):
        assert url.endswith("/worker/fetch-job")
        assert not marker.exists()
        assert kwargs["json"]["worker_id"] == "worker_local"
        events.append("fetch")
        job = {"job_id": "job_accepted", "prompt": "test"} if events.count("fetch") == 1 else {}
        return SimpleNamespace(status_code=200, json=lambda: job)

    def notification(**_kwargs):
        if marker.exists():
            assert json.loads(state.read_text())["job_id"] is None
            marker.unlink()
        elif events.count("fetch") == 2:
            raise KeyboardInterrupt
        return {"type": "message", "data": "job_accepted"}

    def run_model(*_args, **_kwargs):
        assert json.loads(state.read_text())["job_id"] == "job_accepted"
        marker.touch()
        return "done"

    submit = Mock(return_value=True)
    monkeypatch.setattr(agent, "send_heartbeat", heartbeat)
    monkeypatch.setattr(agent, "get_http_session", lambda: SimpleNamespace(post=post))
    monkeypatch.setattr(agent, "run_model", run_model)
    monkeypatch.setattr(agent, "submit_result", submit)
    with pytest.raises(KeyboardInterrupt):
        agent.serve_jobs(SimpleNamespace(get_message=notification))

    submit.assert_called_once_with("job_accepted", "done")
    assert events == [
        ("heartbeat", False), "fetch", ("heartbeat", True),
        ("heartbeat", False), "fetch",
    ]


def test_fetch_does_not_make_a_request_when_blocked(monkeypatch, tmp_path):
    monkeypatch.setenv("BADGR_CONNECT_DIR", str(tmp_path))
    (tmp_path / "admission.block").touch()
    session = Mock()
    monkeypatch.setattr(agent, "get_http_session", session)
    assert agent.fetch_job() == {}
    session.assert_not_called()


def test_managed_worker_polls_without_redis(monkeypatch, tmp_path):
    events = []
    monkeypatch.setenv("BADGR_CONNECT_DIR", str(tmp_path))
    monkeypatch.setattr(agent, "send_heartbeat", lambda paused: events.append(paused) or True)
    monkeypatch.setattr(agent, "fetch_job", lambda: events.append("fetch") or {})

    def stop(_seconds):
        raise KeyboardInterrupt

    monkeypatch.setattr(agent.time, "sleep", stop)
    with pytest.raises(KeyboardInterrupt):
        agent.serve_jobs(None)
    assert events == [False, "fetch"]


def test_model_load_failure_never_becomes_an_echoed_result(monkeypatch):
    monkeypatch.setattr(agent, "MODEL_NAME", "org/model")
    monkeypatch.setattr(agent, "_model", None)
    with pytest.raises(RuntimeError):
        agent.run_model("customer prompt")

    monkeypatch.setattr(agent, "check_backend_connectivity", lambda: True)
    monkeypatch.setattr(agent, "register_worker", lambda: True)
    monkeypatch.setattr(agent, "load_model", Mock(side_effect=OSError("gated repo")))
    serve = Mock()
    monkeypatch.setattr(agent, "serve_jobs", serve)
    with pytest.raises(SystemExit):
        agent.main()
    serve.assert_not_called()


@pytest.mark.parametrize("memory,token,expected", [
    (0, None, "microsoft/Phi-3.5-mini-instruct"), (8, None, "microsoft/Phi-3.5-mini-instruct"),
    (12, None, "mistralai/Mistral-7B-Instruct-v0.3"), (24, None, "mistralai/Mistral-7B-Instruct-v0.3"),
    (24, "hf_token", "meta-llama/Llama-3.1-8B-Instruct"),
])
def test_the_default_model_is_one_the_machine_can_download(monkeypatch, memory, token, expected):
    monkeypatch.setattr(agent, "get_gpu_memory_gb", lambda: memory)
    for name in ("HF_TOKEN", "HUGGING_FACE_HUB_TOKEN"):
        monkeypatch.delenv(name, raising=False)
    if token:
        monkeypatch.setenv("HF_TOKEN", token)
    assert agent.auto_select_model_by_gpu() == expected
