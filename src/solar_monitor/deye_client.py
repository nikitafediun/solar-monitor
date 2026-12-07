"""Read-only client for the Deye Cloud OpenAPI.

Only monitoring endpoints are allowed (see READ_ONLY_PATHS). Control endpoints
such as /order/... or /strategy/... are refused before any request is sent,
because this system powers a real house.
"""
from __future__ import annotations

import hashlib
import logging
import time
from collections import Counter
from typing import Any, Callable, Iterable

import requests

log = logging.getLogger(__name__)

TOKEN_PATH = "/v1.0/account/token"
READ_ONLY_PATHS = frozenset(
    {
        TOKEN_PATH,
        "/v1.0/station/list",
        "/v1.0/station/device",
        "/v1.0/station/latest",
        "/v1.0/device/latest",
    }
)
RETRY_STATUSES = frozenset({429, 500, 502, 503, 504})
DEVICE_LATEST_BATCH = 10  # documented maximum serial numbers per device/latest call
DEFAULT_TOKEN_LIFETIME = 3600.0  # used only if the response has no usable expiresIn


class DeyeApiError(Exception):
    """The API could not be reached or answered with an error."""

    def __init__(self, message: str, *, status: int | None = None, code: str | None = None):
        super().__init__(message)
        self.status = status
        self.code = code


class DeyeClient:
    """Small read-only Deye Cloud client with token cache, retries and call counting.

    Every HTTP attempt (including token requests and retries) is counted in
    ``self.calls`` and reported to ``on_call(path)`` so it can be persisted.
    """

    def __init__(
        self,
        base_url: str,
        app_id: str,
        app_secret: str,
        email: str,
        password: str,
        *,
        session: Any = None,
        timeout: float = 20.0,
        max_retries: int = 4,
        backoff_base: float = 2.0,
        backoff_max: float = 60.0,
        token_refresh_margin: float = 3600.0,
        sleep: Callable[[float], None] = time.sleep,
        clock: Callable[[], float] = time.time,
        on_call: Callable[[str], None] | None = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self._app_id = app_id
        self._app_secret = app_secret
        self._email = email
        # The API itself expects the SHA-256 hex digest of the password; the
        # plain password is not kept.
        self._password_hash = hashlib.sha256(password.encode()).hexdigest().lower()
        self._session = session or requests.Session()
        self.timeout = timeout
        self.max_retries = max_retries
        self.backoff_base = backoff_base
        self.backoff_max = backoff_max
        self.token_refresh_margin = token_refresh_margin
        self._sleep = sleep
        self._clock = clock
        self._on_call = on_call
        self._token: str | None = None
        self._token_expires_at = 0.0
        self.calls: Counter[str] = Counter()

    def __repr__(self) -> str:  # never show credentials or the token
        return f"DeyeClient(base_url={self.base_url!r}, calls={sum(self.calls.values())})"

    # ----- token -------------------------------------------------------

    def _token_valid(self) -> bool:
        return self._token is not None and self._clock() < self._token_expires_at - self.token_refresh_margin

    def get_token(self) -> str:
        """Return a cached access token, requesting a new one when it is close to expiry."""
        if self._token_valid():
            return self._token  # type: ignore[return-value]
        data = self._post(
            TOKEN_PATH,
            {"appSecret": self._app_secret, "email": self._email, "password": self._password_hash},
            params={"appId": self._app_id},
            auth=False,
        )
        token = data.get("accessToken")
        if not token:
            raise DeyeApiError("token response has no accessToken", code=data.get("code"))
        try:
            lifetime = float(data.get("expiresIn"))
        except (TypeError, ValueError):
            lifetime = DEFAULT_TOKEN_LIFETIME
        self._token = token
        self._token_expires_at = self._clock() + lifetime
        log.info("got new access token, valid for %.1f h", lifetime / 3600)
        return token

    def invalidate_token(self) -> None:
        self._token = None
        self._token_expires_at = 0.0

    # ----- HTTP --------------------------------------------------------

    def _backoff(self, attempt: int, retry_after: str | None = None) -> float:
        if retry_after and retry_after.strip().isdigit():
            return min(float(retry_after), self.backoff_max)
        return min(self.backoff_base * (2**attempt), self.backoff_max)

    def _count(self, path: str) -> None:
        self.calls[path] += 1
        if self._on_call is not None:
            self._on_call(path)

    def _post(
        self,
        path: str,
        body: dict[str, Any],
        *,
        params: dict[str, str] | None = None,
        auth: bool = True,
    ) -> dict[str, Any]:
        if path not in READ_ONLY_PATHS:
            raise ValueError(f"refusing to call {path}: not a read-only monitoring endpoint")

        url = self.base_url + path
        reauthed = False
        attempt = 0
        while True:
            headers = {"Authorization": f"Bearer {self.get_token()}"} if auth else {}
            self._count(path)
            try:
                resp = self._session.post(url, json=body, params=params, headers=headers, timeout=self.timeout)
            except (requests.ConnectionError, requests.Timeout) as exc:
                if attempt >= self.max_retries:
                    raise DeyeApiError(f"{path}: network error after {attempt + 1} attempts: {exc}") from exc
                delay = self._backoff(attempt)
                log.warning("%s: network error (%s), retrying in %.0f s", path, type(exc).__name__, delay)
                self._sleep(delay)
                attempt += 1
                continue

            status = resp.status_code
            if status in RETRY_STATUSES:
                if attempt >= self.max_retries:
                    raise DeyeApiError(f"{path}: HTTP {status} after {attempt + 1} attempts", status=status)
                delay = self._backoff(attempt, resp.headers.get("Retry-After"))
                log.warning("%s: HTTP %s, retrying in %.0f s", path, status, delay)
                self._sleep(delay)
                attempt += 1
                continue
            if status == 401 and auth and not reauthed:
                log.info("%s: HTTP 401, requesting a new token", path)
                self.invalidate_token()
                reauthed = True
                continue
            if status >= 400:
                raise DeyeApiError(f"{path}: HTTP {status}", status=status)

            try:
                data = resp.json()
            except ValueError as exc:
                raise DeyeApiError(f"{path}: response is not JSON", status=status) from exc
            if not isinstance(data, dict) or data.get("success") is not True:
                code = data.get("code") if isinstance(data, dict) else None
                msg = data.get("msg") if isinstance(data, dict) else None
                raise DeyeApiError(f"{path}: API error code={code} msg={msg}", status=status, code=code)
            return data

    # ----- endpoints ---------------------------------------------------

    def list_stations(self, page_size: int = 20) -> list[dict[str, Any]]:
        """All stations of the account (POST /v1.0/station/list, paged)."""
        return self._paged("/v1.0/station/list", {}, "stationList", page_size)

    def list_devices(self, station_ids: Iterable[int], page_size: int = 200) -> list[dict[str, Any]]:
        """Devices of the given stations (POST /v1.0/station/device, paged)."""
        return self._paged("/v1.0/station/device", {"stationIds": list(station_ids)}, "deviceListItems", page_size)

    def station_latest(self, station_id: int) -> dict[str, Any]:
        """Latest aggregated values of one station (POST /v1.0/station/latest)."""
        return self._post("/v1.0/station/latest", {"stationId": station_id})

    def device_latest(self, serials: Iterable[str]) -> list[dict[str, Any]]:
        """Latest data points of devices, in batches of 10 (POST /v1.0/device/latest)."""
        serials = list(serials)
        items: list[dict[str, Any]] = []
        for i in range(0, len(serials), DEVICE_LATEST_BATCH):
            data = self._post("/v1.0/device/latest", {"deviceList": serials[i : i + DEVICE_LATEST_BATCH]})
            items.extend(data.get("deviceDataList") or [])
        return items

    def _paged(self, path: str, body: dict[str, Any], list_key: str, page_size: int) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        page = 1
        while True:
            data = self._post(path, {**body, "page": page, "size": page_size})
            batch = data.get(list_key) or []
            items.extend(batch)
            total = data.get("total")
            if not batch or len(batch) < page_size or (isinstance(total, int) and len(items) >= total):
                return items
            page += 1
