"""mantis CLI: argument handling, inputs, discovery, credentials, device flow, and the app workflow against a fake backend."""

from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest

from app.mantis_cli import commands, config, credentials, github_auth
from app.mantis_cli.app_client import SESSION_COOKIE, AppClient, AppError
from app.mantis_cli.config import AppLocation
from app.mantis_cli.main import run_cli


@pytest.fixture(autouse=True)
def isolated_home(tmp_path, monkeypatch):
    monkeypatch.setenv("MANTIS_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("MANTIS_CREDENTIAL_STORE", "file")
    monkeypatch.delenv("MANTIS_URL", raising=False)
    return tmp_path / "home"


# ------------------------------------------------------------------------------------------------ arguments
@pytest.mark.parametrize("argv, code", [
    ([], 0), (["-help"], 0), (["--help"], 0), (["-h"], 0),
    (["-r"], 2),                       # no documents
    (["-auth", "-tel"], 2),            # two commands
    (["-d", "x"], 2),                  # no command
    (["-tel", "-d", "x"], 2),          # -d belongs to -r
    (["-bogus"], 2),
])
def test_arguments(argv, code, capsys):
    if code == 2 and argv == ["-bogus"]:
        with pytest.raises(SystemExit) as e:
            run_cli(argv)
        assert e.value.code == 2
    else:
        assert run_cli(argv) == code
    out = capsys.readouterr()
    assert "mantis" in (out.out + out.err)


def test_help_lists_every_command(capsys):
    run_cli(["-help"])
    text = capsys.readouterr().out
    for cmd in ("mantis -auth", "mantis -r -d", "mantis -simple -r", "mantis -tel", "mantis -help"):
        assert cmd in text


def test_simple_without_r_is_a_run(monkeypatch):
    called = {}
    monkeypatch.setattr(commands, "cmd_run_simple", lambda d, g, o: called.update(d=d, g=g) or 0)
    assert run_cli(["-simple", "-d", "a.pdf", "-gr", "g.csv"]) == 0
    assert called == {"d": ["a.pdf"], "g": "g.csv"}


def test_commands_need_auth_first(capsys):
    assert run_cli(["-tel"]) == 1
    assert "mantis -auth" in capsys.readouterr().out


# ------------------------------------------------------------------------------------------------ inputs
def test_collect_documents_filters_folder(tmp_path):
    d = tmp_path / "docs"
    d.mkdir()
    (d / "a.pdf").write_bytes(b"%PDF-1.4")
    (d / "b.txt").write_text("aviso")
    (d / "empty.pdf").write_bytes(b"")
    (d / "tool.exe").write_bytes(b"MZ")
    (d / ".hidden.pdf").write_bytes(b"%PDF")
    (d / "sub").mkdir()
    (d / "sub" / "c.pdf").write_bytes(b"%PDF")
    files = commands.collect_documents([str(d), str(d / "a.pdf")])
    assert [f.name for f in files] == ["a.pdf", "b.txt"]


def test_collect_documents_errors(tmp_path):
    with pytest.raises(commands.CliError) as e:
        commands.collect_documents([str(tmp_path / "missing")])
    assert e.value.code == 2
    (tmp_path / "x.exe").write_bytes(b"MZ")
    with pytest.raises(commands.CliError):
        commands.collect_documents([str(tmp_path / "x.exe")])


# ------------------------------------------------------------------------------------------------ discovery
def test_app_candidates_order(isolated_home, monkeypatch):
    isolated_home.mkdir(parents=True)
    (isolated_home / "app.json").write_text(json.dumps({"url": "http://localhost:5123/"}))
    monkeypatch.setenv("MANTIS_URL", "http://env:1")
    urls = [c.url for c in config.app_candidates("http://flag:2/")]
    assert urls == ["http://flag:2", "http://env:1", "http://localhost:5123", config.PRODUCTION_STYLE_URL]


def test_find_uses_first_answering_candidate(isolated_home):
    isolated_home.mkdir(parents=True)
    (isolated_home / "app.json").write_text(json.dumps({"url": "http://dev:1"}))

    def handler(req: httpx.Request):
        if req.url.host == "dev":
            return httpx.Response(200, json={"mode": "Dev"})
        raise httpx.ConnectError("refused", request=req)

    app = AppClient.find(transport=httpx.MockTransport(handler))
    assert app.url == "http://dev:1"


def test_find_does_not_replace_an_explicit_url():
    def handler(req):
        if req.url.host == "localhost":
            return httpx.Response(200, json={"mode": "Prod"})
        raise httpx.ConnectError("refused", request=req)

    with pytest.raises(AppError) as e:
        AppClient.find("http://wrong:9", transport=httpx.MockTransport(handler))
    assert "wrong:9" in str(e.value)


# ------------------------------------------------------------------------------------------------ credentials
def test_credentials_file_store(isolated_home):
    assert credentials.load_github() is None
    credentials.save_session("old")
    credentials.save_github("gho_x", "octo")
    assert credentials.load_github()["login"] == "octo"
    assert credentials.load_session() is None  # a new sign-in drops the old app session
    credentials.save_session("cookie")
    assert credentials.load_session() == "cookie"
    assert (isolated_home / "credentials.json").exists()


# ------------------------------------------------------------------------------------------------ device flow
def test_device_flow_polls_until_authorized():
    answers = iter([{"error": "authorization_pending"}, {"error": "slow_down", "interval": 10},
                    {"access_token": "gho_token"}])

    def handler(req: httpx.Request):
        if req.url.path == "/login/device/code":
            return httpx.Response(200, json={"device_code": "dc", "user_code": "ABCD-1234",
                                             "verification_uri": "https://github.com/login/device", "expires_in": 900, "interval": 5})
        return httpx.Response(200, json=next(answers))

    http = httpx.Client(transport=httpx.MockTransport(handler))
    code = github_auth.start("cid", http)
    assert code.user_code == "ABCD-1234"
    waits: list[float] = []
    assert github_auth.wait_for_token("cid", code, http, sleep=waits.append, clock=lambda: 0.0) == "gho_token"
    assert waits == [5, 5, 10]  # slow_down raises the interval


@pytest.mark.parametrize("error, text", [("expired_token", "expired"), ("access_denied", "cancelled")])
def test_device_flow_failures(error, text):
    http = httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(200, json={"error": error})))
    code = github_auth.DeviceCode("dc", "U", "uri", 900, 1)
    with pytest.raises(github_auth.AuthError) as e:
        github_auth.wait_for_token("cid", code, http, sleep=lambda s: None, clock=lambda: 0.0)
    assert text in str(e.value)


# ------------------------------------------------------------------------------------------------ fake backend
class FakeApp:
    """Just enough of the Mantis backend for the CLI workflow."""

    def __init__(self, settings: dict | None = None, copilot_ok: bool = True, models_profile: str = "Local"):
        self.cookie = "session-1"
        self.settings = settings or {"pipelineMode": "hybrid", "useCopilot": True, "policyProfile": "case",
                                     "models": {"classify": "", "extract": "", "investigate": "", "local_extract": ""}}
        self.copilot_ok = copilot_ok
        self.models_profile = models_profile
        self.polls = 0
        self.started: dict | None = None
        self.cancelled = False
        self.posts_without_header = 0

    def authed(self, req: httpx.Request) -> bool:
        return f"{SESSION_COOKIE}={self.cookie}" in req.headers.get("cookie", "")

    def __call__(self, req: httpx.Request) -> httpx.Response:
        p = req.url.path
        if req.method != "GET" and req.headers.get("x-cae-client") != "cli":
            self.posts_without_header += 1
            return httpx.Response(400, json={"error": "Missing X-CAE-Client header"})
        if p == "/api/status":
            return httpx.Response(200, json={"mode": "Dev", "models": self.models_profile, "worker": {
                "status": "ok", "model": "llama3.1:8b", "ollama_models": ["llama3.1:8b"]}})
        if p == "/api/auth/pat":
            assert json.loads(req.content)["token"] == "gho_token"
            return httpx.Response(200, json={"status": "authorized", "login": "octo"},
                                  headers={"set-cookie": f"{SESSION_COOKIE}={self.cookie}; path=/; httponly"})
        if p == "/api/auth/me":
            if not self.authed(req):
                return httpx.Response(200, json={"authenticated": False})
            return httpx.Response(200, json={"authenticated": True, "login": "octo", "copilot": {
                "ok": self.copilot_ok, "detail": "ok" if self.copilot_ok else "no Copilot seat", "models": ["gpt-6-sol", "claude-sonnet-5.5"]}})
        if not self.authed(req):
            return httpx.Response(401)
        if p == "/api/me/settings":
            return httpx.Response(200, json={"saved": True, "settings": self.settings})
        if p == "/api/documents":
            return httpx.Response(200, json=[{"id": "doc-1", "fileName": "a.pdf", "duplicate": False},
                                             {"fileName": "b.txt", "error": "File too large"}])
        if p == "/api/golden-sets":
            return httpx.Response(200, json={"id": "gs-1", "name": "golden", "version": 2, "rows": 3, "valid": True})
        if p == "/api/runs" and req.method == "POST":
            self.started = json.loads(req.content)
            return httpx.Response(200, json={"id": "run-1", "shortId": "abc123", "status": "running"})
        if p == "/api/runs/run-1":
            self.polls += 1
            done = self.polls >= 2
            return httpx.Response(200, json={
                "id": "run-1", "shortId": "abc123", "status": "completed" if done else "running",
                "steps": [{"documentName": "a.pdf", "stage": "parse", "status": "success", "durationMs": 12, "message": "ok"}],
                "documents": [{"fileName": "a.pdf", "decision": "AUTO_APPROVED" if done else None}],
                "records": [{"documentName": "a.pdf", "eventType": "JCP", "decision": "AUTO_APPROVED", "priority": None,
                             "documentConfidence": 0.97}] if done else [],
                "artifacts": [{"name": "exceptions_report.md"}, {"name": "record_a.json"}] if done else []})
        if p.startswith("/api/runs/run-1/artifacts/"):
            return httpx.Response(200, content=f"content of {p.rsplit('/', 1)[1]}".encode())
        if p == "/api/runs/run-1/cancel":
            self.cancelled = True
            return httpx.Response(200, json={})
        if p == "/api/telemetry/runs":
            assert req.url.params.get("mine") == "true"
            return httpx.Response(200, json=[{"id": "run-1", "shortId": "abc123", "createdAt": "2026-11-05T12:00:00Z",
                                              "status": "completed", "documents": 1, "pipelineMode": "hybrid"}])
        if p == "/api/telemetry/summary":
            return httpx.Response(200, json={
                "documents": {"total": 1, "processed": 1, "done": 1, "inReview": 0, "byDecision": {"AUTO_APPROVED": 1},
                              "byEventType": {"JCP": 1}, "investigated": 0},
                "quality": {"fieldsTotal": 10, "confident": 9, "uncertain": 1, "confidentPct": 90.0, "uncertainPct": 10.0,
                            "humanCorrected": 0, "correctedPct": 0.0, "humanConfirmed": 0},
                "timing": {"processing": {"count": 1, "avgMs": 1500, "p50Ms": 1500, "p90Ms": 1500},
                           "byStage": [{"stage": "parse", "stat": {"count": 1, "avgMs": 120}}]},
                "usage": {"total": {"calls": 2, "inputTokens": 1000, "outputTokens": 200, "aiCredits": 0.5, "estUsd": 0.02},
                          "byModel": [{"key": "gpt-6-sol", "provider": "copilot", "calls": 2, "estUsd": 0.02}]},
                "costPerDocument": {"allDocuments": 0.02, "investigatedOnly": None, "aiCreditsPerDocument": 0.5}})
        if p == "/api/telemetry/documents":
            return httpx.Response(200, json=[{"documentName": "a.pdf", "eventType": "JCP", "decision": "AUTO_APPROVED",
                                              "reviewState": "none", "fieldsConfident": 9, "fieldsTotal": 10,
                                              "aiCredits": 0.5, "processingMs": 1500}])
        return httpx.Response(404, json={"error": f"no route {req.method} {p}"})


@pytest.fixture
def signed_in():
    credentials.save_github("gho_token", "octo")


def _use_fake(monkeypatch, fake: FakeApp):
    monkeypatch.setattr(commands.AppClient, "find", classmethod(
        lambda cls, url=None, transport=None: cls(AppLocation("http://app", "test"), transport=httpx.MockTransport(fake))))
    monkeypatch.setattr(commands.time, "sleep", lambda s: None)


def test_run_through_the_app(tmp_path, monkeypatch, signed_in, capsys):
    fake = FakeApp(settings={"pipelineMode": "copilot", "useCopilot": True, "policyProfile": "strict",
                             "models": {"classify": "gpt-6-sol", "extract": "", "investigate": "claude-sonnet-5.5"}})
    _use_fake(monkeypatch, fake)
    docs = tmp_path / "docs"
    docs.mkdir()
    (docs / "a.pdf").write_bytes(b"%PDF-1.4")
    (docs / "b.txt").write_text("x")
    golden = tmp_path / "golden.csv"
    golden.write_text("Emissor;CNPJ\n")
    out = tmp_path / "out"

    assert commands.cmd_run_app([str(docs)], str(golden), str(out), None) == 0
    assert fake.posts_without_header == 0
    assert fake.started == {"documentIds": ["doc-1"], "goldenSetId": "gs-1", "policyProfile": "strict", "useCopilot": True,
                            "pipelineMode": "copilot", "models": {"classify": "gpt-6-sol", "investigate": "claude-sonnet-5.5"}}
    assert (out / "exceptions_report.md").read_text() == "content of exceptions_report.md"
    assert (out / "record_a.json").exists()
    assert credentials.load_session() == "session-1"
    assert config.load_settings_cache()["settings"]["policyProfile"] == "strict"  # cached for -simple
    text = capsys.readouterr().out
    assert "b.txt: File too large" in text and "AUTO_APPROVED" in text and "abc123 completed" in text


def test_run_reuses_saved_session(tmp_path, monkeypatch, signed_in):
    fake = FakeApp()
    _use_fake(monkeypatch, fake)
    credentials.save_session("session-1")
    (tmp_path / "a.pdf").write_bytes(b"%PDF")
    signins = []
    monkeypatch.setattr(AppClient, "sign_in", lambda self, token: signins.append(token))
    assert commands.cmd_run_app([str(tmp_path / "a.pdf")], None, str(tmp_path / "o"), None) == 0
    assert signins == []
    assert fake.started["goldenSetId"] is None  # without -gr: the app's active set


@pytest.mark.parametrize("fake, needle", [
    (FakeApp(settings={"pipelineMode": "copilot", "useCopilot": True, "policyProfile": "case", "models": {}}, copilot_ok=False),
     "Copilot is not available"),
    (FakeApp(models_profile="Copilot"), "without local models"),
    (FakeApp(settings={"pipelineMode": "copilot", "useCopilot": False, "policyProfile": "case", "models": {"extract": "nope-1"}}),
     "extract model 'nope-1' is not available"),
    (FakeApp(settings={"pipelineMode": "hybrid", "useCopilot": False, "policyProfile": "case", "models": {"local_extract": "qwen9"}}),
     "ollama pull qwen9"),
])
def test_run_checks_model_availability(tmp_path, monkeypatch, signed_in, fake, needle):
    _use_fake(monkeypatch, fake)
    (tmp_path / "a.pdf").write_bytes(b"%PDF")
    with pytest.raises(commands.CliError) as e:
        commands.cmd_run_app([str(tmp_path / "a.pdf")], None, None, None)
    assert needle in str(e.value)
    assert fake.started is None  # nothing uploaded or started


def test_ctrl_c_cancels_the_run(tmp_path, monkeypatch, signed_in):
    fake = FakeApp()
    _use_fake(monkeypatch, fake)

    def interrupt(_):
        raise KeyboardInterrupt

    monkeypatch.setattr(commands.time, "sleep", interrupt)
    (tmp_path / "a.pdf").write_bytes(b"%PDF")
    with pytest.raises(commands.CliError) as e:
        commands.cmd_run_app([str(tmp_path / "a.pdf")], None, None, None)
    assert e.value.code == 130 and fake.cancelled


def test_telemetry_of_my_run(monkeypatch, signed_in, capsys):
    _use_fake(monkeypatch, FakeApp())
    assert commands.cmd_telemetry("1", None) == 0
    text = capsys.readouterr().out
    for needle in ("Run abc123", "AUTO_APPROVED 1", "confident 9 (90.0%)", "avg 1.5 s", "est. $0.0200", "gpt-6-sol"):
        assert needle in text


def test_telemetry_needs_a_choice_without_a_terminal(monkeypatch, signed_in):
    _use_fake(monkeypatch, FakeApp())
    monkeypatch.setattr(commands.sys.stdin, "isatty", lambda: False)
    with pytest.raises(commands.CliError) as e:
        commands.cmd_telemetry(None, None)
    assert "mantis -tel <number or run id>" in str(e.value)


def test_simple_needs_golden_records(tmp_path, signed_in):
    (tmp_path / "a.pdf").write_bytes(b"%PDF")
    with pytest.raises(commands.CliError) as e:
        commands.cmd_run_simple([str(tmp_path / "a.pdf")], None, None)
    assert "-gr" in str(e.value)


def test_relative_paths_resolve_against_the_current_folder(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    Path("notices").mkdir()
    Path("notices/a.pdf").write_bytes(b"%PDF")
    assert commands.collect_documents(["notices"]) == [(tmp_path / "notices" / "a.pdf").resolve()]
