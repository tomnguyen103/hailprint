"""Vercel function: the nightly pipeline run. Only the schedule trigger calls it."""

import sys
from pathlib import Path

# Vercel runs this file from the repository root, with no installed package.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from hailprint import web


class handler(web.TaskHandler):
    task = "nightly"
    tries = 2
