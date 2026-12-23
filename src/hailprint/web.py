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
SCHEDULE_EVENT = "com.vercel.schedule.v1beta"
# One build needs about 500 MB, so one process runs one build at a time.
_BUILD_LOCK = threading.Lock()
# The build time and the body of the last good answer, under _BUILD_LOCK. A request with an
# Authorization header skips the CDN cache, and each CDN region keeps its own copy.
_last: tuple[datetime, str] | None = None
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
        global _last
        # no caller sends a query string, and each new one is a new CDN cache key
        if "?" in self.path:
            self.send_json(400, json.dumps({"error": "no query string is allowed"}))
            return
        try:
            with _BUILD_LOCK:
                # wall clock: the platform can pause an idle process, and a monotonic clock
                # can stop with it
                now = _utc_now()
                if _last is None or not 0 <= (now - _last[0]).total_seconds() < LIVE_FRESH_S:
                    result = live.build(now, mesh.s3_client(), live.Fetchers())
                    _last = (now, live.bundle(result))
                built, body = _last
        except Exception:
            traceback.print_exc()
            self.send_json(502, json.dumps({"error": "live data is not available"}))
            return
        # process age plus CDN age stays near LIVE_FRESH_S; a slow build adds its own time
        self.send_json(
            200, body, LIVE_CACHE.format(int(LIVE_FRESH_S - (now - built).total_seconds()))
        )


class TaskHandler(_JsonHandler):
    """A private function that only the schedule trigger calls."""

    task: str
    tries: int

    def do_POST(self) -> None:
        length = self.headers.get("Content-Length", "0")
        if length.isdecimal():
            self.rfile.read(int(length))
        if self.headers.get("ce-type") != SCHEDULE_EVENT:
            self.send_json(400, json.dumps({"error": "not a schedule run"}))
            return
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
