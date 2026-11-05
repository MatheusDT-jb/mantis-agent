"""Credential store: the Mantis OAuth tokens from `mantis -auth` and the GitHub token from `mantis -simple -auth`.

Kept in the OS credential store (Windows Credential Manager, macOS Keychain, Secret Service) through `keyring`.
Without a usable keyring (headless Linux, CI) or with MANTIS_CREDENTIAL_STORE=file, they go to
$MANTIS_HOME/credentials.json, readable only by the current user.
"""

from __future__ import annotations

import json
import os
import stat
from datetime import UTC, datetime

from .config import home

SERVICE = "mantis"
_GITHUB = "github"
_MANTIS = "mantis-oauth"  # one entry per app: mantis-oauth:<app address>; the bare key is the first version's (no app)
_LEGACY_SESSION = "app-session"  # app cookie of the first CLI version, deleted on the next sign-in


def _use_file() -> bool:
    if os.environ.get("MANTIS_CREDENTIAL_STORE", "").lower() == "file":
        return True
    try:
        import keyring
        from keyring.backends import fail

        return isinstance(keyring.get_keyring(), fail.Keyring)
    except Exception:  # noqa: BLE001
        return True


def _file():
    return home() / "credentials.json"


def _read_file() -> dict:
    try:
        data = json.loads(_file().read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_file(data: dict) -> None:
    path = _file()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2), encoding="utf-8")
    try:
        os.chmod(path, stat.S_IRUSR | stat.S_IWUSR)
    except OSError:
        pass


def _get(name: str) -> str | None:
    if _use_file():
        return _read_file().get(name)
    import keyring

    return keyring.get_password(SERVICE, name)


def _set(name: str, value: str | None) -> None:
    if _use_file():
        data = _read_file()
        if value is None:
            data.pop(name, None)
        else:
            data[name] = value
        _write_file(data)
        return
    import keyring
    from keyring.errors import PasswordDeleteError

    if value is None:
        try:
            keyring.delete_password(SERVICE, name)
        except PasswordDeleteError:
            pass
    else:
        keyring.set_password(SERVICE, name, value)


def where() -> str:
    return str(_file()) if _use_file() else "the operating system's credential store"


def load_github() -> dict | None:
    """{"token", "login", "saved_at"} or None."""
    raw = _get(_GITHUB)
    if not raw:
        return None
    try:
        data = json.loads(raw)
        return data if isinstance(data, dict) and data.get("token") else None
    except ValueError:
        return None


def save_github(token: str | None, login: str | None = None) -> None:
    """Saves the GitHub token used by `-simple` (None deletes it)."""
    _set(_GITHUB, None if token is None else
         json.dumps({"token": token, "login": login, "saved_at": datetime.now(UTC).isoformat()}))


def load_mantis(app_url: str) -> dict | None:
    """{"access_token", "refresh_token", "expires_at"} from `mantis -auth` for this app, or None. A sign-in belongs to
    the app address it was made at: its tokens are never sent to another one (switching with -set-url keeps both)."""
    raw = _get(_mantis_key(app_url))
    if not raw:
        return None
    try:
        data = json.loads(raw)
        return data if isinstance(data, dict) and data.get("access_token") else None
    except ValueError:
        return None


def save_mantis(app_url: str, tokens: dict | None) -> None:
    """Saves this app's Mantis token set (None deletes it). Sign-ins of the first versions, not tied to an app, go."""
    _set(_mantis_key(app_url), None if tokens is None else json.dumps(tokens))
    _set(_MANTIS, None)
    _set(_LEGACY_SESSION, None)


def _mantis_key(app_url: str) -> str:
    from .config import normalize_app_url

    try:
        url = normalize_app_url(app_url)
    except ValueError:
        url = app_url.rstrip("/")
    return f"{_MANTIS}:{url}"
