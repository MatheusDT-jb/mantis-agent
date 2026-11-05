"""GitHub OAuth Device Flow (the same OAuth App the Mantis web UI uses)."""

from __future__ import annotations

import time
from collections.abc import Callable
from dataclasses import dataclass

import httpx

DEVICE_CODE_URL = "https://github.com/login/device/code"
TOKEN_URL = "https://github.com/login/oauth/access_token"
USER_URL = "https://api.github.com/user"
GRANT = "urn:ietf:params:oauth:grant-type:device_code"


class AuthError(Exception):
    pass


@dataclass
class DeviceCode:
    device_code: str
    user_code: str
    verification_uri: str
    expires_in: int
    interval: int


def start(client_id: str, http: httpx.Client, scope: str = "read:user") -> DeviceCode:
    r = http.post(DEVICE_CODE_URL, data={"client_id": client_id, "scope": scope}, headers={"Accept": "application/json"})
    data = _json(r)
    if r.status_code >= 400 or "device_code" not in data:
        raise AuthError(data.get("error_description") or data.get("error") or f"GitHub answered {r.status_code}")
    return DeviceCode(data["device_code"], data["user_code"], data["verification_uri"], int(data.get("expires_in", 900)),
                      int(data.get("interval", 5)))


def wait_for_token(client_id: str, code: DeviceCode, http: httpx.Client,
                   sleep: Callable[[float], None] = time.sleep, clock: Callable[[], float] = time.monotonic) -> str:
    """Polls until the user enters the code (or it expires / is denied). Returns the access token."""
    interval = max(code.interval, 1)
    deadline = clock() + code.expires_in
    while clock() < deadline:
        sleep(interval)
        r = http.post(TOKEN_URL, data={"client_id": client_id, "device_code": code.device_code, "grant_type": GRANT},
                      headers={"Accept": "application/json"})
        data = _json(r)
        if token := data.get("access_token"):
            return token
        err = data.get("error")
        if err == "authorization_pending":
            continue
        if err == "slow_down":
            interval = int(data.get("interval") or interval + 5)
            continue
        if err == "expired_token":
            raise AuthError("The code expired. Run `mantis -auth` again.")
        if err == "access_denied":
            raise AuthError("Sign-in was cancelled on GitHub.")
        raise AuthError(data.get("error_description") or err or f"GitHub answered {r.status_code}")
    raise AuthError("The code expired. Run `mantis -auth` again.")


def get_login(token: str, http: httpx.Client) -> str | None:
    """GitHub login for a token, or None when GitHub rejects it."""
    r = http.get(USER_URL, headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json"})
    if r.status_code != 200:
        return None
    return _json(r).get("login")


def _json(r: httpx.Response) -> dict:
    try:
        data = r.json()
        return data if isinstance(data, dict) else {}
    except ValueError:
        return {}
