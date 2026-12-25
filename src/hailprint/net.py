"""HTTP GET with a bounded retry: `get` returns a whole body, `open_stream` a chunked one."""

import contextlib
import http.client
import io
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Iterator, Mapping
from importlib.metadata import version
from typing import Any

TRIES = 3
BACKOFF_S = (0.5, 1.0)
MAX_RETRY_AFTER_S = 30.0
RETRY_CODES = frozenset({408, 429})
SERVER_ERROR_MIN = 500
DEFAULT_TIMEOUT = 30
CHUNK_BYTES = 1 << 20  # read-ahead buffer of a stream
PIECE_BYTES = 1 << 16  # the most bytes that one socket read takes
MAX_BYTES = 64 * 1024 * 1024  # 64 MB cap on whole-body responses
MAX_STREAM_BYTES = 2 * 1024 * 1024 * 1024  # 2 GiB cap on chunked stream responses
USER_AGENT = f"hailprint/{version('hailprint')} (+https://hailprint.tomnguyen.me)"


def clip(text: str) -> str:
    """A feed value for an error message, cut to 40 characters."""
    return text if len(text) <= 40 else text[:37] + "..."


def _check_url(url: str) -> None:
    if not url.startswith(("https://", "http://")):
        raise ValueError(f"unsupported URL scheme: {url}")


class _HttpsOnlyRedirectHandler(urllib.request.HTTPRedirectHandler):
    """A redirect stays on HTTPS, or for an HTTP request on HTTP(S); checked before it is sent."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: PLR0913
        scheme = "https" if req.full_url.startswith("https://") else "http"
        # the stdlib also follows ftp
        allowed = ("https://",) if scheme == "https" else ("http://", "https://")
        if not newurl.startswith(allowed):
            if fp is not None:
                fp.close()
            raise RuntimeError(f"{req.full_url}: redirect left {scheme}")
        followed = super().redirect_request(req, fp, code, msg, headers, newurl)
        # urllib reads the redirect body whole, with no size limit; a closed response reads empty
        if fp is not None:
            fp.close()
        return followed


_STDLIB_URLOPEN = urllib.request.urlopen
_opener = urllib.request.build_opener(_HttpsOnlyRedirectHandler())
_opener.addheaders = [("User-Agent", USER_AGENT)]


_deadline: float | None = None  # monotonic; `time_limit` sets it for every thread


@contextlib.contextmanager
def time_limit(seconds: float) -> Iterator[None]:
    """No request and no socket read of the block starts after `seconds`.

    The socket timeout is at most the time left at the start of the request, so the last read can
    pass the limit by that timeout. The block replaces an outer limit, and its end restores that
    limit.
    """
    # shortcut: the limit does not reach boto3 or the size lines of a chunked body; add a boto3
    # timeout or a watchdog when one of these uses up a run
    global _deadline
    previous, _deadline = _deadline, time.monotonic() + seconds
    try:
        yield
    finally:
        _deadline = previous


def time_left() -> float:
    """The seconds until the limit of the block; infinity outside `time_limit`."""
    return float("inf") if _deadline is None else _deadline - time.monotonic()


def _need_time() -> float:
    """The seconds until the limit; RuntimeError when the limit is used up."""
    if (left := time_left()) <= 0:
        raise RuntimeError("the time limit of the run is used up")
    return left


def urlopen(url_or_req: str | urllib.request.Request, *, timeout: float) -> Any:
    """Open `url_or_req` with the module opener unless `urllib.request.urlopen` is patched."""
    timeout = min(timeout, _need_time())
    if urllib.request.urlopen is not _STDLIB_URLOPEN:
        return urllib.request.urlopen(url_or_req, timeout=timeout)  # noqa: S310
    return _opener.open(url_or_req, timeout=timeout)


def _check_redirect(url: str, response: Any) -> None:
    final_url = getattr(response, "url", None) or (
        response.geturl() if hasattr(response, "geturl") else None
    )
    if (
        url.startswith("https://")
        and isinstance(final_url, str)
        and not final_url.startswith("https://")
    ):
        response.close()
        raise RuntimeError(f"{url}: redirect left https")


def _read_piece(response: Any, size: int) -> bytes:
    """The bytes of one socket read, at most `size`; empty at the end of the body."""
    _need_time()
    return response.read1(min(size, PIECE_BYTES))


def _read_body(response: Any, url: str, max_bytes: int) -> bytes:
    body = bytearray()
    while piece := _read_piece(response, PIECE_BYTES):
        body += piece
        if len(body) > max_bytes:
            raise RuntimeError(f"response exceeds {max_bytes} bytes: {url}")
    # the bytes that Content-Length promises and the server did not send; None for a chunked body
    if missing := getattr(response, "length", None):
        raise http.client.IncompleteRead(bytes(body), missing)
    return bytes(body)


def _retry[T](attempt_once: Callable[[], T]) -> T:
    """Return the result of `attempt_once`. Retry a network error, an HTTP 408, 429, or 5xx.

    Any other 4xx raises at once. A numeric `Retry-After` (RFC 9110 10.2.3 delta-seconds) sets
    the sleep, at most `MAX_RETRY_AFTER_S`; any other value uses `BACKOFF_S`. A retried HTTP
    error is closed before the sleep; the last error goes to the caller open. When the time
    limit leaves no time for a retry, the caller gets a RuntimeError from the caught error.
    """
    # shortcut: no jitter in the backoff, upgrade if many parallel callers appear
    for attempt in range(TRIES):
        pause = BACKOFF_S[min(attempt, len(BACKOFF_S) - 1)]
        try:
            return attempt_once()
        except urllib.error.HTTPError as exc:
            if (
                exc.code not in RETRY_CODES and exc.code < SERVER_ERROR_MIN
            ) or attempt == TRIES - 1:
                raise
            error = exc
            pause = _retry_after(exc.headers, pause)
            exc.close()
        except (OSError, http.client.HTTPException) as exc:
            # URLError, timeout, reset, or a short read (IncompleteRead) during the body read
            if attempt == TRIES - 1:
                raise
            error = exc
        # a sleep to the limit or past it leaves no time for the next try
        if time_left() <= pause:
            raise RuntimeError(
                f"the time limit of the run leaves no time for a retry: {error}"
            ) from error
        time.sleep(pause)
    raise AssertionError("unreachable: the last try returns or raises")


def _retry_after(headers: Any, default: float) -> float:
    """The delta-seconds of a `Retry-After` header, capped; `default` for any other value."""
    raw = headers.get("Retry-After") if headers is not None else None
    text = str(raw).strip() if raw is not None else ""
    if not (text.isascii() and text.isdigit()):
        return default
    return float(min(int((text.lstrip("0") or "0")[:9]), MAX_RETRY_AFTER_S))


def get(url: str, timeout: float = DEFAULT_TIMEOUT, max_bytes: int = MAX_BYTES) -> bytes:
    """Return the body. Retry a network error, a short read, or an HTTP 408, 429, or 5xx.

    After the last try the last error propagates. When the time limit leaves no time for a
    retry, a RuntimeError propagates.
    """
    _check_url(url)

    def fetch() -> bytes:
        with urlopen(url, timeout=timeout) as response:
            _check_redirect(url, response)
            return _read_body(response, url, max_bytes)

    return _retry(fetch)


def post(
    url: str,
    data: bytes,
    headers: Mapping[str, str],
    *,
    timeout: float = DEFAULT_TIMEOUT,
    max_bytes: int = 65536,
) -> bytes:
    """Send an HTTP POST and return the body with bounded retries and redirect checks."""
    _check_url(url)
    req_headers = dict(headers)

    def attempt() -> bytes:
        req = urllib.request.Request(url, data=data, headers=req_headers, method="POST")  # noqa: S310
        with urlopen(req, timeout=timeout) as response:
            _check_redirect(url, response)
            return _read_body(response, url, max_bytes)

    return _retry(attempt)


class _Body(io.RawIOBase):
    """The body of a response that raises IncompleteRead when it stops before Content-Length.

    The stdlib returns a clean end of file for a bounded read of a body that stopped early.
    """

    def __init__(
        self,
        response: http.client.HTTPResponse,
        url: str = "",
        max_bytes: int = MAX_STREAM_BYTES,
    ) -> None:
        _check_redirect(url, response)
        self._response = response
        self._url = url
        self._max_bytes = max_bytes
        self._read_bytes = 0
        length = response.getheader("Content-Length") if hasattr(response, "getheader") else None
        if length is None:
            # with no length and no chunks, an early close reads as the end of the body
            if not getattr(response, "chunked", False):
                response.close()
                raise RuntimeError(f"{url}: no Content-Length and no chunked body")
            self._left = None
        else:
            try:
                parsed = int(length)
            except ValueError as err:
                response.close()
                raise RuntimeError(f"{url}: invalid Content-Length {length!r}") from err
            if parsed < 0:
                response.close()
                raise RuntimeError(f"{url}: invalid Content-Length {length!r}")
            self._left = parsed

    def readable(self) -> bool:
        return True

    def readinto(self, buffer) -> int:
        piece = _read_piece(self._response, len(buffer))
        count = len(piece)
        buffer[:count] = piece
        self._read_bytes += count
        if self._read_bytes > self._max_bytes:
            raise ValueError(f"response from {self._url} exceeds {self._max_bytes} bytes")
        if self._left is not None:
            self._left -= count
            if count == 0 and len(buffer) > 0 and self._left > 0:
                raise http.client.IncompleteRead(b"", self._left)
        return count

    def close(self) -> None:
        self._response.close()
        super().close()


def open_stream(
    url: str,
    timeout: float = 30,
    max_bytes: int = MAX_STREAM_BYTES,
) -> io.BufferedReader:
    """Open the URL and return a binary stream to read in chunks.

    The connect retries like `get`. A body that breaks mid-read raises to the caller, and the
    caller removes any temp file. The caller closes the stream.
    """
    # shortcut: open_stream retries the connect only and has no Range resume, upgrade when a
    # stream breaks more than once per year
    _check_url(url)
    response = _retry(lambda: urlopen(url, timeout=timeout))
    return io.BufferedReader(_Body(response, url=url, max_bytes=max_bytes), CHUNK_BYTES)
