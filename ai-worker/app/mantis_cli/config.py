"""Where the mantis CLI keeps its files and how it finds the Mantis app."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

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
MAX_DOCUMENT_BYTES = 50 * 1024 * 1024  # backend default (Cae:MaxUploadBytes); the app has the final word


def home() -> Path:
    """$MANTIS_HOME or ~/.mantis (credentials fallback, settings cache, app discovery file)."""
    return Path(os.environ.get("MANTIS_HOME") or Path.home() / ".mantis")


def github_client_id() -> str:
    return os.environ.get("MANTIS_GITHUB_CLIENT_ID") or DEFAULT_GITHUB_CLIENT_ID


@dataclass
class AppLocation:
    url: str
    source: str  # where the URL came from, shown to the user


def app_candidates(explicit: str | None = None) -> list[AppLocation]:
    """Ordered places to look for the app: -url, $MANTIS_URL, the file the Development backend writes, Production-style."""
    found: list[AppLocation] = []
    if explicit:
        found.append(AppLocation(explicit.rstrip("/"), "-url"))
    if env := os.environ.get("MANTIS_URL"):
        found.append(AppLocation(env.rstrip("/"), "MANTIS_URL"))
    disc = home() / "app.json"
    try:
        data = json.loads(disc.read_text(encoding="utf-8"))
        if isinstance(data, dict) and data.get("url"):
            found.append(AppLocation(str(data["url"]).rstrip("/"), f"{disc} (Development)"))
    except (OSError, ValueError):
        pass
    found.append(AppLocation(PRODUCTION_STYLE_URL, "Production-style default"))
    seen: set[str] = set()
    return [c for c in found if not (c.url in seen or seen.add(c.url))]


# ---------------------------------------------------------------- settings cache (for -simple, which never calls the app)
def save_settings_cache(settings: dict, url: str) -> None:
    home().mkdir(parents=True, exist_ok=True)
    (home() / "settings.json").write_text(json.dumps(
        {"settings": settings, "from": url, "at": datetime.now(UTC).isoformat()}, indent=2), encoding="utf-8")


def load_settings_cache() -> dict | None:
    try:
        data = json.loads((home() / "settings.json").read_text(encoding="utf-8"))
        return data if isinstance(data, dict) and isinstance(data.get("settings"), dict) else None
    except (OSError, ValueError):
        return None
