import hashlib

import pytest
import requests

from conftest import FakeResponse, load_fixture, token_response
from solar_monitor.deye_client import DeyeApiError

TOKEN = "/v1.0/account/token"


def ok(name):
    return FakeResponse(200, load_fixture(name))


def test_token_request_uses_app_id_query_and_sha256_password(make_client, session):
    session.add(TOKEN, token_response())
    client = make_client()

    assert client.get_token() == "tok-1"
    req = session.requests[0]
    assert req["params"] == {"appId": "app-id"}
    assert req["json"]["password"] == hashlib.sha256(b"pw").hexdigest()
    assert req["json"]["email"] == "user@example.com"
    assert "Authorization" not in req["headers"]


def test_token_is_cached_until_close_to_expiry(make_client, session, clock):
    session.add(TOKEN, token_response("tok-1", "7200"), token_response("tok-2", "7200"))
    client = make_client(token_refresh_margin=600)

    assert client.get_token() == "tok-1"
    clock.now += 6000  # 1200 s left, still outside the 600 s margin
    assert client.get_token() == "tok-1"
    clock.now += 700  # 500 s left, inside the margin
    assert client.get_token() == "tok-2"
    assert session.paths().count(TOKEN) == 2


def test_missing_expires_in_falls_back_to_default(make_client, session):
    session.add(TOKEN, token_response(expires_in=None))
    client = make_client(token_refresh_margin=0)
    client.get_token()
    assert client.get_token() == "tok-1"
    assert session.paths().count(TOKEN) == 1


def test_station_latest_sends_bearer_token_and_returns_body(make_client, session):
    session.add(TOKEN, token_response())
    session.add("/v1.0/station/latest", ok("station_latest.json"))
    client = make_client()

    data = client.station_latest(100001)

    assert data["batterySOC"] == 52.0
    req = session.requests[-1]
    assert req["json"] == {"stationId": 100001}
    assert req["headers"]["Authorization"] == "Bearer tok-1"


def test_list_stations_and_devices_parse_real_shapes(make_client, session):
    session.add(TOKEN, token_response())
    session.add("/v1.0/station/list", ok("station_list.json"))
    session.add("/v1.0/station/device", ok("station_device.json"))
    client = make_client()

    stations = client.list_stations()
    devices = client.list_devices([s["id"] for s in stations])

    assert [s["id"] for s in stations] == [100001]
    assert [d["deviceType"] for d in devices] == ["COLLECTOR", "INVERTER", "BATTERY", "BATTERY"]
    assert session.requests[-1]["json"] == {"stationIds": [100001], "page": 1, "size": 200}


def test_paging_requests_next_page_until_total(make_client, session):
    page1 = {"success": True, "total": 3, "stationList": [{"id": 1}, {"id": 2}]}
    page2 = {"success": True, "total": 3, "stationList": [{"id": 3}]}
    session.add(TOKEN, token_response())
    session.add("/v1.0/station/list", FakeResponse(200, page1), FakeResponse(200, page2))
    client = make_client()

    assert [s["id"] for s in client.list_stations(page_size=2)] == [1, 2, 3]
    assert [r["json"]["page"] for r in session.requests[1:]] == [1, 2]


def test_device_latest_batches_ten_serials_per_call(make_client, session):
    session.add(TOKEN, token_response())
    session.add("/v1.0/device/latest", FakeResponse(200, {"success": True, "deviceDataList": [{"deviceSn": "x"}]}))
    client = make_client()

    items = client.device_latest([f"SN{i}" for i in range(23)])

    batches = [r["json"]["deviceList"] for r in session.requests if r["path"] == "/v1.0/device/latest"]
    assert [len(b) for b in batches] == [10, 10, 3]
    assert len(items) == 3


@pytest.mark.parametrize("status", [429, 500, 502, 503, 504])
def test_retries_with_exponential_backoff_on_429_and_5xx(make_client, session, status):
    session.add(TOKEN, token_response())
    session.add("/v1.0/station/latest", FakeResponse(status), FakeResponse(status), ok("station_latest.json"))
    client = make_client()

    assert client.station_latest(1)["success"] is True
    assert client.sleeps == [2.0, 4.0]
    assert client.calls["/v1.0/station/latest"] == 3


def test_retry_after_header_is_respected(make_client, session):
    session.add(TOKEN, token_response())
    session.add("/v1.0/station/latest", FakeResponse(429, headers={"Retry-After": "17"}), ok("station_latest.json"))
    client = make_client()
    client.station_latest(1)
    assert client.sleeps == [17.0]


def test_gives_up_after_max_retries(make_client, session):
    session.add(TOKEN, token_response())
    session.add("/v1.0/station/latest", FakeResponse(503))
    client = make_client(max_retries=2)

    with pytest.raises(DeyeApiError) as err:
        client.station_latest(1)
    assert err.value.status == 503
    assert client.sleeps == [2.0, 4.0]
    assert client.calls["/v1.0/station/latest"] == 3


def test_network_errors_are_retried(make_client, session):
    session.add(TOKEN, token_response())
    session.add("/v1.0/station/latest", requests.ConnectionError("boom"), ok("station_latest.json"))
    client = make_client()
    assert client.station_latest(1)["batterySOC"] == 52.0
    assert client.sleeps == [2.0]


def test_401_gets_new_token_once(make_client, session):
    session.add(TOKEN, token_response("old"), token_response("new"))
    session.add("/v1.0/station/latest", FakeResponse(401), ok("station_latest.json"))
    client = make_client()

    client.station_latest(1)

    auth = [r["headers"].get("Authorization") for r in session.requests if r["path"] == "/v1.0/station/latest"]
    assert auth == ["Bearer old", "Bearer new"]


def test_api_level_error_raises_with_code(make_client, session):
    session.add(TOKEN, token_response())
    session.add("/v1.0/station/latest", FakeResponse(200, {"success": False, "code": "2101006", "msg": "bad"}))
    client = make_client()
    with pytest.raises(DeyeApiError) as err:
        client.station_latest(1)
    assert err.value.code == "2101006"


def test_token_failure_raises(make_client, session):
    session.add(TOKEN, FakeResponse(200, {"success": False, "code": "2101019", "msg": "auth failed"}))
    with pytest.raises(DeyeApiError):
        make_client().get_token()


def test_non_json_body_raises(make_client, session):
    session.add(TOKEN, token_response())
    session.add("/v1.0/station/latest", FakeResponse(200, ValueError("not json")))
    with pytest.raises(DeyeApiError):
        make_client().station_latest(1)


@pytest.mark.parametrize("path", ["/v1.0/order/battery/modeControl", "/v1.0/strategy/dynamicControl"])
def test_control_endpoints_are_refused_before_any_request(make_client, session, path):
    client = make_client()
    with pytest.raises(ValueError):
        client._post(path, {})
    assert session.requests == []


def test_every_call_is_counted_and_reported(make_client, session):
    seen = []
    session.add(TOKEN, token_response())
    session.add("/v1.0/station/latest", FakeResponse(500), ok("station_latest.json"))
    client = make_client(on_call=seen.append)

    client.station_latest(1)

    assert seen == [TOKEN, "/v1.0/station/latest", "/v1.0/station/latest"]
    assert sum(client.calls.values()) == 3


def test_repr_hides_credentials(make_client, session):
    session.add(TOKEN, token_response("secret-token"))
    client = make_client()
    client.get_token()
    text = repr(client)
    assert "secret-token" not in text and "app-secret" not in text and "pw" not in text
