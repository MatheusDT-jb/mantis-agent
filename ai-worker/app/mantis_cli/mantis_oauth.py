"""Mantis OAuth for the CLI (planning/12-accounts-oauth.md §4, §7): the device flow for `mantis -auth`, refresh-token
rotation, revocation for `mantis -logout`, and the httpx auth that puts the access token on every app request."""

from __future__ import annotations

import time
from collections.abc import Callable, Generator

import httpx

from . import credentials, device_flow
from .device_flow import AuthError, DeviceCode

CLIENT_ID = "mantis-cli"
# Everything `mantis -r` and `-tel` do, plus `copilot`: a run with the account's Copilot settings uses the linked GitHub
# account server-side, which tokens may only do with that scope (planning/10 D11).
SCOPES = ("offline_access documents:read documents:write golden:read golden:write runs:read runs:write "
          "reviews:write telemetry:read copilot")
DEVICE_PATH = "/oauth/device"
TOKEN_PATH = "/oauth/token"
REVOKE_PATH = "/oauth/revoke"
AGAIN = "mantis -auth"
REFRESH_MARGIN = 60  # seconds before expiry when the access token is renewed ahead of time

__all__ = ["AuthError", "DeviceCode", "MantisAuth", "refresh", "revoke", "start", "wait_for_tokens"]


def start(app_url: str, http: httpx.Client) -> DeviceCode:
    return device_flow.start(app_url + DEVICE_PATH, {"client_id": CLIENT_ID, "scope": SCOPES}, http, "Mantis")


def wait_for_tokens(app_url: str, code: DeviceCode, http: httpx.Client,
                    sleep: Callable[[float], None] | None = None, clock: Callable[[], float] | None = None) -> dict:
    """Polls until the user approves the device in the browser. Returns the stored token set."""
    body = device_flow.poll(app_url + TOKEN_PATH, CLIENT_ID, code, http, who="Mantis", again=AGAIN, sleep=sleep, clock=clock)
    return _token_set(body)


def refresh(app_url: str, refresh_token: str, http: httpx.Client) -> dict | None:
    """New token set (the refresh token rotates), or None when the grant is gone (revoked, expired, reused)."""
    try:
        r = http.post(app_url + TOKEN_PATH, data={"grant_type": "refresh_token", "refresh_token": refresh_token,
                                                  "client_id": CLIENT_ID}, headers={"Accept": "application/json"})
    except httpx.HTTPError:
        return None
    body = device_flow.json_body(r)
    if r.status_code != 200 or not body.get("access_token"):
        return None
    tokens = _token_set(body)
    tokens.setdefault("refresh_token", refresh_token)  # a server that doesn't rotate keeps the old one valid
    return tokens


def revoke(app_url: str, token: str, http: httpx.Client) -> bool:
    try:
        r = http.post(app_url + REVOKE_PATH, data={"token": token, "token_type_hint": "refresh_token", "client_id": CLIENT_ID})
        return r.status_code == 200
    except httpx.HTTPError:
        return False


def _token_set(body: dict) -> dict:
    tokens = {"access_token": body["access_token"], "expires_at": time.time() + int(body.get("expires_in") or 3600)}
    if body.get("refresh_token"):
        tokens["refresh_token"] = body["refresh_token"]
    return tokens


class MantisAuth(httpx.Auth):
    """Adds the saved access token to each request, renews it shortly before it expires, and once more after a 401.
    Rotated refresh tokens are saved right away, so a crash can't leave an already-used one behind."""

    def __init__(self, app_url: str, transport: httpx.BaseTransport | None = None):
        self.app_url = app_url
        self.transport = transport

    def refresh_now(self) -> bool:
        tokens = credentials.load_mantis(self.app_url)
        if not tokens or not tokens.get("refresh_token"):
            return False
        with httpx.Client(timeout=30.0, transport=self.transport) as http:
            new = refresh(self.app_url, tokens["refresh_token"], http)
        if new is None:
            credentials.save_mantis(self.app_url, None)  # the grant is gone: the next command signs in again
            return False
        credentials.save_mantis(self.app_url, new)
        return True

    def auth_flow(self, request: httpx.Request) -> Generator[httpx.Request, httpx.Response, None]:
        tokens = credentials.load_mantis(self.app_url)
        if tokens and tokens.get("expires_at", 0) < time.time() + REFRESH_MARGIN and self.refresh_now():
            tokens = credentials.load_mantis(self.app_url)
        if tokens:
            request.headers["Authorization"] = "Bearer " + tokens["access_token"]
        response = yield request
        if response.status_code == 401 and tokens and self.refresh_now():
            request.headers["Authorization"] = "Bearer " + credentials.load_mantis(self.app_url)["access_token"]
            yield request
