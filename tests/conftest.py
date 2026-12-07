"""Shared test helpers: a fake HTTP session so tests never touch the network."""
from __future__ import annotations

import json
import pathlib
from typing import Any

import pytest

FIXTURES = pathlib.Path(__file__).parent / "fixtures"


def load_fixture(name: str) -> dict[str, Any]:
    return json.loads((FIXTURES / name).read_text())


class FakeResponse:
    def __init__(self, status_code: int = 200, body: Any = None, headers: dict[str, str] | None = None):
        self.status_code = status_code
        self._body = body
        self.headers = headers or {}

    def json(self) -> Any:
        if isinstance(self._body, Exception):
            raise self._body
        return self._body


class FakeSession:
    """Answers POST requests from per-path queues and records every request."""

    def __init__(self) -> None:
        self.queues: dict[str, list[Any]] = {}
        self.requests: list[dict[str, Any]] = []

    def add(self, path: str, *responses: Any) -> None:
        self.queues.setdefault(path, []).extend(responses)

    def post(self, url, json=None, params=None, headers=None, timeout=None):
        path = url.split("deyecloud.test", 1)[1]
        self.requests.append({"path": path, "json": json, "params": params, "headers": headers or {}})
        queue = self.queues.get(path)
        if not queue:
            raise AssertionError(f"unexpected request to {path}")
        item = queue.pop(0) if len(queue) > 1 else queue[0]
        if isinstance(item, Exception):
            raise item
        return item

    def paths(self) -> list[str]:
        return [r["path"] for r in self.requests]


def token_response(token: str = "tok-1", expires_in: str = "5183999") -> FakeResponse:
    return FakeResponse(200, {"code": "1000000", "msg": "success", "success": True, "requestId": "x",
                              "accessToken": token, "expiresIn": expires_in, "tokenType": "bearer"})


class Clock:
    def __init__(self, now: float = 1_800_000_000.0) -> None:
        self.now = now

    def __call__(self) -> float:
        return self.now


@pytest.fixture
def session() -> FakeSession:
    return FakeSession()


@pytest.fixture
def clock() -> Clock:
    return Clock()


@pytest.fixture
def make_client(session, clock):
    from solar_monitor.deye_client import DeyeClient

    def _make(**kwargs):
        sleeps: list[float] = []
        client = DeyeClient("https://eu1.deyecloud.test", "app-id", "app-secret", "user@example.com", "pw",
                            session=session, clock=clock, sleep=sleeps.append, **kwargs)
        client.sleeps = sleeps  # type: ignore[attr-defined]
        return client

    return _make
