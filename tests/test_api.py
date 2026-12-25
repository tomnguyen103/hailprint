"""The API functions under api/, called over a real local HTTP server."""

import http.client
import importlib.util
import json
import socket
import threading
import tomllib
import urllib.error
import urllib.request
from contextlib import contextmanager
from dataclasses import replace
from datetime import timedelta
from http.server import ThreadingHTTPServer
from urllib.parse import urlsplit

import pytest

from hailprint import cloud, live, mesh, odin, paths, publish, web
from tests.test_cloud import VALID_ENV, FakeS3
from tests.test_live import NOW, ODIN_GROUPED, QUIET, FakeMrms, _drop, mrms

LIVE_CACHE = "public, max-age=0, s-maxage=600, stale-while-revalidate=600, stale-if-error=86400"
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
    state = {"client": mrms(), "fetchers": QUIET, "clients": 0, "now": NOW}

    def client():
        state["clients"] += 1
        return state["client"]

    monkeypatch.setattr(mesh, "s3_client", client)
    monkeypatch.setattr(live, "Fetchers", lambda: state["fetchers"])
    monkeypatch.setattr(web, "_utc_now", lambda: state["now"])
    monkeypatch.setattr(web, "_last", None, raising=False)
    monkeypatch.setattr(web, "_failed_at", None, raising=False)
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


def test_one_build_serves_a_request_with_and_without_authorization(live_url, upstream):
    """US-01.4"""
    first = call(live_url)
    second = call(live_url, headers={"Authorization": "x"})

    assert (first[0], second[0]) == (200, 200)
    assert first[2] == second[2]
    assert upstream["clients"] == 1


def test_a_kept_answer_gives_the_cdn_the_rest_of_its_10_minutes(live_url, upstream):
    """US-01.4"""
    _, _, built = call(live_url)
    upstream["now"] = NOW + timedelta(seconds=599)

    status, headers, body = call(live_url)

    assert (status, body, upstream["clients"]) == (200, built, 1)
    assert headers["Cache-Control"] == LIVE_CACHE.replace("s-maxage=600", "s-maxage=1")


def test_an_answer_of_600_seconds_is_built_again(live_url, upstream):
    """US-01.4"""
    call(live_url)
    upstream["now"] = NOW + timedelta(seconds=600)

    status, headers, body = call(live_url)

    assert (status, upstream["clients"]) == (200, 2)
    assert headers["Cache-Control"] == LIVE_CACHE
    assert json.loads(body)["now"]["run_time"] == "2026-11-03T14:10:00Z"


def test_two_simultaneous_requests_make_one_build(live_url, upstream, monkeypatch):
    """US-01.4"""
    entered, release = threading.Event(), threading.Event()
    build = live.build

    def slow(*args):
        entered.set()
        assert release.wait(30)
        return build(*args)

    monkeypatch.setattr(live, "build", slow)
    statuses: list[int] = []
    threads = [threading.Thread(target=lambda: statuses.append(call(live_url)[0])) for _ in "ab"]
    threads[0].start()
    assert entered.wait(30)
    threads[1].start()
    threads[1].join(0.5)  # time for the second request to reach the lock
    release.set()
    for thread in threads:
        thread.join()

    assert statuses == [200, 200]
    assert upstream["clients"] == 1


def test_a_failed_build_after_an_old_answer_stores_nothing(live_url, upstream):
    """US-01.4"""
    call(live_url)
    kept = web._last
    assert kept is not None
    upstream["client"] = FakeMrms({})
    upstream["now"] = NOW + timedelta(seconds=600)

    status, headers, _ = call(live_url)

    assert (status, headers["Cache-Control"]) == (502, "no-store")
    assert web._last == kept


def test_a_failed_build_answers_502_for_30_seconds_with_no_new_build(live_url, upstream):
    """US-01.3"""
    good = upstream["client"]
    upstream["client"] = FakeMrms({})
    assert call(live_url)[0] == 502
    upstream["client"] = good
    upstream["now"] = NOW + timedelta(seconds=29)

    status, headers, _ = call(live_url)

    assert (status, headers["Cache-Control"], upstream["clients"]) == (502, "no-store", 1)

    upstream["now"] = NOW + timedelta(seconds=30)

    assert (call(live_url)[0], upstream["clients"]) == (200, 2)


def test_a_request_that_waits_on_a_failing_build_does_not_build_again(
    live_url, upstream, monkeypatch
):
    """US-01.3"""
    entered, release = threading.Event(), threading.Event()

    def slow_failure(*args):
        entered.set()
        assert release.wait(30)
        # a build that takes 40 s: the 30 s start when it fails, not when it starts
        upstream["now"] = NOW + timedelta(seconds=40)
        raise RuntimeError("radar is down")

    monkeypatch.setattr(live, "build", slow_failure)
    statuses: list[int] = []
    threads = [threading.Thread(target=lambda: statuses.append(call(live_url)[0])) for _ in "ab"]
    threads[0].start()
    assert entered.wait(30)
    threads[1].start()
    threads[1].join(0.5)  # time for the second request to reach the lock
    release.set()
    for thread in threads:
        thread.join()

    assert statuses == [502, 502]
    assert upstream["clients"] == 1


def test_linux_install_holds_the_native_eccodes_library():
    lock = tomllib.loads((paths.ROOT / "uv.lock").read_text(encoding="utf-8"))
    project = next(p for p in lock["package"] if p["name"] == "hailprint")
    assert {"name": "eccodeslib", "marker": "sys_platform == 'linux'"} in project["dependencies"]


SCHEDULE = {"ce-type": "com.vercel.schedule.v1beta"}
TRIES = {"nightly": 2, "odin": 3}


@pytest.fixture
def storage(monkeypatch):
    for name, value in VALID_ENV.items():
        monkeypatch.setenv(name, value)


@pytest.fixture
def runs(monkeypatch, storage):
    """Replace `cloud.run_cloud`. `results` holds the exit codes or errors of the tries."""
    state = {"results": [0], "calls": []}

    def run_cloud(task, *, root, env):
        state["calls"].append((task, root, list(root.iterdir())))
        results = state["results"]
        result = results.pop(0) if len(results) > 1 else results[0]
        if isinstance(result, Exception):
            raise result
        return result

    monkeypatch.setattr(cloud, "run_cloud", run_cloud)
    monkeypatch.setattr(cloud.time, "sleep", lambda s: state["calls"].append(s))
    return state


def tries_of(runs) -> list[tuple]:
    return [call for call in runs["calls"] if isinstance(call, tuple)]


def run_task(task: str, headers: dict[str, str] = SCHEDULE):
    with serve(load_handler(task)) as base:
        status, answer_headers, body = call(f"{base}/api/{task}", method="POST", headers=headers)
    assert answer_headers["Cache-Control"] == "no-store"
    return status, json.loads(body)


@pytest.mark.parametrize("task", ["nightly", "odin"])
def test_a_scheduled_call_runs_the_task_once_in_an_empty_root(runs, task):
    """US-03.1"""
    assert run_task(task) == (200, {"task": task, "exit": 0, "partial": False})

    [(ran, root, content)] = runs["calls"]
    assert (ran, content) == (task, [])
    assert not root.exists() and root != paths.ROOT


def test_a_scheduled_odin_run_uploads_the_day_file(monkeypatch, storage):
    """US-03.1 on the real code path, with a fake bucket and a fixed ODIN answer."""
    s3 = FakeS3()
    monkeypatch.setattr(cloud, "s3_client", lambda config: s3)
    monkeypatch.setattr(odin, "fetch", lambda: ODIN_GROUPED)

    assert run_task("odin")[0] == 200

    [(bucket, key, _)] = s3.puts
    assert bucket == "hailprint-state" and key.startswith("derived/odin/odin-")


def test_a_partial_run_is_done_with_one_warning(runs, capsys):
    """US-03.2"""
    runs["results"] = [3]

    assert run_task("nightly") == (200, {"task": "nightly", "exit": 3, "partial": True})

    assert len(runs["calls"]) == 1
    assert capsys.readouterr().err.count("warning:") == 1


@pytest.mark.parametrize("headers", [{}, {"ce-type": "com.example.other"}])
def test_a_call_that_is_not_a_schedule_run_starts_nothing(runs, headers):
    """US-03.3"""
    status, _ = run_task("nightly", headers)

    assert status == 400
    assert runs["calls"] == []


def post_head(task: str, headers: dict[str, str], body: bytes = b"") -> int:
    """POST with the given headers and only `body`: a handler that reads more hangs."""
    with serve(load_handler(task)) as base:
        connection = http.client.HTTPConnection(base.removeprefix("http://"), timeout=5)
        try:
            connection.putrequest("POST", f"/api/{task}")
            for name, value in headers.items():
                connection.putheader(name, value)
            connection.endheaders(body or None)
            return connection.getresponse().status
        finally:
            connection.close()


def test_a_call_without_the_schedule_header_is_answered_before_its_body(runs):
    """US-01.4"""
    assert post_head("nightly", {"Content-Length": "100"}) == 400
    assert runs["calls"] == []


@pytest.mark.parametrize(
    "length", ["65537", "65537 ", "9" * 5000], ids=len
)  # int() refuses 5000 digits
def test_a_body_over_64_kib_gets_413_and_starts_no_run(runs, length):
    """US-01.4"""
    assert post_head("nightly", {**SCHEDULE, "Content-Length": length}) == 413
    assert runs["calls"] == []


def test_a_body_of_64_kib_runs(runs):
    """US-01.4"""
    headers = {**SCHEDULE, "Content-Length": "65536"}

    assert post_head("odin", headers, b"x" * 65536) == 200


def test_a_second_run_in_one_process_gets_409(monkeypatch, storage):
    """US-03.4"""
    entered, release = threading.Event(), threading.Event()

    def slow(task, *, root, env):
        entered.set()
        assert release.wait(30)
        return 0

    monkeypatch.setattr(cloud, "run_cloud", slow)
    with serve(load_handler("odin")) as base:
        url = f"{base}/api/odin"
        first: list[int] = []
        thread = threading.Thread(
            target=lambda: first.append(call(url, method="POST", headers=SCHEDULE)[0])
        )
        thread.start()
        assert entered.wait(30)
        second = call(url, method="POST", headers=SCHEDULE)[0]
        release.set()
        thread.join()

    assert (second, first) == (409, [200])


@pytest.mark.parametrize("result", [RuntimeError("the bucket at /secret/path is down"), 1])
@pytest.mark.parametrize("task", ["nightly", "odin"])
def test_a_failed_run_tries_again_then_answers_500(runs, capsys, task, result):
    """US-03.5"""
    runs["results"] = [result]

    assert run_task(task) == (500, {"error": f"the {task} run failed"})

    assert len({root for _, root, _ in tries_of(runs)}) == TRIES[task]
    # one wait between two tries, and none after the last try
    kinds = ["wait" if call == 20 else "try" for call in runs["calls"]]
    assert kinds == ["try", *["wait", "try"] * (TRIES[task] - 1)]
    err = capsys.readouterr().err
    assert ("the bucket at /secret/path is down" if result != 1 else '"exit": 1') in err


def test_a_run_that_passes_on_the_second_try_answers_200(runs):
    """US-03.5"""
    runs["results"] = [OSError("reset"), 0]

    assert run_task("odin")[0] == 200
    assert len(tries_of(runs)) == 2


def test_a_missing_storage_variable_ends_the_run_at_once(runs, monkeypatch, capsys):
    """US-03.5"""
    monkeypatch.delenv("SUPABASE_S3_REGION")

    assert run_task("nightly")[0] == 500

    assert runs["calls"] == []
    err = capsys.readouterr().err
    assert "SUPABASE_S3_REGION" in err
    assert VALID_ENV["SUPABASE_S3_SECRET_ACCESS_KEY"] not in err


def test_a_failed_odin_run_changes_no_file(monkeypatch, storage):
    """US-03.5"""
    s3 = FakeS3()
    monkeypatch.setattr(cloud, "s3_client", lambda config: s3)
    monkeypatch.setattr(odin, "fetch", lambda: "not json")
    monkeypatch.setattr(cloud.time, "sleep", lambda s: None)

    assert run_task("odin")[0] == 500
    assert s3.puts == []


def test_vercel_config_names_each_function_and_schedule():
    config = json.loads((paths.ROOT / "vercel.json").read_text(encoding="utf-8"))
    functions = config["functions"]
    assert all((paths.ROOT / path).is_file() for path in functions)
    assert functions["api/live.py"]["maxDuration"] == 60
    assert "experimentalTriggers" not in functions["api/live.py"]
    for name, cron in (("nightly", "0 15 * * *"), ("odin", "0 * * * *")):
        entry = functions[f"api/{name}.py"]
        assert entry["experimentalTriggers"] == [{"type": "schedule/v1beta"}]
        assert entry["maxDuration"] == 300
        assert config["schedules"][name] == {"schedule": cron, "function": f"api/{name}"}
    assert set(config["schedules"]) == {"nightly", "odin"}
    assert len({entry["excludeFiles"] for entry in functions.values()}) == 1


def test_the_live_view_stops_its_sources_before_the_function_limit():
    """US-05.5"""
    config = json.loads((paths.ROOT / "vercel.json").read_text(encoding="utf-8"))
    assert live.SOURCE_WAIT_S < config["functions"]["api/live.py"]["maxDuration"]


def test_a_deploy_uploads_only_the_folders_of_the_build():
    """The Vercel CLI does not read .gitignore, and data/raw holds the HCAD owner fields."""
    lines = (paths.ROOT / ".vercelignore").read_text(encoding="utf-8").splitlines()
    rules = [line for line in lines if line and not line.startswith("#")]
    assert rules[0] == "/*"
    assert {rule for rule in rules if rule.startswith("!")} == {
        "!/api",
        "!/site",
        "!/src",
        "!/.python-version",
        "!/pyproject.toml",
        "!/uv.lock",
        "!/vercel.json",
    }
    assert "/site/data" in rules


def test_live_answers_a_head_request_with_headers_only(live_url, upstream):
    port = urlsplit(live_url).port
    with socket.create_connection(("127.0.0.1", port), timeout=10) as conn:
        conn.sendall(b"HEAD /api/live HTTP/1.0\r\n\r\n")
        answer = b"".join(iter(lambda: conn.recv(4096), b""))

    assert answer.startswith(b"HTTP/1.0 501 ")
    assert answer.endswith(b"\r\n\r\n")  # no byte after the headers
    assert upstream["clients"] == 0
