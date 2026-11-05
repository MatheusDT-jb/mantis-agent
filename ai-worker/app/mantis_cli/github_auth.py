"""GitHub OAuth Device Flow (the same OAuth App the Mantis web UI uses to link GitHub). The CLI uses it only for
`mantis -simple`, which calls Copilot directly with the user's GitHub account."""

from __future__ import annotations

from collections.abc import Callable

import httpx

from . import device_flow
from .device_flow import AuthError, DeviceCode

DEVICE_CODE_URL = "https://github.com/login/device/code"
TOKEN_URL = "https://github.com/login/oauth/access_token"
USER_URL = "https://api.github.com/user"
AGAIN = "mantis -simple -auth"

__all__ = ["AuthError", "DeviceCode", "get_login", "start", "wait_for_token"]


def start(client_id: str, http: httpx.Client, scope: str = "read:user") -> DeviceCode:
    return device_flow.start(DEVICE_CODE_URL, {"client_id": client_id, "scope": scope}, http, "GitHub")


def wait_for_token(client_id: str, code: DeviceCode, http: httpx.Client,
                   sleep: Callable[[float], None] | None = None, clock: Callable[[], float] | None = None) -> str:
    """Polls until the user enters the code (or it expires / is denied). Returns the access token."""
    return device_flow.poll(TOKEN_URL, client_id, code, http, who="GitHub", again=AGAIN, sleep=sleep, clock=clock)["access_token"]


def get_login(token: str, http: httpx.Client) -> str | None:
    """GitHub login for a token, or None when GitHub rejects it."""
    r = http.get(USER_URL, headers={"Authorization": "Bearer " + token, "Accept": "application/vnd.github+json"})
    if r.status_code != 200:
        return None
    return device_flow.json_body(r).get("login")