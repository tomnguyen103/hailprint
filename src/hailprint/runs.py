"""The `--missing` rules and the run loop: which storm dates need a fetch or a build.

A settled file needs no new fetch. An absent or unreadable file is never settled.
"""

import sys
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from datetime import date, datetime
from pathlib import Path

import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import pyproj.exceptions
import shapely.errors

from hailprint import candidates, impact, internet, odin, power, sbw

# What a derived Parquet that cannot serve its layer raises: a bad file, a missing column or
# metadata key, a column of the wrong type (`ArrowTypeError` is a TypeError; `.dt` raises an
# AttributeError). A geometry column with invalid WKB raises a GEOSException, a ShapelyError.
# A `crs` entry that pyproj cannot parse raises a CRSError, a ProjError (and a RuntimeError).
# An infinite float that an `int()` call reads raises an OverflowError.
UNREADABLE = (
    OSError,
    ValueError,
    OverflowError,
    KeyError,
    TypeError,
    AttributeError,
    pa.ArrowException,
    shapely.errors.ShapelyError,
    pyproj.exceptions.ProjError,
)


def rows(path: Path) -> int | None:
    """The row count of a Parquet file, or None when the file is unreadable."""
    try:
        return pq.read_metadata(path).num_rows
    except UNREADABLE:
        return None


def window_closed(storm_date: date, now: datetime) -> bool:
    """True when `now` is at or past the end of the impact window of the storm date."""
    _, end = impact.window(storm_date)
    return end <= now


def warnings_settled(directory: Path, storm_date: date, now: datetime) -> bool:
    """True when the warnings file holds a row, or holds none for a date older than FRESH_DAYS.

    An unreadable file is not settled: the date is fetched again and the file is rewritten.
    """
    path = directory / sbw.file_name(storm_date)
    if not path.exists():
        return False
    count = rows(path)
    if count is None:
        return False
    # a gap is never zero: an empty file of a fresh date may be a late IEM feed
    return count > 0 or (now.date() - storm_date).days > candidates.FRESH_DAYS


def ratios(path: Path) -> int:
    """The number of ratios in an internet file; 0 for an absent or unreadable file."""
    try:
        frame = pd.read_parquet(path, columns=["fips", "ratio"])
        return int(frame["ratio"].notna().to_numpy().sum())
    except UNREADABLE:
        return 0


def internet_settled(directory: Path, storm_date: date, now: datetime) -> bool:
    """True when every metro county holds a ratio, or the date is older than FRESH_DAYS.

    An absent or unreadable file is never settled.
    """
    path = directory / internet.file_name(storm_date)
    if not path.exists():
        return False
    try:
        frame = pd.read_parquet(path, columns=["fips", "ratio"])
        held = set(frame.loc[frame["ratio"].notna(), "fips"])
    except UNREADABLE:  # an unreadable file is fetched again and rewritten
        return False
    # a gap is never zero: a county without a ratio on a fresh date may be a late IODA feed
    return held >= set(impact.METRO_FIPS) or (now.date() - storm_date).days > candidates.FRESH_DAYS


def needs_power(storm_date: date, power_dir: Path, eaglei_dir: Path) -> bool:
    """True when the date has no power file, or has an ODIN file that must be built again.

    That is an ODIN file of the old gap rule, or one whose window EAGLE-I now covers. `build`
    returns None for an old file without its day files, so that file stays.
    """
    path = power_dir / power.day_file_name(storm_date)
    if not path.exists():
        return True
    try:
        source = power.file_source(path)
        if source != odin.METADATA["source"]:
            return source is None  # a file with no source metadata is rebuilt
        if not power.GAP_RULE.keys() <= {key.decode() for key in pq.read_schema(path).metadata}:
            return True
        return power.eaglei_window(storm_date, eaglei_dir) is not None
    except UNREADABLE:
        return True  # an unreadable file is rebuilt


def error_text(exc: Exception) -> str:
    """The message of the error; the `repr` when the text alone does not name the fault."""
    return str(exc) if isinstance(exc, (RuntimeError, ValueError, OSError)) else repr(exc)


@dataclass
class Tally:
    """The storm dates of one run, by outcome."""

    done: list[date] = field(default_factory=list)
    skipped: list[date] = field(default_factory=list)
    failed: list[date] = field(default_factory=list)


class NoSource(Exception):
    """A storm date has no source. No `errors` tuple holds it, so it leaves the loop at once."""


def run_dates(
    storm_dates: Iterable[date],
    build: Callable[[date], bool],
    *,
    errors: tuple[type[Exception], ...],
) -> Tally:
    """Call `build` for each storm date and sort the dates by outcome.

    `build` returns True for a done date and False for a skipped date. A member of `errors`
    prints `<storm_date>: <message>` to stderr, puts the date in `failed`, and the loop goes on.
    `error_text` gives the message.
    Any other error, `NoSource` included, leaves the loop.
    """
    # shortcut: an explicit date runs for an open window too and writes a file that `--missing`
    # then skips (a partial file of warnings, null future steps of power and internet); add a
    # closed-window check when explicit reruns of recent days become routine.
    tally = Tally()
    for storm_date in storm_dates:
        try:
            built = build(storm_date)
        except errors as exc:
            print(f"{storm_date}: {error_text(exc)}", file=sys.stderr)
            tally.failed.append(storm_date)
            continue
        (tally.done if built else tally.skipped).append(storm_date)
    return tally
