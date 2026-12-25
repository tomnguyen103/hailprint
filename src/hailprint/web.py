"""The HTTP handlers of the Vercel functions under api/.

An error answer never holds an exception text, a path, or a variable value: the cause goes to
the function log.
"""

import json
import threading
import traceback
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler

from hailprint import cloud, live, mesh, publish_run

# A good answer serves 10 minutes, and 10 more while the next one builds: no visitor starts with
# an answer that the page calls aging (LIVE_OLD_MS in site/src/state/live.ts is the pair of this
# value). A failed build falls back to the last good answer for a day.
LIVE_FRESH_S = 600
LIVE_CACHE = "public, max-age=0, s-maxage={}, stale-while-revalidate=600, stale-if-error=86400"
# Requests queue on the build lock, so each one that waits would add one build to its own wait.
LIVE_RETRY_S = 30
SCHEDULE_EVENT = "com.vercel.schedule.v1beta"
# the schedule trigger sends a small event
MAX_BODY = 64 * 1024
# One build needs about 500 MB, so one process runs one build at a time.
_BUILD_LOCK = threading.Lock()
# The build time and the body of the last good answer, under _BUILD_LOCK. A request with an
# Authorization header skips the CDN cache, and each CDN region keeps its own copy.
_last: tuple[datetime, str] | None = None
# The time of the last failed build, under _BUILD_LOCK. A good build clears it.
_failed_at: datetime | None = None
# `cloud` changes module globals for a run, so one process runs one task at a time.
_RUN_LOCK = threading.Lock()


def _utc_now() -> datetime:
    return datetime.now(UTC)


class _JsonHandler(BaseHTTPRequestHandler):
    def send_json(self, status: int, body: str, cache: str = "no-store") -> None:
        data = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", cache)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def send_error(self, code, message=None, explain=None) -> None:
        # the base class refuses an unknown method (501) through this method
        self.send_json(code, json.dumps({"error": "request refused"}))


class LiveHandler(_JsonHandler):
    def do_GET(self) -> None:
        global _last, _failed_at
        # no caller sends a query string, and each new one is a new CDN cache key
        if "?" in self.path:
            self.send_json(400, json.dumps({"error": "no query string is allowed"}))
            return
        with _BUILD_LOCK:
            # wall clock: the platform can pause an idle process, and a monotonic clock
            # can stop with it
            now = _utc_now()
            fresh = _last is not None and 0 <= (now - _last[0]).total_seconds() < LIVE_FRESH_S
            failed = _failed_at is not None and 0 <= (now - _failed_at).total_seconds() < (
                LIVE_RETRY_S
            )
            if not fresh and not failed:
                try:
                    docs = live.build(now, mesh.s3_client(), live.Fetchers())
                    _last = (now, live.bundle(docs))
                    _failed_at, fresh = None, True
                except Exception:
                    traceback.print_exc()
                    # read the clock again: a slow build fails long after `now`
                    _failed_at = _utc_now()
            answer = _last if fresh else None
        if answer is None:
            self.send_json(502, json.dumps({"error": "live data is not available"}))
            return
        built, body = answer
        # process age plus CDN age stays near LIVE_FRESH_S; a slow build adds its own time
        self.send_json(
            200, body, LIVE_CACHE.format(int(LIVE_FRESH_S - (now - built).total_seconds()))
        )


class TaskHandler(_JsonHandler):
    """A private function that only the schedule trigger calls."""

    task: str
    tries: int

    def do_POST(self) -> None:
        if self.headers.get("ce-type") != SCHEDULE_EVENT:
            self.send_json(400, json.dumps({"error": "not a schedule run"}))
            return
        length = self.headers.get("Content-Length", "0").strip()
        if length.isdecimal():
            # the digit count first: int() raises over 4300 digits
            if len(length) > 20 or int(length) > MAX_BODY:
                self.send_json(413, json.dumps({"error": "the body is too large"}))
                return
            self.rfile.read(int(length))
        if not _RUN_LOCK.acquire(blocking=False):
            self.send_json(409, json.dumps({"error": "a run is active"}))
            return
        try:
            rc = cloud.run_scheduled(self.task, self.tries)
        except Exception:
            traceback.print_exc()
            rc = None
        finally:
            _RUN_LOCK.release()
        if rc not in (0, publish_run.PARTIAL_EXIT):
            self.send_json(500, json.dumps({"error": f"the {self.task} run failed"}))
            return
        partial = rc == publish_run.PARTIAL_EXIT
        self.send_json(200, json.dumps({"task": self.task, "exit": rc, "partial": partial}))
