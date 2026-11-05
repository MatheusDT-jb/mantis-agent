"""Where the mantis CLI keeps its files and how it finds the Mantis app."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

# GitHub OAuth App with Device Flow used by the Mantis app (aspire/AppHost/appsettings.json, GitHub:ClientId).
DEFAULT_GITHUB_CLIENT_ID = "Ov23lisPW9jhekZcKOs9"
# Production-style environment: nginx serves the UI and proxies /api on a fixed port.
PRODUCTION_STYLE_URL = "http://localhost:8088"
# Same list as the backend upload (backend/Cae.Backend/Endpoints/DocumentEndpoints.cs, AllowedExtensions).
ALLOWED_EXTENSIONS = {
    ".pdf", ".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp", ".webp", ".docx", ".doc", ".rtf", ".odt", ".xlsx", ".xlsm",
    ".xls", ".ods", ".csv", ".tsv", ".pptx", ".ppt", ".odp", ".txt", ".md", ".markdown", ".html", ".htm", ".xml", ".json",
    ".eml", ".msg", ".zip",
}
MAX_DOCUMENT_BYTES = 50 * 1024 * 1024  # offline ceiling; app runs also apply the app's limit from /api/status


def home() -> Path:
    """$MANTIS_HOME or ~/.mantis (credentials fallback, settings cache, app discovery file, saved app address)."""
    return Path(os.environ.get("MANTIS_HOME") or Path.home() / ".mantis")


def github_client_id() -> str:
    return os.environ.get("MANTIS_GITHUB_CLIENT_ID") or DEFAULT_GITHUB_CLIENT_ID


def normalize_app_url(url: str) -> str:
    """`http(s)://host[:port][/base]` without a trailing slash, lower-case scheme and host. A pasted MCP or API address
    (…/mcp, …/api) is cut back to the app. Raises ValueError when it isn't an http(s) address."""
    raw = (url or "").strip()
    if raw and "://" not in raw:
        raw = "http://" + raw  # localhost:8765
    parts = urlsplit(raw)
    if parts.scheme.lower() not in ("http", "https") or not parts.hostname:
        raise ValueError(f"Not an http(s) address: {url!r} (e.g. http://localhost:8765 or https://mantis.example.com)")
    path = parts.path.rstrip("/")
    for suffix in ("/mcp", "/api"):
        if path.lower().endswith(suffix):
            path = path[: -len(suffix)]
    return urlunsplit((parts.scheme.lower(), parts.netloc.lower(), path, "", "")).rstrip("/")


def _config_file() -> Path:
    return home() / "config.json"


def saved_url() -> str | None:
    """The address saved with `mantis -set-url`, or None (automatic)."""
    try:
        data = json.loads(_config_file().read_text(encoding="utf-8"))
        return data.get("url") if isinstance(data, dict) and isinstance(data.get("url"), str) else None
    except (OSError, ValueError):
        return None


def save_url(url: str | None) -> None:
    """Saves the app address (None: back to automatic)."""
    path = _config_file()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        data = data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        data = {}
    if url is None:
        data.pop("url", None)
    else:
        data["url"] = url
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2), encoding="utf-8")


def discovered_url() -> str | None:
    """The address the Development backend wrote to app.json, or None."""
    try:
        data = json.loads((home() / "app.json").read_text(encoding="utf-8"))
        return str(data["url"]).rstrip("/") if isinstance(data, dict) and data.get("url") else None
    except (OSError, ValueError):
        return None


@dataclass
class AppLocation:
    url: str
    source: str  # where the URL came from, shown to the user
    explicit: bool = False  # chosen by the user: not silently replaced by another address when it doesn't answer


def app_candidates(explicit: str | None = None) -> list[AppLocation]:
    """Ordered places to look for the app: -url, $MANTIS_URL, the address saved with `mantis -set-url`, the file the
    Development backend writes, Production-style."""
    found: list[AppLocation] = []
    if explicit:
        found.append(AppLocation(_safe_normalize(explicit), "-url", True))
    if env := os.environ.get("MANTIS_URL"):
        found.append(AppLocation(_safe_normalize(env), "MANTIS_URL", True))
    if saved := saved_url():
        found.append(AppLocation(saved, "saved with mantis -set-url", True))
    if disc := discovered_url():
        found.append(AppLocation(disc, f"{home() / 'app.json'} (Development)"))
    found.append(AppLocation(PRODUCTION_STYLE_URL, "Production-style default"))
    seen: set[str] = set()
    return [c for c in found if not (c.url in seen or seen.add(c.url))]


def _safe_normalize(url: str) -> str:
    try:
        return normalize_app_url(url)
    except ValueError:
        return url.rstrip("/")
