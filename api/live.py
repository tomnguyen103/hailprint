"""Vercel function: GET /api/live. `uv run python api/live.py` serves it on port 8787."""

import sys
from http.server import ThreadingHTTPServer
from pathlib import Path

# Vercel runs this file from the repository root, with no installed package.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from hailprint import web


class handler(web.LiveHandler):
    pass


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", 8787), handler).serve_forever()
