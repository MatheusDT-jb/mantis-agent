"""OAuth 2.0 Device Authorization Grant (RFC 8628): shared by the GitHub sign-in (for `-simple`) and the Mantis
sign-in (for `-r` and `-tel`)."""

from __future__ import annotations

import time
from collections.abc import Callable
from dataclasses import dataclass

import httpx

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
    verification_uri_complete: str | None = None


def start(url: str, data: dict, http: httpx.Client, who: str) -> DeviceCode:
    r = http.post(url, data=data, headers={"Accept": "application/json"})
    body = json_body(r)
    if r.status_code >= 400 or "device_code" not in body:
        raise AuthError(body.get("error_description") or body.get("error") or f"{who} answered {r.status_code}")
    return DeviceCode(body["device_code"], body["user_code"], body["verification_uri"], int(body.get("expires_in", 900)),
                      int(body.get("interval", 5)), body.get("verification_uri_complete"))


def poll(token_url: str, client_id: str, code: DeviceCode, http: httpx.Client, *, who: str, again: str,
         sleep: Callable[[float], None] | None = None, clock: Callable[[], float] | None = None) -> dict:
    """Polls the token endpoint until the user approves (or the code expires / is denied). Returns the token response."""
    sleep = sleep or time.sleep
    clock = clock or time.monotonic
    interval = max(code.interval, 1)
    deadline = clock() + code.expires_in
    while clock() < deadline:
        sleep(interval)
        r = http.post(token_url, data={"client_id": client_id, "device_code": code.device_code, "grant_type": GRANT},
                      headers={"Accept": "application/json"})
        body = json_body(r)
        if body.get("access_token"):
            return body
        err = body.get("error")
        if err == "authorization_pending":
            continue
        if err == "slow_down":
            interval = int(body.get("interval") or interval + 5)
            continue
        if err == "expired_token":
            raise AuthError(f"The code expired. Run `{again}` again.")
        if err == "access_denied":
            raise AuthError(f"Sign-in was cancelled on {who}.")
        raise AuthError(body.get("error_description") or err or f"{who} answered {r.status_code}")
    raise AuthError(f"The code expired. Run `{again}` again.")


def json_body(r: httpx.Response) -> dict:
    try:
        data = r.json()
        return data if isinstance(data, dict) else {}
    except ValueError:
        return {}
