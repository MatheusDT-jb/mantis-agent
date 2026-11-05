"""Credential store: the GitHub token from `mantis -auth` and the app session cookie.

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
_SESSION = "app-session"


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


def save_github(token: str, login: str) -> None:
    _set(_GITHUB, json.dumps({"token": token, "login": login, "saved_at": datetime.now(UTC).isoformat()}))
    _set(_SESSION, None)  # a new GitHub sign-in starts a new app session


def load_session() -> str | None:
    return _get(_SESSION)


def save_session(cookie: str | None) -> None:
    _set(_SESSION, cookie)
