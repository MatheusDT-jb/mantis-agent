"""HTTP client for the Mantis app (the backend REST API the web UI uses)."""

from __future__ import annotations

from pathlib import Path

import httpx

from . import credentials
from .config import AppLocation, app_candidates

SESSION_COOKIE = "cae.session"
HEADERS = {"X-CAE-Client": "cli", "Accept": "application/json"}
UPLOAD_BATCH_BYTES = 100 * 1024 * 1024  # stays well under the backend's request size limit


class AppError(Exception):
    pass


class AppClient:
    def __init__(self, location: AppLocation, transport: httpx.BaseTransport | None = None, timeout: float = 60.0):
        self.location = location
        self.url = location.url
        self.http = httpx.Client(base_url=self.url, headers=HEADERS, timeout=timeout, transport=transport)

    # ------------------------------------------------------------------ discovery
    @classmethod
    def find(cls, explicit_url: str | None = None, transport: httpx.BaseTransport | None = None) -> AppClient:
        """First candidate whose /api/status answers. Raises AppError listing where it looked."""
        tried: list[str] = []
        for loc in app_candidates(explicit_url):
            client = cls(loc, transport=transport)
            try:
                # /api/status also asks the AI worker, which can be slow while it is busy: allow some time.
                r = client.http.get("/api/status", timeout=15.0)
                if r.status_code == 200 and isinstance(r.json(), dict) and "mode" in r.json():
                    return client
                tried.append(f"{loc.url} ({loc.source}): HTTP {r.status_code}")
            except (httpx.HTTPError, ValueError) as e:
                tried.append(f"{loc.url} ({loc.source}): {type(e).__name__}")
            client.close()
            if loc.source in ("-url", "MANTIS_URL"):
                break  # an explicit address is not silently replaced by another one
        raise AppError("The Mantis app is not reachable. Start it with scripts\\start.ps1 (or ./scripts/start.sh), "
                       "pass -url, or use `mantis -simple`.\n  Tried: " + "\n         ".join(tried))

    def close(self) -> None:
        self.http.close()

    # ------------------------------------------------------------------ helpers
    def _call(self, method: str, path: str, **kw) -> httpx.Response:
        try:
            return self.http.request(method, path, **kw)
        except httpx.HTTPError as e:
            raise AppError(f"Lost contact with the app at {self.url} ({type(e).__name__}).") from e

    def _json(self, method: str, path: str, ok: tuple[int, ...] = (200,), **kw):
        r = self._call(method, path, **kw)
        data = _body(r)
        if r.status_code not in ok:
            raise AppError(_message(data) or f"{method} {path} → HTTP {r.status_code}")
        return data

    # ------------------------------------------------------------------ auth
    def status(self) -> dict:
        return self._json("GET", "/api/status")

    def me(self) -> dict:
        return self._json("GET", "/api/auth/me")

    def sign_in(self, github_token: str) -> dict:
        """Starts an app session with the GitHub token (same as the UI's token sign-in) and keeps its cookie."""
        r = self._call("POST", "/api/auth/pat", json={"token": github_token})
        data = _body(r)
        if r.status_code != 200 or data.get("status") != "authorized":
            raise AppError(_message(data) or f"The app refused the sign-in (HTTP {r.status_code}).")
        if cookie := r.cookies.get(SESSION_COOKIE):
            credentials.save_session(cookie)
            self._use_session(cookie)
        return data

    def _use_session(self, cookie: str | None) -> None:
        # An explicit header: the cookie jar treats dot-less hosts such as "localhost" specially.
        self.http.cookies.clear()
        if cookie:
            self.http.headers["Cookie"] = f"{SESSION_COOKIE}={cookie}"
        else:
            self.http.headers.pop("Cookie", None)

    def ensure_session(self, github_token: str) -> dict:
        """Reuses the saved app session; signs in again with the GitHub token when it expired. Returns /api/auth/me."""
        if saved := credentials.load_session():
            self._use_session(saved)
            me = self.me()
            if me.get("authenticated"):
                return me
            self._use_session(None)
        self.sign_in(github_token)
        me = self.me()
        if not me.get("authenticated"):
            raise AppError("Signed in, but the app does not recognize the session. Run `mantis -auth` again.")
        return me

    def recheck_copilot(self) -> dict:
        return self._json("POST", "/api/auth/copilot/recheck")

    def settings(self) -> dict:
        return self._json("GET", "/api/me/settings")

    # ------------------------------------------------------------------ pipeline
    def upload_documents(self, files: list[Path]) -> list[dict]:
        """Uploads in batches; returns one result per file ({id, fileName, duplicate} or {fileName, error})."""
        results: list[dict] = []
        batch: list[Path] = []
        size = 0
        for f in files + [None]:  # type: ignore[list-item]
            if f is not None and (not batch or size + f.stat().st_size <= UPLOAD_BATCH_BYTES):
                batch.append(f)
                size += f.stat().st_size
                continue
            if batch:
                handles = [(p.name, p.open("rb")) for p in batch]
                try:
                    data = self._json("POST", "/api/documents", timeout=600.0,
                                      files=[("files", (n, h, "application/octet-stream")) for n, h in handles])
                finally:
                    for _, h in handles:
                        h.close()
                results.extend(data if isinstance(data, list) else [])
            batch, size = ([f], f.stat().st_size) if f is not None else ([], 0)
        return results

    def upload_golden(self, csv_path: Path) -> dict:
        with csv_path.open("rb") as fh:
            r = self._call("POST", "/api/golden-sets", data={"name": csv_path.stem},
                           files={"file": (csv_path.name, fh, "text/csv")})
        data = _body(r)
        if r.status_code == 422:
            raise AppError("Golden records invalid:\n  " + "\n  ".join(str(e) for e in data.get("errors", [])[:20]))
        if r.status_code != 200:
            raise AppError(_message(data) or f"Golden records upload failed (HTTP {r.status_code}).")
        return data

    def start_run(self, document_ids: list[str], golden_set_id: str | None, settings: dict) -> dict:
        models = {k: v for k, v in (settings.get("models") or {}).items()
                  if k in ("classify", "extract", "investigate", "local_extract") and v}
        return self._json("POST", "/api/runs", json={
            "documentIds": document_ids, "goldenSetId": golden_set_id, "policyProfile": settings.get("policyProfile"),
            "useCopilot": settings.get("useCopilot", True), "pipelineMode": settings.get("pipelineMode", "hybrid"),
            "models": models})

    def run(self, run_id: str) -> dict:
        return self._json("GET", f"/api/runs/{run_id}")

    def cancel(self, run_id: str) -> None:
        self._call("POST", f"/api/runs/{run_id}/cancel")

    def download_artifact(self, run_id: str, name: str, dest: Path) -> Path:
        r = self._call("GET", f"/api/runs/{run_id}/artifacts/{name}")
        if r.status_code != 200:
            raise AppError(f"Could not download {name} (HTTP {r.status_code}).")
        dest.mkdir(parents=True, exist_ok=True)
        path = dest / Path(name).name
        path.write_bytes(r.content)
        return path

    # ------------------------------------------------------------------ telemetry
    def my_runs(self) -> list[dict]:
        data = self._json("GET", "/api/telemetry/runs", params={"mine": "true"})
        return data if isinstance(data, list) else []

    def telemetry_summary(self, run_id: str) -> dict:
        return self._json("GET", "/api/telemetry/summary", params={"runId": run_id})

    def telemetry_documents(self, run_id: str) -> list[dict]:
        data = self._json("GET", "/api/telemetry/documents", params={"runId": run_id})
        return data if isinstance(data, list) else []


def _body(r: httpx.Response):
    try:
        return r.json()
    except ValueError:
        return {}


def _message(data) -> str | None:
    if isinstance(data, dict):
        return data.get("error") or data.get("detail") or data.get("title")
    return None
