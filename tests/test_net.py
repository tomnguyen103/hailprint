import contextlib
import http.client
import io
import threading
import time
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest

from hailprint import net

URL = "https://example.test/file.csv"


class _Response(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def _script(monkeypatch, *outcomes):
    """Patch urlopen to play the outcomes in order; return (calls, sleeps)."""
    calls, sleeps = [], []
    queue = list(outcomes)

    def urlopen(url, timeout=None):
        calls.append((url, timeout))
        outcome = queue.pop(0)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome if isinstance(outcome, _Response) else _Response(outcome)

    monkeypatch.setattr(net.urllib.request, "urlopen", urlopen)
    monkeypatch.setattr(net.time, "sleep", sleeps.append)
    return calls, sleeps


class _BrokenBody(_Response):
    def read1(self, *args):
        raise http.client.IncompleteRead(b"x")


def _http(code, headers=None):
    return urllib.error.HTTPError(URL, code, "status", headers or {}, io.BytesIO(b"err"))


def test_get_returns_the_bytes_after_one_url_error(monkeypatch):
    calls, sleeps = _script(monkeypatch, urllib.error.URLError("drop"), b"data")

    assert net.get(URL, timeout=7) == b"data"
    assert calls == [(URL, 7), (URL, 7)]
    assert sleeps == [0.5]


def test_get_stops_after_three_tries_and_raises_the_last_error(monkeypatch):
    errors = [urllib.error.URLError(f"drop {i}") for i in range(3)]
    calls, sleeps = _script(monkeypatch, *errors)

    with pytest.raises(urllib.error.URLError) as exc:
        net.get(URL)

    assert exc.value is errors[-1]
    assert len(calls) == 3
    assert sleeps == [0.5, 1.0]


def test_get_retries_a_connection_reset_and_a_short_read(monkeypatch):
    calls, sleeps = _script(
        monkeypatch, ConnectionResetError("reset"), http.client.IncompleteRead(b"x"), b"data"
    )

    assert net.get(URL) == b"data"
    assert len(calls) == 3
    assert sleeps == [0.5, 1.0]


def test_get_retries_a_body_read_error_and_raises_the_last_one(monkeypatch):
    calls, _ = _script(monkeypatch, _BrokenBody(), _BrokenBody(), _BrokenBody())

    with pytest.raises(http.client.IncompleteRead):
        net.get(URL)

    assert len(calls) == 3


def test_get_retries_a_body_that_stops_early(server, sleeps):
    with pytest.raises(http.client.IncompleteRead):
        net.get(server.url("/short"))

    assert server.hits["/short"] == 3


def test_get_never_retries_a_404(monkeypatch):
    calls, sleeps = _script(monkeypatch, _http(404))

    with pytest.raises(urllib.error.HTTPError) as exc:
        net.get(URL)

    assert exc.value.code == 404
    assert len(calls) == 1
    assert sleeps == []


def test_get_retries_a_503_once_then_succeeds(monkeypatch):
    calls, sleeps = _script(monkeypatch, _http(503), b"ok")

    assert net.get(URL) == b"ok"
    assert len(calls) == 2
    assert sleeps == [0.5]


def test_get_retries_a_timeout(monkeypatch):
    calls, _ = _script(monkeypatch, TimeoutError("slow"), b"ok")

    assert net.get(URL) == b"ok"
    assert len(calls) == 2


def test_get_rejects_response_exceeding_max_bytes(monkeypatch):
    _script(monkeypatch, b"x" * 11)

    with pytest.raises(RuntimeError, match="exceeds"):
        net.get(URL, max_bytes=10)


@pytest.fixture
def server():
    """A local HTTP server. `hits` counts the requests per path."""
    hits: dict[str, int] = {}

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            hits[self.path] = count = hits.get(self.path, 0) + 1
            server_uas.append(self.headers.get("User-Agent"))
            if self.path == "/missing":
                self.send_error(404)
            elif self.path == "/down" or (self.path == "/flaky" and count <= 2):
                self.send_error(503)
            elif self.path == "/slow":
                # one byte each 50 ms, so no single socket wait is long
                self.send_response(200)
                self.send_header("Content-Length", "100")
                self.end_headers()
                with contextlib.suppress(OSError):  # the client leaves before the end
                    for _ in range(100):
                        self.wfile.write(b"x")
                        threading.Event().wait(0.05)
            else:
                # /short promises 100 bytes, sends 40, and closes the connection
                body = b"x" * 40 if self.path == "/short" else b"abcdef"
                self.send_response(200)
                self.send_header("Content-Length", "100" if self.path == "/short" else "6")
                self.end_headers()
                self.wfile.write(body)

        def do_POST(self):
            hits[self.path] = hits.get(self.path, 0) + 1
            server_uas.append(self.headers.get("User-Agent"))
            self.send_response(200)
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.write(b"ok")

        def log_message(self, *args):
            pass

    server_uas: list[str | None] = []
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield SimpleNamespace(
        url=lambda path: f"http://127.0.0.1:{httpd.server_port}{path}",
        hits=hits,
        uas=server_uas,
    )
    httpd.shutdown()
    httpd.server_close()


@pytest.fixture
def sleeps(monkeypatch):
    slept: list[float] = []
    monkeypatch.setattr(net.time, "sleep", slept.append)
    return slept


def test_open_stream_reads_a_whole_body_in_pieces(server, sleeps):
    with net.open_stream(server.url("/ok")) as stream:
        assert stream.read(4) == b"abcd"
        assert stream.read() == b"ef"
    assert sleeps == []


def test_open_stream_retries_a_connect_that_fails_twice(server, sleeps):
    with net.open_stream(server.url("/flaky")) as stream:
        assert stream.read() == b"abcdef"
    assert server.hits["/flaky"] == 3
    assert sleeps == [0.5, 1.0]


def test_open_stream_never_retries_a_404(server, sleeps):
    with pytest.raises(urllib.error.HTTPError) as exc:
        net.open_stream(server.url("/missing"))
    assert exc.value.code == 404
    assert server.hits["/missing"] == 1
    assert sleeps == []


def test_open_stream_raises_the_status_after_three_5xx_tries(server, sleeps):
    with pytest.raises(urllib.error.HTTPError, match="503"):
        net.open_stream(server.url("/down"))
    assert server.hits["/down"] == 3
    assert sleeps == [0.5, 1.0]


def test_open_stream_raises_on_the_read_after_a_body_that_stops_early(server, sleeps):
    with net.open_stream(server.url("/short")) as stream:
        assert stream.read(40) == b"x" * 40
        with pytest.raises(http.client.IncompleteRead):
            stream.read(1)
    assert server.hits["/short"] == 1  # the body is never retried
    assert sleeps == []


def test_open_stream_enforces_max_bytes_boundary(server, sleeps):
    url = server.url("/ok")
    with net.open_stream(url, max_bytes=6) as stream:
        assert stream.read() == b"abcdef"

    with (
        net.open_stream(url, max_bytes=5) as stream,
        pytest.raises(
            ValueError, match=r"response from http://127\.0\.0\.1:\d+/ok exceeds 5 bytes"
        ),
    ):
        stream.read()
    assert sleeps == []


def test_open_stream_rejects_malformed_content_length_and_closes_response(monkeypatch):
    class BadLenResponse(_Response):
        closed_flag = False

        def getheader(self, name):
            return "not-an-int" if name == "Content-Length" else None

        def close(self):
            self.closed_flag = True
            super().close()

    resp = BadLenResponse(b"ok")
    _script(monkeypatch, resp)

    with pytest.raises(RuntimeError, match="invalid Content-Length"):
        net.open_stream(URL)
    assert resp.closed_flag is True


def test_get_and_open_stream_reject_https_to_http_downgrade(monkeypatch):
    class DowngradedResponse(_Response):
        url = "http://example.test/insecure.csv"

    _script(monkeypatch, DowngradedResponse(b"ok"))
    with pytest.raises(RuntimeError, match="redirect left https"):
        net.get(URL)

    _script(monkeypatch, DowngradedResponse(b"ok"))
    with pytest.raises(RuntimeError, match="redirect left https"):
        net.open_stream(URL)


def test_redirect_handler_rejects_https_to_http_before_following():
    req = net.urllib.request.Request(URL)
    handler = net._HttpsOnlyRedirectHandler()
    with pytest.raises(RuntimeError, match="redirect left https"):
        handler.redirect_request(req, None, 302, "Found", {}, "http://example.test/insecure.csv")


def test_redirect_handler_lets_an_https_request_go_to_https_only():
    req = net.urllib.request.Request(URL)
    handler = net._HttpsOnlyRedirectHandler()

    with pytest.raises(RuntimeError, match="redirect left https"):
        handler.redirect_request(req, None, 302, "Found", {}, "ftp://host/x")
    followed = handler.redirect_request(req, None, 302, "Found", {}, "https://host/x")
    assert followed.full_url == "https://host/x"


def test_a_final_url_that_is_not_https_is_rejected(monkeypatch):
    class FtpResponse(_Response):
        url = "ftp://host/x"

    _script(monkeypatch, FtpResponse(b"ok"))
    with pytest.raises(RuntimeError, match="redirect left https"):
        net.get(URL)


def test_a_retry_pause_that_is_not_below_the_time_left_raises_before_the_sleep(monkeypatch):
    monkeypatch.setattr(net.time, "monotonic", lambda: 100.0)
    _, sleeps = _script(monkeypatch, _http(429, {"Retry-After": "5"}), b"ok")
    with net.time_limit(5), pytest.raises(RuntimeError, match="time limit of the run"):
        net.get(URL)
    assert sleeps == []

    _, sleeps = _script(monkeypatch, _http(429, {"Retry-After": "4"}), b"ok")
    with net.time_limit(5):
        assert net.get(URL) == b"ok"
    assert sleeps == [4.0]


def test_a_long_retry_after_near_the_limit_raises_with_no_sleep(monkeypatch):
    monkeypatch.setattr(net.time, "monotonic", lambda: 100.0)
    _, sleeps = _script(monkeypatch, _http(429, {"Retry-After": "30"}), b"ok")

    with net.time_limit(0.2), pytest.raises(RuntimeError, match="time limit of the run"):
        net.get(URL)

    assert sleeps == []


@pytest.mark.parametrize("code", [408, 429])
def test_get_retries_408_and_429_and_closes_the_retried_error(monkeypatch, code):
    err = _http(code)
    calls, sleeps = _script(monkeypatch, err, b"ok")

    assert net.get(URL) == b"ok"
    assert len(calls) == 2
    assert sleeps == [0.5]
    assert err.fp.closed is True


def test_get_honors_numeric_retry_after_capped_and_falls_back_on_non_numeric(monkeypatch):
    calls, sleeps = _script(
        monkeypatch,
        _http(429, {"Retry-After": "0000000002"}),
        _http(429, {"Retry-After": "9999"}),
        b"ok",
    )
    assert net.get(URL) == b"ok"
    assert len(calls) == 3
    assert sleeps == [2.0, 30.0]

    _, sleeps_date = _script(
        monkeypatch,
        _http(503, {"Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT"}),
        _http(503, {"Retry-After": "junk"}),
        b"ok",
    )
    assert net.get(URL) == b"ok"
    assert sleeps_date == [0.5, 1.0]


def test_get_closes_retried_503_errors_and_raises_the_last_one(monkeypatch):
    errors = [_http(503) for _ in range(3)]
    calls, sleeps = _script(monkeypatch, *errors)

    with pytest.raises(urllib.error.HTTPError) as exc:
        net.get(URL)

    assert exc.value is errors[-1]
    assert len(calls) == 3
    assert sleeps == [0.5, 1.0]
    assert errors[0].fp.closed is True
    assert errors[1].fp.closed is True


def test_requests_send_hailprint_user_agent_unless_caller_provides_one(server):
    expected = "hailprint/0.1.0 (+https://hailprint.tomnguyen.me)"
    assert net.get(server.url("/ok")) == b"abcdef"
    with net.open_stream(server.url("/ok")) as stream:
        assert stream.read() == b"abcdef"
    assert net.post(server.url("/ok"), b"{}", {"Content-Type": "application/json"}) == b"ok"
    assert net.post(server.url("/ok"), b"{}", {"User-Agent": "custom/1.0"}) == b"ok"

    assert server.uas == [expected, expected, expected, "custom/1.0"]


def test_a_used_up_time_limit_opens_nothing(monkeypatch):
    calls, sleeps = _script(monkeypatch, b"data")

    with net.time_limit(0), pytest.raises(RuntimeError, match="time limit of the run"):
        net.get(URL)

    assert (calls, sleeps) == ([], [])


def test_the_time_limit_bounds_the_timeout_and_ends_with_its_block(monkeypatch):
    calls, _ = _script(monkeypatch, b"a", b"b", b"c")

    with net.time_limit(5):
        net.get(URL, timeout=30)
    with pytest.raises(KeyError), net.time_limit(0):
        raise KeyError
    net.get(URL, timeout=30)
    with net.time_limit(100):
        net.get(URL, timeout=7)

    assert 0 < calls[0][1] <= 5
    assert [timeout for _, timeout in calls[1:]] == [30, 7]


def test_an_inner_time_limit_restores_the_outer_limit(monkeypatch):
    """US-05.2"""
    monkeypatch.setattr(net.time, "monotonic", lambda: 100.0)
    with net.time_limit(50):
        with net.time_limit(5):
            pass
        assert net.time_left() == 50


def _read_stream(url: str) -> bytes:
    with net.open_stream(url) as stream:
        return stream.read()


@pytest.mark.parametrize("read", [net.get, _read_stream])
def test_the_time_limit_ends_a_body_that_goes_on(server, read):
    began = time.monotonic()
    with net.time_limit(0.3), pytest.raises(RuntimeError, match="time limit of the run"):
        read(server.url("/slow"))

    assert time.monotonic() - began < 2  # the whole body takes 5 s
    assert server.hits["/slow"] == 1


def test_net_does_not_install_global_urllib_opener(monkeypatch):
    """Verify reloading hailprint.net never calls urllib.request.install_opener."""
    import importlib

    calls = []
    monkeypatch.setattr(urllib.request, "install_opener", lambda opener: calls.append(opener))
    importlib.reload(net)
    assert calls == []


def test_a_retry_that_the_limit_refuses_names_the_http_error(monkeypatch):
    error = _http(429, {"Retry-After": "30"})
    _, sleeps = _script(monkeypatch, error)

    with net.time_limit(25), pytest.raises(RuntimeError, match="429") as exc:
        net.get(URL)

    assert exc.value.__cause__ is error
    assert sleeps == []


def _serve(handler):
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def test_open_stream_refuses_a_body_with_no_length_and_no_chunks():
    """Such a body ends cleanly on an early close, so a cut file would read as whole."""

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"abc")

        def log_message(self, *args):
            pass

    httpd = _serve(Handler)
    try:
        with pytest.raises(RuntimeError, match="no Content-Length"):
            net.open_stream(f"http://127.0.0.1:{httpd.server_port}/cut")
    finally:
        httpd.shutdown()
        httpd.server_close()


def test_open_stream_reads_a_chunked_body_with_no_content_length():
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_GET(self):
            self.send_response(200)
            self.send_header("Transfer-Encoding", "chunked")
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(b"3\r\nabc\r\n0\r\n\r\n")

        def log_message(self, *args):
            pass

    httpd = _serve(Handler)
    try:
        with net.open_stream(f"http://127.0.0.1:{httpd.server_port}/ok") as stream:
            assert stream.read() == b"abc"
    finally:
        httpd.shutdown()
        httpd.server_close()


def test_a_redirect_is_followed_without_a_read_of_its_body():
    stop = threading.Event()

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/from":
                self.send_response(302)
                self.send_header("Location", "/to")
                self.end_headers()
                # a redirect body with no end
                with contextlib.suppress(OSError):
                    while not stop.wait(0.01):
                        self.wfile.write(b"x" * 1024)
            else:
                self.send_response(200)
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"ok")

        def log_message(self, *args):
            pass

    httpd = _serve(Handler)
    result: list[bytes] = []
    url = f"http://127.0.0.1:{httpd.server_port}/from"
    reader = threading.Thread(target=lambda: result.append(net.get(url)), daemon=True)
    try:
        reader.start()
        reader.join(5)
        assert result == [b"ok"]
    finally:
        stop.set()
        httpd.shutdown()
        httpd.server_close()


def test_get_retries_a_500(monkeypatch):
    calls, _ = _script(monkeypatch, _http(500), b"ok")

    assert net.get(URL) == b"ok"
    assert len(calls) == 2


def test_get_accepts_a_response_of_exactly_max_bytes(monkeypatch):
    _script(monkeypatch, b"x" * 10)

    assert net.get(URL, max_bytes=10) == b"x" * 10


def test_redirect_handler_keeps_an_http_request_on_http_or_https():
    req = net.urllib.request.Request("http://host/x")
    handler = net._HttpsOnlyRedirectHandler()

    with pytest.raises(RuntimeError, match="redirect left http"):
        handler.redirect_request(req, None, 302, "Found", {}, "ftp://host/x")
    for url in ("http://host/y", "https://host/y"):
        assert handler.redirect_request(req, None, 302, "Found", {}, url).full_url == url
