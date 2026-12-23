"""The API functions under api/, called over a real local HTTP server."""

import importlib.util
import json
import threading
import tomllib
import urllib.error
import urllib.request
from contextlib import contextmanager
from dataclasses import replace
from http.server import ThreadingHTTPServer

import pytest

from hailprint import live, mesh, paths, publish, web
from tests.test_live import NOW, QUIET, FakeMrms, _drop, mrms

LIVE_CACHE = "public, max-age=0, s-maxage=600, stale-while-revalidate=86400, stale-if-error=86400"
KINDS = {"now": "live", "swath": "swath", "reports": "reports", "warnings": "warnings"}


def load_handler(name: str) -> type:
    spec = importlib.util.spec_from_file_location(f"api_{name}", paths.ROOT / "api" / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.handler


@contextmanager
def serve(handler: type):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def call(url: str, *, method: str = "GET", headers: dict[str, str] | None = None):
    request = urllib.request.Request(url, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return response.status, response.headers, response.read()
    except urllib.error.HTTPError as error:
        with error:
            return error.code, error.headers, error.read()


@pytest.fixture
def upstream(monkeypatch):
    """The MRMS bucket, the optional sources, and the clock. A test can replace each one."""
    state = {"client": mrms(), "fetchers": QUIET, "clients": 0}

    def client():
        state["clients"] += 1
        return state["client"]

    monkeypatch.setattr(mesh, "s3_client", client)
    monkeypatch.setattr(live, "Fetchers", lambda: state["fetchers"])
    monkeypatch.setattr(web, "_utc_now", lambda: NOW)
    return state


@pytest.fixture
def live_url(upstream):
    with serve(load_handler("live")) as base:
        yield f"{base}/api/live"


def test_live_answers_one_document_of_four_parts(live_url):
    """US-01.1"""
    status, headers, body = call(live_url)

    assert status == 200
    assert headers["Content-Type"] == "application/json"
    assert headers["Cache-Control"] == LIVE_CACHE
    assert int(headers["Content-Length"]) == len(body)
    doc = json.loads(body)
    assert list(doc) == ["now", "swath", "reports", "warnings"]
    for part, kind in KINDS.items():
        publish.validate(doc[part], kind)
    assert doc["now"]["run_time"] == "2026-11-03T14:00:00Z"
    assert "files" not in doc["now"]


def test_live_quiet_day_has_empty_layers(live_url, upstream):
    """US-01.2"""
    upstream["client"] = mrms(day_peak=19.0)

    status, _, body = call(live_url)

    assert status == 200
    doc = json.loads(body)
    assert [doc[part]["features"] for part in ("swath", "reports", "warnings")] == [[], [], []]
    assert doc["now"]["mesh"]["class_count"] == 0


@pytest.mark.parametrize(
    ("suffix", "method", "expected"),
    [("?x=1", "GET", 400), ("?", "GET", 400), ("", "POST", 501), ("", "DELETE", 501)],
)
def test_live_refuses_a_query_and_another_method(live_url, upstream, suffix, method, expected):
    """US-01.3"""
    status, headers, body = call(live_url + suffix, method=method)

    assert status == expected
    assert headers["Cache-Control"] == "no-store"
    assert headers["Content-Type"] == "application/json"
    assert set(json.loads(body)) == {"error"}
    assert upstream["clients"] == 0


def test_live_radar_failure_answers_502_with_a_fixed_body(live_url, upstream, capsys):
    """US-01.5"""
    upstream["client"] = FakeMrms({})

    status, headers, body = call(live_url)

    assert status == 502
    assert headers["Cache-Control"] == "no-store"
    assert json.loads(body) == {"error": "live data is not available"}
    assert "no MESH_Max_1440min_00.50 key" in capsys.readouterr().err


def test_live_optional_source_failure_still_answers_200(live_url, upstream):
    """US-01.5"""
    upstream["fetchers"] = replace(QUIET, odin=_drop)

    status, _, body = call(live_url)

    assert status == 200
    rows = {s["source"]: s["ok"] for s in json.loads(body)["now"]["sources"]}
    assert rows["odin"] is False and rows["iem"] is True


def test_linux_install_holds_the_native_eccodes_library():
    lock = tomllib.loads((paths.ROOT / "uv.lock").read_text(encoding="utf-8"))
    project = next(p for p in lock["package"] if p["name"] == "hailprint")
    assert {"name": "eccodeslib", "marker": "sys_platform == 'linux'"} in project["dependencies"]
