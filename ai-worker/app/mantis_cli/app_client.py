"""HTTP client for the Mantis app (the backend REST API the web UI uses)."""

from __future__ import annotations

from pathlib import Path

import httpx

from . import credentials
from .config import AppLocation, app_candidates
from .mantis_oauth import MantisAuth

HEADERS = {"X-CAE-Client": "cli", "Accept": "application/json"}
UPLOAD_BATCH_BYTES = 100 * 1024 * 1024  # stays well under the backend's request size limit


class AppError(Exception):
    pass


class AppClient:
    def __init__(self, location: AppLocation, transport: httpx.BaseTransport | None = None, timeout: float = 60.0):
        self.location = location
        self.url = location.url
        self.auth = MantisAuth(self.url, transport)
        self.http = httpx.Client(base_url=self.url, headers=HEADERS, timeout=timeout, transport=transport, auth=self.auth)

    # ------------------------------------------------------------------ discovery
    @classmethod
    def find(cls, explicit_url: str | None = None, transport: httpx.BaseTransport | None = None) -> AppClient:
        """First candidate whose /api/status answers. Raises AppError listing where it looked."""
        tried: list[str] = []
        for loc in app_candidates(explicit_url):
            client = cls(loc, transport=transport)
            try:
                # /api/status also asks the AI worker, which can be slow while it is busy: allow some time.
                # No token on the probe: a wrong or reused address must not receive it.
                r = client.http.get("/api/status", timeout=15.0, auth=None)
                if r.status_code == 200 and isinstance(r.json(), dict) and "mode" in r.json():
                    return client
                tried.append(f"{loc.url} ({loc.source}): HTTP {r.status_code}")
            except (httpx.HTTPError, ValueError) as e:
                tried.append(f"{loc.url} ({loc.source}): {type(e).__name__}")
            client.close()
            if loc.explicit:
                break  # an explicit address is not silently replaced by another one
        raise AppError("The Mantis app is not reachable. Start it with scripts\\start.ps1 (or ./scripts/start.sh), set its "
                       "address with `mantis -set-url <address>` (or pass -url), or use `mantis -simple`.\n"
                       "  Tried: " + "\n         ".join(tried))

    @staticmethod
    def probe(url: str, transport: httpx.BaseTransport | None = None) -> dict | None:
        """/api/status of the app at `url` (no token), or None when it doesn't answer as a Mantis app."""
        try:
            with httpx.Client(base_url=url, headers=HEADERS, timeout=15.0, transport=transport) as http:
                r = http.get("/api/status")
                body = r.json() if r.status_code == 200 else None
                return body if isinstance(body, dict) and "mode" in body else None
        except (httpx.HTTPError, ValueError):
            return None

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

    def current_account(self) -> dict | None:
        """/api/auth/me when the saved Mantis tokens are valid (renewed if needed), otherwise None."""
        if not credentials.load_mantis(self.url):
            return None
        me = self.me()
        if me.get("authenticated"):
            return me
        # /api/auth/me is public, so an expired token reads as "signed out" instead of a 401: renew and ask again.
        if self.auth.refresh_now():
            me = self.me()
            if me.get("authenticated"):
                return me
        return None
    def recheck_copilot(self) -> dict:
        return self._json("POST", "/api/github/recheck")

    def settings(self) -> dict:
        return self._json("GET", "/api/me/settings")

    # ------------------------------------------------------------------ runs (planning/13: runs own their documents)
    def runs(self) -> list[dict]:
        data = self._json("GET", "/api/runs")
        return data if isinstance(data, list) else []

    def create_run(self, name: str) -> dict:
        return self._json("POST", "/api/runs", json={"name": name})

    def run_detail(self, run_id: str) -> dict:
        return self._json("GET", f"/api/runs/{run_id}")

    def find_run(self, ref: str) -> dict:
        """A run of the account by id, short id, name (case-insensitive) or its number in `mantis -runs`."""
        runs = self.runs()
        ref = ref.strip()
        if ref.isdigit() and 1 <= int(ref) <= len(runs):
            return runs[int(ref) - 1]
        exact = [r for r in runs if ref in (r.get("id"), r.get("shortId")) or str(r.get("name", "")).lower() == ref.lower()]
        if len(exact) == 1:
            return exact[0]
        partial = [r for r in runs if str(r.get("name", "")).lower().startswith(ref.lower())]
        if len(partial) == 1:
            return partial[0]
        if exact or partial:
            raise AppError(f"More than one run matches '{ref}': use its id (mantis -runs).")
        raise AppError(f"No run of yours matches '{ref}' (archived runs don't count). See `mantis -runs`.")

    # ------------------------------------------------------------------ pipeline
    def upload_documents(self, run_id: str, files: list[Path], max_files: int = 10) -> list[dict]:
        """Uploads into the run in batches of at most `max_files` (the app's limit per upload); returns one result
        per file ({id, fileName, duplicate} or {fileName, error})."""
        results: list[dict] = []
        batch: list[Path] = []
        size = 0
        for f in files + [None]:  # type: ignore[list-item]
            if f is not None and (not batch or (len(batch) < max_files
                                                and size + f.stat().st_size <= UPLOAD_BATCH_BYTES)):
                batch.append(f)
                size += f.stat().st_size
                continue
            if batch:
                handles = [(p.name, p.open("rb")) for p in batch]
                try:
                    data = self._json("POST", f"/api/runs/{run_id}/documents", timeout=600.0,
                                      files=[("files", (n, h, "application/octet-stream")) for n, h in handles])
                finally:
                    for _, h in handles:
                        h.close()
                results.extend(data if isinstance(data, list) else [])
            batch, size = ([f], f.stat().st_size) if f is not None else ([], 0)
        return results

    def upload_golden(self, csv_path: Path, run_id: str | None = None) -> dict:
        """Adds the CSV to the account's library and, with `run_id`, makes the run use it (the default for new runs
        doesn't change)."""
        data = {"name": csv_path.stem, "makeDefault": "false"}
        if run_id:
            data["runId"] = run_id
        with csv_path.open("rb") as fh:
            r = self._call("POST", "/api/golden-sets", data=data, files={"file": (csv_path.name, fh, "text/csv")})
        body = _body(r)
        if r.status_code == 422:
            raise AppError("Golden records invalid:\n  " + "\n  ".join(str(e) for e in body.get("errors", [])[:20]))
        if r.status_code != 200:
            raise AppError(_message(body) or f"Golden records upload failed (HTTP {r.status_code}).")
        return body

    def execute(self, run_id: str, settings: dict, documents: str = "all") -> dict:
        """Execution #n of the run: all its documents or only the new ones."""
        models = {k: v for k, v in (settings.get("models") or {}).items()
                  if k in ("classify", "extract", "investigate", "local_extract") and v}
        return self._json("POST", f"/api/runs/{run_id}/executions", ok=(200, 202), json={
            "documents": documents, "policyProfile": settings.get("policyProfile"),
            "useCopilot": settings.get("useCopilot", True), "pipelineMode": settings.get("pipelineMode", "hybrid"),
            "models": models})

    def run(self, execution_id: str) -> dict:
        return self._json("GET", f"/api/executions/{execution_id}")

    def cancel(self, execution_id: str) -> None:
        self._call("POST", f"/api/executions/{execution_id}/cancel")

    def download_artifact(self, execution_id: str, name: str, dest: Path) -> Path:
        r = self._call("GET", f"/api/executions/{execution_id}/artifacts/{name}")
        if r.status_code != 200:
            raise AppError(f"Could not download {name} (HTTP {r.status_code}).")
        dest.mkdir(parents=True, exist_ok=True)
        path = dest / Path(name).name
        path.write_bytes(r.content)
        return path

    # ------------------------------------------------------------------ telemetry (KPIs per execution)
    def telemetry_summary(self, execution_id: str) -> dict:
        return self._json("GET", "/api/telemetry/summary", params={"executionId": execution_id})

    def telemetry_documents(self, execution_id: str) -> list[dict]:
        data = self._json("GET", "/api/telemetry/documents", params={"executionId": execution_id})
        return data if isinstance(data, list) else []


def _body(r: httpx.Response):
    try:
        return r.json()
    except ValueError:
        return {}


def _message(data) -> str | None:
    if isinstance(data, dict):
        # run rules answer {error: code, message: text}; other endpoints {error: text}
        return data.get("message") or data.get("error") or data.get("detail") or data.get("title")
    return None
