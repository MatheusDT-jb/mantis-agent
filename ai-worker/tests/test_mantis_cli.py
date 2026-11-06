"""mantis CLI: arguments, inputs, discovery, credentials, the GitHub and Mantis device flows, token renewal, and the
app workflow against a fake backend that speaks OAuth (planning/12-accounts-oauth.md §7)."""

from __future__ import annotations

import json
import time
from pathlib import Path
from urllib.parse import parse_qs

import httpx
import pytest

from app.mantis_cli import commands, config, credentials, device_flow, github_auth, mantis_oauth
from app.mantis_cli.app_client import AppClient, AppError
from app.mantis_cli.config import AppLocation
from app.mantis_cli.main import run_cli


@pytest.fixture(autouse=True)
def isolated_home(tmp_path, monkeypatch):
    monkeypatch.setenv("MANTIS_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("MANTIS_CREDENTIAL_STORE", "file")
    monkeypatch.delenv("MANTIS_URL", raising=False)
    monkeypatch.setattr(device_flow.time, "sleep", lambda s: None)
    monkeypatch.setattr(commands.time, "sleep", lambda s: None)
    return tmp_path / "home"


def _terminal(monkeypatch, interactive: bool) -> None:
    monkeypatch.setattr(commands.sys.stdin, "isatty", lambda: interactive)


# ------------------------------------------------------------------------------------------------ arguments
@pytest.mark.parametrize("argv, code", [
    ([], 0), (["-help"], 0), (["--help"], 0), (["-h"], 0),
    (["-r"], 2),                              # no documents
    (["-auth", "-tel"], 2),                   # two commands
    (["-d", "x"], 2),                         # no command
    (["-tel", "-d", "x"], 2),                 # -d belongs to -r
    (["-simple", "-tel"], 2),                 # -simple never reaches the app
    (["-r", "-d", "x", "--model", "m"], 2),   # --model only with -simple -r
    (["-auth", "--no-check"], 2),
    (["-r", "-d", "x", "--new"], 2),          # --new needs -in
    (["-runs", "-in", "x"], 2),               # -in goes with -r
    (["-simple", "-r", "-d", "x", "-in", "y"], 2),
    (["-simple", "-runs"], 2),
    (["-auth", "--execution", "2"], 2),       # --execution goes with -tel
])
def test_arguments(argv, code, capsys):
    assert run_cli(argv) == code
    out = capsys.readouterr()
    assert "mantis" in (out.out + out.err)


def test_unknown_option():
    with pytest.raises(SystemExit) as e:
        run_cli(["-bogus"])
    assert e.value.code == 2


def test_help_lists_every_command(capsys):
    run_cli(["-help"])
    text = capsys.readouterr().out
    for cmd in ("mantis -auth", "mantis -r -d", "mantis -runs", "mantis -tel", "mantis -logout", "mantis -simple -auth",
                "mantis -simple -r", "mantis -simple -logout", "mantis -help", "--model", "--no-check", "-in", "--new", "--execution"):
        assert cmd in text


def test_simple_options_reach_the_command(monkeypatch):
    called = {}
    monkeypatch.setattr(commands, "cmd_run_simple", lambda d, g, o, **kw: called.update(d=d, g=g, **kw) or 0)
    assert run_cli(["-simple", "-d", "a.pdf", "-gr", "g.csv", "--model", "gpt-6-sol", "--policy", "production", "--no-check"]) == 0
    assert called == {"d": ["a.pdf"], "g": "g.csv", "model": "gpt-6-sol", "policy": "production", "investigate": False}


@pytest.mark.parametrize("argv, target", [(["-simple", "-auth"], "cmd_simple_auth"), (["-simple", "-logout"], "cmd_simple_logout"),
                                          (["-logout"], "cmd_logout"), (["-auth"], "cmd_auth"), (["-runs"], "cmd_runs")])
def test_commands_are_routed(monkeypatch, argv, target):
    seen = []
    monkeypatch.setattr(commands, target, lambda *a, **k: seen.append(target) or 0)
    assert run_cli(argv) == 0 and seen == [target]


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


def test_app_limit_skips_large_files_and_stops_when_none_fit(tmp_path):
    small, big = tmp_path / "small.pdf", tmp_path / "big.pdf"
    small.write_bytes(b"%PDF" + b"0" * 100)
    big.write_bytes(b"%PDF" + b"0" * 2000)
    limits = {"maxDocumentBytes": 1000}
    assert commands.within_app_limit([small, big], limits) == [small]
    assert commands.within_app_limit([big], {}) == [big]  # an app without limits: the local check stands
    with pytest.raises(commands.CliError) as e:
        commands.within_app_limit([big], limits)
    assert e.value.code == 2


def test_upload_documents_respects_the_files_per_upload_limit(tmp_path):
    files = []
    for i in range(23):
        f = tmp_path / f"n{i:02}.pdf"
        f.write_bytes(b"%PDF")
        files.append(f)
    batches: list[int] = []

    def fake(req: httpx.Request) -> httpx.Response:
        names = [n for n in req.content.split(b'filename="')[1:]]
        batches.append(len(names))
        return httpx.Response(200, json=[{"id": f"d{len(batches)}-{i}", "fileName": "x"} for i in range(len(names))])

    client = AppClient(AppLocation("http://app", "test"), transport=httpx.MockTransport(fake))
    results = client.upload_documents("run-1", files, max_files=10)
    assert batches == [10, 10, 3]
    assert len(results) == 23


def test_relative_paths_resolve_against_the_current_folder(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    Path("notices").mkdir()
    Path("notices/a.pdf").write_bytes(b"%PDF")
    assert commands.collect_documents(["notices"]) == [(tmp_path / "notices" / "a.pdf").resolve()]


# ------------------------------------------------------------------------------------------------ discovery
def test_app_candidates_order(isolated_home, monkeypatch):
    isolated_home.mkdir(parents=True)
    (isolated_home / "app.json").write_text(json.dumps({"url": "http://localhost:5123/"}))
    monkeypatch.setenv("MANTIS_URL", "http://env:1")
    urls = [c.url for c in config.app_candidates("http://flag:2/")]
    assert urls == ["http://flag:2", "http://env:1", "http://localhost:5123", config.PRODUCTION_STYLE_URL]


def test_find_uses_first_answering_candidate_without_sending_the_token(isolated_home):
    isolated_home.mkdir(parents=True)
    (isolated_home / "app.json").write_text(json.dumps({"url": "http://dev:1"}))
    credentials.save_mantis("http://dev:1", {"access_token": "secret", "refresh_token": "r", "expires_at": time.time() + 3600})
    seen_auth = []

    def handler(req: httpx.Request):
        seen_auth.append(req.headers.get("authorization"))
        if req.url.host == "dev":
            return httpx.Response(200, json={"mode": "Dev"})
        raise httpx.ConnectError("refused", request=req)

    app = AppClient.find(transport=httpx.MockTransport(handler))
    assert app.url == "http://dev:1"
    assert seen_auth == [None]  # probes never carry the token


def test_find_does_not_replace_an_explicit_url():
    def handler(req):
        if req.url.host == "localhost":
            return httpx.Response(200, json={"mode": "Prod"})
        raise httpx.ConnectError("refused", request=req)

    with pytest.raises(AppError) as e:
        AppClient.find("http://wrong:9", transport=httpx.MockTransport(handler))
    assert "wrong:9" in str(e.value)


# ------------------------------------------------------------------------------------------------ -set-url
@pytest.mark.parametrize(("given", "expected"), [
    ("http://localhost:8765", "http://localhost:8765"),
    ("localhost:8765/", "http://localhost:8765"),
    ("HTTPS://Mantis.Example.com/", "https://mantis.example.com"),
    ("http://localhost:8765/mcp", "http://localhost:8765"),
    ("https://corp.example.com/mantis/api/", "https://corp.example.com/mantis"),
])
def test_app_addresses_are_normalized(given, expected):
    assert config.normalize_app_url(given) == expected


@pytest.mark.parametrize("bad", ["", "ftp://x", "http://", "file:///etc/passwd"])
def test_invalid_app_addresses_are_refused(bad):
    with pytest.raises(ValueError):
        config.normalize_app_url(bad)


def test_saved_address_comes_after_the_flag_and_env_and_before_discovery(isolated_home, monkeypatch):
    isolated_home.mkdir(parents=True)
    (isolated_home / "app.json").write_text(json.dumps({"url": "http://localhost:5123/"}))
    config.save_url("https://mantis.example.com")
    assert [c.url for c in config.app_candidates()] == ["https://mantis.example.com", "http://localhost:5123", config.PRODUCTION_STYLE_URL]
    monkeypatch.setenv("MANTIS_URL", "http://env:1")
    candidates = config.app_candidates("http://flag:2")
    assert [c.url for c in candidates][:3] == ["http://flag:2", "http://env:1", "https://mantis.example.com"]
    assert [c.explicit for c in candidates] == [True, True, True, False, False]


def test_a_saved_address_that_does_not_answer_is_not_replaced(isolated_home):
    config.save_url("https://down.example.com")

    def handler(req):
        if req.url.host == "localhost":
            return httpx.Response(200, json={"mode": "Prod"})  # the Production-style default would answer
        raise httpx.ConnectError("refused", request=req)

    with pytest.raises(AppError) as e:
        AppClient.find(transport=httpx.MockTransport(handler))
    assert "down.example.com" in str(e.value) and "localhost:8088" not in str(e.value)
    assert "mantis -set-url" in str(e.value)


def test_set_url_saves_shows_and_goes_back_to_automatic(isolated_home, monkeypatch, capsys):
    monkeypatch.setattr(AppClient, "probe", staticmethod(lambda url, transport=None: {"mode": "Dev"}))
    assert run_cli(["-set-url", "localhost:8765/mcp"]) == 0
    assert config.saved_url() == "http://localhost:8765"
    out = capsys.readouterr().out
    assert "App address saved: http://localhost:8765" in out and "Mantis answers there (Dev mode)" in out
    assert "Not signed in there yet" in out

    monkeypatch.setattr(AppClient, "probe", staticmethod(lambda url, transport=None: None))
    assert run_cli(["-set-url", "http://mantis.example.com"]) == 0
    out = capsys.readouterr().out
    assert "Nothing answers as a Mantis app there" in out and "http:// is not encrypted" in out
    assert config.saved_url() == "http://mantis.example.com"

    assert run_cli(["-set-url", "auto"]) == 0
    assert config.saved_url() is None and "automatic again" in capsys.readouterr().out

    assert run_cli(["-set-url", "ftp://nope"]) == 2
    assert run_cli(["-set-url", "http://x", "-simple"]) == 2


def test_set_url_without_a_value_shows_where_the_app_is(isolated_home, monkeypatch, capsys):
    config.save_url("http://app")
    _use_fake(monkeypatch, FakeApp())
    assert run_cli(["-set-url"]) == 0
    out = capsys.readouterr().out
    assert "saved (mantis -set-url)    http://app" in out and "In use: http://app" in out and "not signed in" in out


def test_each_app_keeps_its_own_sign_in_and_tokens_never_cross(isolated_home):
    credentials.save_mantis("https://prod.example.com", {"access_token": "prod-secret", "refresh_token": "r", "expires_at": time.time() + 3600})
    seen = []

    def local(req: httpx.Request):
        seen.append(req.headers.get("authorization"))
        return httpx.Response(200, json={"authenticated": False})

    app = AppClient(AppLocation("http://localhost:8765", "test"), transport=httpx.MockTransport(local))
    assert app.current_account() is None
    assert seen == []  # not even asked: no sign-in for this address
    app.http.get("/api/auth/me")
    assert seen == [None]  # the production token is never sent to another address
    assert credentials.load_mantis("HTTPS://prod.example.com/")["access_token"] == "prod-secret"  # same app, other spelling


def test_sign_ins_of_the_first_versions_are_not_used(isolated_home):
    credentials._set(credentials._MANTIS, json.dumps({"access_token": "old", "refresh_token": "r", "expires_at": time.time() + 99}))
    assert credentials.load_mantis("http://app") is None
    credentials.save_mantis("http://app", {"access_token": "new", "refresh_token": "r2", "expires_at": 1})
    assert credentials._get(credentials._MANTIS) is None  # removed on the next sign-in


# ------------------------------------------------------------------------------------------------ credentials
def test_credentials_file_store(isolated_home):
    assert credentials.load_github() is None and credentials.load_mantis("http://app") is None
    credentials.save_github("gho_x", "octo")
    credentials.save_mantis("http://app", {"access_token": "a", "refresh_token": "r", "expires_at": 1})
    assert credentials.load_github()["login"] == "octo"
    assert credentials.load_mantis("http://app")["refresh_token"] == "r"
    credentials.save_github(None)
    credentials.save_mantis("http://app", None)
    assert credentials.load_github() is None and credentials.load_mantis("http://app") is None
    assert (isolated_home / "credentials.json").exists()


# ------------------------------------------------------------------------------------------------ GitHub device flow (-simple)
def test_github_device_flow_polls_until_authorized():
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


@pytest.mark.parametrize("error, text", [("expired_token", "mantis -simple -auth"), ("access_denied", "cancelled on GitHub")])
def test_github_device_flow_failures(error, text):
    http = httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(200, json={"error": error})))
    code = github_auth.DeviceCode("dc", "U", "uri", 900, 1)
    with pytest.raises(github_auth.AuthError) as e:
        github_auth.wait_for_token("cid", code, http, sleep=lambda s: None, clock=lambda: 0.0)
    assert text in str(e.value)


# ------------------------------------------------------------------------------------------------ fake Mantis backend
class FakeApp:
    """Just enough of the Mantis backend: OAuth (device flow, rotating refresh tokens, revocation) and the REST API."""

    def __init__(self, settings: dict | None = None, copilot_ok: bool = True, models_profile: str = "Local",
                 github_linked: bool = True, pending_polls: int = 1):
        self.settings = settings or {"pipelineMode": "hybrid", "useCopilot": True, "policyProfile": "case",
                                     "models": {"classify": "", "extract": "", "investigate": "", "local_extract": ""}}
        self.copilot_ok = copilot_ok
        self.models_profile = models_profile
        self.github_linked = github_linked
        self.pending_polls = pending_polls
        self.access: set[str] = set()
        self.refresh: dict[str, str] = {}  # refresh token -> its access token
        self.counter = 0
        self.revoked: list[str] = []
        self.polls = 0
        self.started: dict | None = None
        self.created: dict | None = None
        self.golden_form: dict | None = None
        self.telemetry_for: str | None = None
        self.cancelled = False
        self.posts_without_header = 0
        self.device_requests: list[dict] = []

    def issue(self) -> dict:
        self.counter += 1
        at, rt = f"at{self.counter}", f"rt{self.counter}"
        self.access.add(at)
        self.refresh[rt] = at
        return {"access_token": at, "token_type": "Bearer", "expires_in": 86400, "refresh_token": rt}

    def seed(self, expires_in: float = 3600) -> None:
        """Saves a valid token set on the machine, as after `mantis -auth`."""
        t = self.issue()
        credentials.save_mantis("http://app", {"access_token": t["access_token"], "refresh_token": t["refresh_token"],
                                 "expires_at": time.time() + expires_in})

    def authed(self, req: httpx.Request) -> bool:
        h = req.headers.get("authorization", "")
        return h.startswith("Bearer ") and h[7:] in self.access

    def __call__(self, req: httpx.Request) -> httpx.Response:
        p = req.url.path
        form = {k: v[0] for k, v in parse_qs(req.content.decode()).items()} if req.method == "POST" and p.startswith("/oauth") else {}
        if p == "/oauth/device":
            self.device_requests.append(form)
            return httpx.Response(200, json={"device_code": "dc1", "user_code": "WDJB-MJHT", "verification_uri": "http://app/device",
                                             "verification_uri_complete": "http://app/device?user_code=WDJB-MJHT",
                                             "expires_in": 600, "interval": 5})
        if p == "/oauth/token":
            assert form.get("client_id") == "mantis-cli"
            if form.get("grant_type") == device_flow.GRANT:
                if self.pending_polls > 0:
                    self.pending_polls -= 1
                    return httpx.Response(400, json={"error": "authorization_pending"})
                return httpx.Response(200, json=self.issue())
            if form.get("grant_type") == "refresh_token":
                old = form.get("refresh_token")
                if old not in self.refresh:
                    return httpx.Response(400, json={"error": "invalid_grant"})
                self.access.discard(self.refresh.pop(old))  # rotation: the old pair stops working
                return httpx.Response(200, json=self.issue())
            return httpx.Response(400, json={"error": "unsupported_grant_type"})
        if p == "/oauth/revoke":
            token = form.get("token")
            self.revoked.append(token)
            if token in self.refresh:
                self.access.discard(self.refresh.pop(token))
            return httpx.Response(200)
        if req.method != "GET" and req.headers.get("x-cae-client") != "cli":
            self.posts_without_header += 1
            return httpx.Response(400, json={"error": "Missing X-CAE-Client header"})
        if p == "/api/status":
            return httpx.Response(200, json={"mode": "Dev", "models": self.models_profile, "worker": {
                "status": "ok", "model": "llama3.1:8b", "ollama_models": ["llama3.1:8b"]}})
        if p == "/api/auth/me":
            if not self.authed(req):
                return httpx.Response(200, json={"authenticated": False})
            return httpx.Response(200, json={
                "authenticated": True, "account": {"id": "u1", "name": "Ana", "email": "ana@example.com"},
                "github": {"linked": self.github_linked, "login": "octo" if self.github_linked else None},
                "copilot": ({"ok": self.copilot_ok, "detail": "ok" if self.copilot_ok else "no Copilot seat",
                             "models": ["gpt-6-sol", "claude-sonnet-5.5"]} if self.github_linked else None)})
        if not self.authed(req):
            return httpx.Response(401, headers={"www-authenticate": 'Bearer error="invalid_token"'})
        if p == "/api/me/settings":
            return httpx.Response(200, json={"saved": True, "settings": self.settings})
        if p == "/api/github/recheck":
            return httpx.Response(200, json={"ok": self.copilot_ok, "detail": "x", "models": []})
        if p == "/api/runs/run-1/documents" and req.method == "POST":
            return httpx.Response(200, json=[{"id": "doc-1", "fileName": "a.pdf", "duplicate": False},
                                             {"fileName": "b.txt", "error": "File too large"}])
        if p == "/api/golden-sets":
            self.golden_form = {k: v[0] for k, v in parse_qs(_form_fields(req)).items()}
            return httpx.Response(200, json={"id": "gs-1", "name": "golden", "version": 2, "rows": 3, "valid": True})
        if p == "/api/runs" and req.method == "POST":
            self.created = json.loads(req.content)
            return httpx.Response(200, json={"id": "run-1", "shortId": "r1", "name": self.created["name"], "documents": []})
        if p == "/api/runs" and req.method == "GET":
            return httpx.Response(200, json=[
                {"id": "run-1", "shortId": "r1", "name": "Q4 notices", "documents": 2, "updatedAt": "2026-11-05T12:00:00Z",
                 "lastExecution": {"id": "exec-1", "number": 2, "status": "completed", "source": "cli"}},
                {"id": "run-2", "shortId": "r2", "name": "Other", "documents": 0, "updatedAt": "2026-11-04T12:00:00Z",
                 "lastExecution": None}])
        if p == "/api/runs/run-1" and req.method == "GET":
            return httpx.Response(200, json={"id": "run-1", "name": "Q4 notices", "documents": [], "executions": [
                {"id": "exec-1", "shortId": "abc123", "number": 2, "status": "completed", "createdAt": "2026-11-05T12:00:00Z",
                 "documents": 1, "pipelineMode": "hybrid", "source": "cli"},
                {"id": "exec-0", "shortId": "old999", "number": 1, "status": "completed", "createdAt": "2026-11-04T12:00:00Z",
                 "documents": 1, "pipelineMode": "hybrid", "source": "ui"}]})
        if p == "/api/runs/run-1/executions" and req.method == "POST":
            self.started = json.loads(req.content)
            return httpx.Response(202, json={"id": "exec-1", "shortId": "abc123", "number": 2, "documents": 1, "status": "running"})
        if p == "/api/executions/exec-1":
            self.polls += 1
            done = self.polls >= 2
            return httpx.Response(200, json={
                "id": "exec-1", "shortId": "abc123", "number": 2, "status": "completed" if done else "running",
                "steps": [{"documentName": "a.pdf", "stage": "parse", "status": "success", "durationMs": 12, "message": "ok"}],
                "documents": [{"fileName": "a.pdf", "decision": "AUTO_APPROVED" if done else None}],
                "records": [{"documentName": "a.pdf", "eventType": "JCP", "decision": "AUTO_APPROVED", "priority": None,
                             "documentConfidence": 0.97}] if done else [],
                "artifacts": [{"name": "exceptions_report.md"}, {"name": "record_a.json"}] if done else []})
        if p.startswith("/api/executions/exec-1/artifacts/"):
            return httpx.Response(200, content=f"content of {p.rsplit('/', 1)[1]}".encode())
        if p == "/api/executions/exec-1/cancel":
            self.cancelled = True
            return httpx.Response(200, json={})
        if p == "/api/telemetry/summary":
            self.telemetry_for = req.url.params.get("executionId")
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


def _form_fields(req: httpx.Request) -> str:
    """The plain (non-file) fields of a multipart request, as a query string."""
    boundary = req.headers["content-type"].split("boundary=")[1].encode()
    fields = []
    for part in req.content.split(b"--" + boundary):
        head, _, body = part.partition(b"\r\n\r\n")
        if b"filename=" in head or b'name="' not in head:
            continue
        name = head.split(b'name="')[1].split(b'"')[0].decode()
        value = body.rstrip(b"\r\n").decode()
        fields.append(f"{name}={value}")
    return "&".join(fields)


def _use_fake(monkeypatch, fake: FakeApp):
    monkeypatch.setattr(commands.AppClient, "find", classmethod(
        lambda cls, url=None, transport=None: cls(AppLocation("http://app", "test"), transport=httpx.MockTransport(fake))))


def _docs(tmp_path) -> Path:
    docs = tmp_path / "docs"
    docs.mkdir(exist_ok=True)
    (docs / "a.pdf").write_bytes(b"%PDF-1.4")
    (docs / "b.txt").write_text("x")
    return docs


# ------------------------------------------------------------------------------------------------ -auth / -logout
def test_auth_runs_the_mantis_device_flow(monkeypatch, capsys):
    fake = FakeApp(pending_polls=2)
    _use_fake(monkeypatch, fake)
    assert commands.cmd_auth(None) == 0
    saved = credentials.load_mantis("http://app")
    assert saved["access_token"] in fake.access and saved["refresh_token"] in fake.refresh
    assert fake.device_requests[0]["client_id"] == "mantis-cli" and "offline_access" in fake.device_requests[0]["scope"]
    text = capsys.readouterr().out
    for needle in ("http://app/device", "WDJB-MJHT", "user_code=WDJB-MJHT", "Signed in to Mantis as ana@example.com",
                   "GitHub octo linked", "Settings (saved in the app)"):
        assert needle in text


def test_auth_warns_when_no_github_is_linked(monkeypatch, capsys):
    _use_fake(monkeypatch, FakeApp(github_linked=False))
    assert commands.cmd_auth(None) == 0
    assert "No GitHub account is linked" in capsys.readouterr().out


def test_auth_when_already_signed_in_keeps_the_session(monkeypatch, capsys):
    fake = FakeApp()
    _use_fake(monkeypatch, fake)
    fake.seed()
    _terminal(monkeypatch, False)
    assert commands.cmd_auth(None) == 0
    assert fake.device_requests == [] and "Signed in to Mantis as ana@example.com" in capsys.readouterr().out


def test_logout_revokes_the_grant_and_forgets_it(monkeypatch):
    fake = FakeApp()
    _use_fake(monkeypatch, fake)
    fake.seed()
    rt = credentials.load_mantis("http://app")["refresh_token"]
    assert commands.cmd_logout(None) == 0
    assert fake.revoked == [rt] and rt not in fake.refresh
    assert credentials.load_mantis("http://app") is None


def test_logout_without_the_app_still_forgets_locally(monkeypatch, capsys):
    monkeypatch.setenv("MANTIS_URL", "http://app")
    credentials.save_mantis("http://app", {"access_token": "a", "refresh_token": "r", "expires_at": time.time() + 99})

    def unreachable(cls, url=None, transport=None):
        raise AppError("not reachable")

    monkeypatch.setattr(commands.AppClient, "find", classmethod(unreachable))
    assert commands.cmd_logout(None) == 0
    assert credentials.load_mantis("http://app") is None and "Connected devices" in capsys.readouterr().out


# ------------------------------------------------------------------------------------------------ token renewal
def test_expiring_token_is_renewed_before_the_request(monkeypatch):
    fake = FakeApp()
    _use_fake(monkeypatch, fake)
    fake.seed(expires_in=10)  # inside the renewal margin
    old = credentials.load_mantis("http://app")
    assert commands.cmd_telemetry("1", None) == 0
    new = credentials.load_mantis("http://app")
    assert new["refresh_token"] != old["refresh_token"] and old["refresh_token"] not in fake.refresh  # rotated


def test_rejected_token_is_renewed_once_after_a_401(monkeypatch):
    fake = FakeApp()
    _use_fake(monkeypatch, fake)
    fake.seed()
    fake.access.clear()  # e.g. the server restarted its token store; the refresh token still works
    _terminal(monkeypatch, False)
    assert commands.cmd_telemetry("1", None) == 0
    assert credentials.load_mantis("http://app")["access_token"] in fake.access


def test_revoked_grant_asks_to_sign_in_again(monkeypatch):
    fake = FakeApp()
    _use_fake(monkeypatch, fake)
    fake.seed()
    fake.access.clear()
    fake.refresh.clear()  # revoked in Account → Connected devices
    _terminal(monkeypatch, False)
    with pytest.raises(commands.CliError) as e:
        commands.cmd_telemetry("1", None)
    assert "mantis -auth" in str(e.value)
    assert credentials.load_mantis("http://app") is None  # the dead grant isn't kept


def test_missing_sign_in_starts_the_device_flow_at_a_terminal(monkeypatch, capsys):
    fake = FakeApp()
    _use_fake(monkeypatch, fake)
    _terminal(monkeypatch, True)
    assert commands.cmd_telemetry("1", None) == 0
    out = capsys.readouterr().out
    assert "You need to sign in to Mantis" in out and "WDJB-MJHT" in out and "execution #2" in out


# ------------------------------------------------------------------------------------------------ -r through the app
def test_run_through_the_app(tmp_path, monkeypatch, capsys):
    fake = FakeApp(settings={"pipelineMode": "copilot", "useCopilot": True, "policyProfile": "strict",
                             "models": {"classify": "gpt-6-sol", "extract": "", "investigate": "claude-sonnet-5.5"}})
    _use_fake(monkeypatch, fake)
    fake.seed()
    golden = tmp_path / "golden.csv"
    golden.write_text("Emissor;CNPJ\n")
    out = tmp_path / "out"

    assert commands.cmd_run_app([str(_docs(tmp_path))], str(golden), str(out), None) == 0
    assert fake.posts_without_header == 0
    assert fake.created["name"].startswith("docs ")  # a new run named after the folder and the date
    assert fake.golden_form == {"name": "golden", "makeDefault": "false", "runId": "run-1"}  # used by the run, not the default
    assert fake.started == {"documents": "all", "policyProfile": "strict", "useCopilot": True,
                            "pipelineMode": "copilot", "models": {"classify": "gpt-6-sol", "investigate": "claude-sonnet-5.5"}}
    assert (out / "exceptions_report.md").read_text() == "content of exceptions_report.md"
    assert (out / "record_a.json").exists()
    text = capsys.readouterr().out
    assert "Signed in as ana@example.com" in text and "b.txt: File too large" in text and "Execution #2 (abc123) completed" in text


def test_run_without_golden_uses_the_runs_set(tmp_path, monkeypatch):
    fake = FakeApp()
    _use_fake(monkeypatch, fake)
    fake.seed()
    (tmp_path / "a.pdf").write_bytes(b"%PDF")
    assert commands.cmd_run_app([str(tmp_path / "a.pdf")], None, str(tmp_path / "o"), None) == 0
    assert fake.golden_form is None and fake.started["documents"] == "all"


def test_run_adds_documents_to_an_existing_run_and_executes_the_new_ones(tmp_path, monkeypatch, capsys):
    fake = FakeApp()
    _use_fake(monkeypatch, fake)
    fake.seed()
    (tmp_path / "a.pdf").write_bytes(b"%PDF")
    assert commands.cmd_run_app([str(tmp_path / "a.pdf")], None, str(tmp_path / "o"), None, "q4", True) == 0
    assert fake.created is None and fake.started["documents"] == "new"
    assert "Run Q4 notices · 2 document(s) already in it" in capsys.readouterr().out
    with pytest.raises(AppError, match="No run of yours matches 'nope'"):
        commands.cmd_run_app([str(tmp_path / "a.pdf")], None, None, None, "nope")


@pytest.mark.parametrize("fake, needle", [
    (FakeApp(settings={"pipelineMode": "copilot", "useCopilot": True, "policyProfile": "case", "models": {}}, github_linked=False),
     "No GitHub account is linked"),
    (FakeApp(settings={"pipelineMode": "copilot", "useCopilot": True, "policyProfile": "case", "models": {}}, copilot_ok=False),
     "Copilot is not available"),
    (FakeApp(models_profile="Copilot"), "without local models"),
    (FakeApp(settings={"pipelineMode": "copilot", "useCopilot": False, "policyProfile": "case", "models": {"extract": "nope-1"}}),
     "extract model 'nope-1' is not available"),
    (FakeApp(settings={"pipelineMode": "hybrid", "useCopilot": False, "policyProfile": "case", "models": {"local_extract": "qwen9"}}),
     "ollama pull qwen9"),
])
def test_run_checks_model_availability(tmp_path, monkeypatch, fake, needle):
    _use_fake(monkeypatch, fake)
    fake.seed()
    (tmp_path / "a.pdf").write_bytes(b"%PDF")
    with pytest.raises(commands.CliError) as e:
        commands.cmd_run_app([str(tmp_path / "a.pdf")], None, None, None)
    assert needle in str(e.value)
    assert fake.started is None  # nothing uploaded or started


def test_ctrl_c_cancels_the_run(tmp_path, monkeypatch):
    fake = FakeApp()
    _use_fake(monkeypatch, fake)
    fake.seed()

    def interrupt(_):
        raise KeyboardInterrupt

    monkeypatch.setattr(commands.time, "sleep", interrupt)
    (tmp_path / "a.pdf").write_bytes(b"%PDF")
    with pytest.raises(commands.CliError) as e:
        commands.cmd_run_app([str(tmp_path / "a.pdf")], None, None, None)
    assert e.value.code == 130 and fake.cancelled


# ------------------------------------------------------------------------------------------------ -tel
def test_telemetry_of_my_run(monkeypatch, capsys):
    fake = FakeApp()
    _use_fake(monkeypatch, fake)
    fake.seed()
    assert commands.cmd_telemetry("1", None) == 0
    text = capsys.readouterr().out
    assert fake.telemetry_for == "exec-1"  # the run's latest execution
    for needle in ("Q4 notices · execution #2", "#2 completed · #1 completed", "AUTO_APPROVED 1", "confident 9 (90.0%)",
                   "avg 1.5 s", "est. $0.0200", "gpt-6-sol"):
        assert needle in text
    assert commands.cmd_telemetry("Q4 notices", None, 1) == 0 and fake.telemetry_for == "exec-0"
    with pytest.raises(commands.CliError, match="no execution #7"):
        commands.cmd_telemetry("1", None, 7)


def test_telemetry_explains_documents_executed_by_an_mcp_client(monkeypatch, capsys):
    monkeypatch.setattr(commands, "console", commands.Console(highlight=False, width=400))
    summary = {"documents": {"total": 2}, "usage": {"total": {}}, "costPerDocument": {"allDocuments": None},
               "clientSide": {"executions": 1, "documents": 2, "tokensReported": 1, "notSent": 1, "inputTokens": 300, "outputTokens": 40}}
    docs = [{"documentName": "a.pdf", "usage": "client-not-sent", "aiCredits": 0, "fieldsTotal": 1},
            {"documentName": "b.pdf", "usage": "client-reported", "aiCredits": 0, "fieldsTotal": 1}]
    commands._print_telemetry({"name": "Q4"}, {"number": 1, "source": "mcp-local"}, summary, docs)
    text = capsys.readouterr().out
    for needle in ("MCP · local:", "2 document(s) were executed locally by an MCP client", "it's never sent",
                   "token counts for 1 of them (340 tokens), without a cost", "not sent (MCP · local)"):
        assert needle in text
    rows = [line for line in text.splitlines() if "a.pdf" in line or "b.pdf" in line]
    assert len(rows) == 2 and all("0.0000" not in r for r in rows)  # no zero cost shown as if it were measured


def test_runs_lists_the_accounts_runs(monkeypatch, capsys):
    fake = FakeApp()
    _use_fake(monkeypatch, fake)
    fake.seed()
    assert commands.cmd_runs(None) == 0
    text = capsys.readouterr().out
    for needle in ("Q4 notices", "#2 completed · cli", "Other", "not executed yet", "-in <# or name>"):
        assert needle in text


def test_telemetry_needs_a_choice_without_a_terminal(monkeypatch):
    fake = FakeApp()
    _use_fake(monkeypatch, fake)
    fake.seed()
    _terminal(monkeypatch, False)
    with pytest.raises(commands.CliError) as e:
        commands.cmd_telemetry(None, None)
    assert "mantis -tel <number, name or run id>" in str(e.value)


# ------------------------------------------------------------------------------------------------ -simple (standalone)
@pytest.fixture
def no_app(monkeypatch):
    def forbidden(cls, url=None, transport=None):
        raise AssertionError("-simple must not contact the app")

    monkeypatch.setattr(commands.AppClient, "find", classmethod(forbidden))


def test_simple_needs_golden_records(tmp_path, no_app):
    (tmp_path / "a.pdf").write_bytes(b"%PDF")
    with pytest.raises(commands.CliError) as e:
        commands.cmd_run_simple([str(tmp_path / "a.pdf")], None, None)
    assert "-gr" in str(e.value)


def test_simple_needs_only_github_and_never_the_app(tmp_path, monkeypatch, no_app):
    (tmp_path / "a.pdf").write_bytes(b"%PDF")
    golden = tmp_path / "g.csv"
    golden.write_text("x")
    _terminal(monkeypatch, False)
    credentials.save_mantis("http://app", None)  # no Mantis account at all
    with pytest.raises(commands.CliError) as e:
        commands.cmd_run_simple([str(tmp_path / "a.pdf")], str(golden), None)
    assert "mantis -simple -auth" in str(e.value)


def test_simple_logout_deletes_only_the_github_token(no_app):
    credentials.save_github("gho_x", "octo")
    credentials.save_mantis("http://app", {"access_token": "a", "refresh_token": "r", "expires_at": 1})
    assert commands.cmd_simple_logout() == 0
    assert credentials.load_github() is None and credentials.load_mantis("http://app") is not None


def test_mantis_oauth_refresh_returns_none_on_invalid_grant():
    http = httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(400, json={"error": "invalid_grant"})))
    assert mantis_oauth.refresh("http://app", "rt", http) is None
