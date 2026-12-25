"""Candidate days: Harris County hail days from the SPC WCM database, ranked by report count."""

import http.client
import io
import json
import sys
import urllib.error
import zipfile
import zlib
from collections.abc import Mapping
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from typing import Any

import pandas as pd

from hailprint import files, net, reports, swath
from hailprint.paths import DERIVED_DIR, RAW_DIR

# shortcut: the 1955-2025 file holds no 2026 day, so all_days fills later days from the SPC daily
# CSVs, upgrade when SPC publishes the 2026 file
WCM_URL = "https://www.spc.noaa.gov/wcm/data/1955-2025_hail.csv.zip"
WCM_PATH = RAW_DIR / "spc" / "1955-2025_hail.csv.zip"
HARRIS_FIPS = 201
CANDIDATES_PATH = DERIVED_DIR / "index" / "candidate-days.csv"
DAILY_DIR = RAW_DIR / "spc" / "daily"
COLUMNS = ["storm_date", "report_count", "max_size_in", "has_12z", "report_source"]
FRESH_DAYS = 3  # SPC may still change a day this young, so it never lands in the cache
SECOND_FETCH_DAYS = range(30, 60)  # the ages at which a cached day is fetched once more
RECHECK_DAYS = 7  # a day that SPC never published is asked for again after this many days
FAILURES_FILE = "ingest-failures.json"  # beside the candidate file: failed ingests per storm date
SKIPPED_FILE = "skipped-days.json"  # beside the candidate file: days left out by a failed CSV
FETCH_THREADS = 8
USECOLS = ["date", "time", "tz", "st", "mag", "f1", "f2", "f3", "f4"]
CST_TZ = 3  # WCM tz code for CST
# WCM times are CST (UTC-6); the SPC day starts at 12 UTC; the net shift from local clock is -6 h
CST_TO_CONVECTIVE = timedelta(hours=6)
MAX_WCM_UNCOMPRESSED_BYTES = 512 * 1024 * 1024


class BadDay(RuntimeError):
    """One SPC daily CSV that could not be fetched or parsed."""


class SkippedDays(RuntimeError):
    """The ranking is written, without the days whose SPC daily CSV failed."""


def _utc_today() -> date:
    return datetime.now(UTC).date()


def _check_wcm_zip(source: Path | io.BytesIO, label: Path | str | None = None) -> None:
    name = source if label is None else label
    if not zipfile.is_zipfile(source):
        return
    if isinstance(source, io.BytesIO):
        source.seek(0)
    with zipfile.ZipFile(source) as zf:
        infos = zf.infolist()
        if not infos:
            raise RuntimeError(f"{name}: empty zip archive")
        if sum(info.file_size for info in infos) > MAX_WCM_UNCOMPRESSED_BYTES:
            raise RuntimeError(
                f"{name}: zip uncompressed size exceeds {MAX_WCM_UNCOMPRESSED_BYTES} bytes"
            )


WCM_CHUNK_ROWS = 25_000
_ISO_DATE_RE = r"^\d{4}-\d{2}-\d{2}$"
_ISO_TIME_RE = r"^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$"


def _latest_row_index(chunk: pd.DataFrame) -> Any | None:
    """Return the index label of the latest valid dated row in `chunk`, or None."""
    valid = chunk["date"].notna() & chunk["time"].notna()
    if not bool(valid.any()):
        return None
    dates = chunk.loc[valid, "date"].astype("string")
    times = chunk.loc[valid, "time"].astype("string")
    if (
        bool(dates.str.fullmatch(_ISO_DATE_RE).all())
        and bool(times.str.fullmatch(_ISO_TIME_RE).all())
        and bool(pd.to_datetime(dates, format="%Y-%m-%d", errors="coerce").notna().all())
    ):
        max_date = dates.max()
        top = chunk.loc[dates.index[dates == max_date]]
        stamps = pd.to_datetime(
            top["date"] + " " + top["time"], format="%Y-%m-%d %H:%M:%S"
        ) - pd.Timedelta(CST_TO_CONVECTIVE)
        return stamps.idxmax()
    stamps = pd.to_datetime(chunk["date"] + " " + chunk["time"], format="mixed") - pd.Timedelta(
        CST_TO_CONVECTIVE
    )
    return stamps.idxmax() if bool(stamps.notna().any()) else None


def _filter_wcm_chunk(chunk: pd.DataFrame) -> pd.DataFrame:
    """Keep Harris County rows and the latest dated row in a WCM chunk."""
    if chunk.empty:
        return chunk
    harris = (chunk[["f1", "f2", "f3", "f4"]] == HARRIS_FIPS).any(axis=1)
    keep = (chunk["st"] == "TX") & harris
    latest = _latest_row_index(chunk)
    if latest is not None:
        keep.loc[latest] = True
    return chunk.loc[keep]


def _read_wcm(path: Path) -> pd.DataFrame:
    _check_wcm_zip(path)
    chunks = [
        _filter_wcm_chunk(c) for c in pd.read_csv(path, usecols=USECOLS, chunksize=WCM_CHUNK_ROWS)
    ]
    if not chunks:
        return pd.DataFrame(columns=USECOLS)
    return pd.concat(chunks, ignore_index=True)


def fetch_database(path: Path | None = None) -> Path:
    """Return the cached zip; download it once to a .tmp sibling and rename."""
    path = Path(WCM_PATH if path is None else path)
    if path.exists():
        try:
            _check_wcm_zip(path)  # the size limit comes before the full read of testzip
            with zipfile.ZipFile(path) as archive:
                if archive.testzip() is None:
                    return path
        except (zipfile.BadZipFile, zlib.error, RuntimeError, OSError):
            pass
        print(f"WCM cache {path.name} is not a sound zip archive, fetched again", file=sys.stderr)
    try:
        raw = net.get(WCM_URL, timeout=60)
    except (OSError, http.client.HTTPException) as exc:
        raise RuntimeError(f"WCM download failed: {exc}") from exc
    buf = io.BytesIO(raw)
    if not zipfile.is_zipfile(buf):
        raise RuntimeError(f"WCM download is not a zip archive: {WCM_URL}")
    _check_wcm_zip(buf, label=path)
    try:
        files.write_bytes_atomic(raw, path)
    except OSError as exc:
        raise RuntimeError(f"WCM download failed: {exc}") from exc
    return path


def convective_day(day: date, clock: time) -> date:
    """Return the SPC convective day of a WCM row after CST_TO_CONVECTIVE; public helper."""
    return (datetime.combine(day, clock) - CST_TO_CONVECTIVE).date()


def _harris_days_from_df(df: pd.DataFrame) -> pd.DataFrame:
    harris = (df[["f1", "f2", "f3", "f4"]] == HARRIS_FIPS).any(axis=1)
    df = df.loc[(df["st"] == "TX") & harris].copy()
    other = sorted(set(df["tz"]) - {CST_TZ})
    if other:
        raise ValueError(f"WCM tz code {other} for Harris rows, expected {CST_TZ} (CST)")
    if not df["mag"].between(0, reports.MAX_SIZE_IN).all():  # a blank mag fails too
        raise ValueError("WCM hail size out of range in a Harris row")
    stamps = pd.to_datetime(df["date"] + " " + df["time"]) - pd.Timedelta(CST_TO_CONVECTIVE)
    df["storm_date"] = stamps.dt.date
    grouped = df.groupby("storm_date").agg(report_count=("mag", "size"), max_size_in=("mag", "max"))
    return grouped.reset_index().assign(report_source="wcm")


def _wcm_last_day_from_df(df: pd.DataFrame) -> date:
    return (
        (pd.to_datetime(df["date"] + " " + df["time"]) - pd.Timedelta(CST_TO_CONVECTIVE))
        .max()
        .date()
    )


def _known_absent(marker: Path, today: date) -> bool:
    """True when SPC answered 404 for this day less than RECHECK_DAYS ago."""
    try:
        seen = date.fromisoformat(marker.read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return False
    return 0 <= (today - seen).days < RECHECK_DAYS


def _write_cache(storm_date: date, text: str, path: Path) -> None:
    try:
        files.write_text_atomic(text, path)
    except OSError as exc:
        reason = exc.strerror or type(exc).__name__
        raise RuntimeError(f"SPC daily CSV cache write for {storm_date} failed: {reason}") from exc


def _second_fetch(storm_date: date, cached: str, cache_dir: Path, today: date) -> str:
    """The text of a cached day after its second fetch. A failure keeps the cached text."""
    cache = cache_dir / f"{storm_date:%y%m%d}.csv"
    kept = cached
    try:
        text = reports.fetch_hail_csv(storm_date)
        if reports.parse(text).empty and not reports.parse(cached).empty:
            raise ValueError("the new file holds no report")
        if text.splitlines() != cached.splitlines():
            _write_cache(storm_date, text, cache)
            print(f"SPC changed the daily CSV for {storm_date}", file=sys.stderr)
            kept = text
        _write_cache(storm_date, today.isoformat(), cache.with_suffix(".final"))
    except (OSError, http.client.HTTPException, ValueError, RuntimeError) as exc:
        print(f"SPC daily CSV for {storm_date}: second fetch failed: {exc}", file=sys.stderr)
    return kept


def daily_csv(storm_date: date, cache_dir: Path, today: date) -> str | None:
    """SPC daily hail CSV text; None for an HTTP 404. A day older than FRESH_DAYS is cached.

    Only text that parses is cached. A cache file that no longer parses is fetched again.
    """
    cache = cache_dir / f"{storm_date:%y%m%d}.csv"
    age = (today - storm_date).days
    if cache.exists():
        try:
            cached = cache.read_text(encoding="utf-8")
            reports.parse(cached)
            return cached
        except (OSError, ValueError):
            print(f"SPC daily CSV cache {cache.name} is invalid, fetched again", file=sys.stderr)
    if _known_absent(cache.with_suffix(".404"), today):
        return None
    try:
        text = reports.fetch_hail_csv(storm_date)
        reports.parse(text)
    except urllib.error.HTTPError as exc:
        if exc.code != 404:
            raise BadDay(f"SPC daily CSV for {storm_date} failed: {exc}") from exc
        print(f"SPC daily CSV for {storm_date} not found (HTTP 404)", file=sys.stderr)
        return None
    except (OSError, http.client.HTTPException, ValueError, RuntimeError) as exc:
        raise BadDay(f"SPC daily CSV for {storm_date} failed: {exc}") from exc
    if age > FRESH_DAYS:
        _write_cache(storm_date, text, cache)
        if age in SECOND_FETCH_DAYS:
            _write_cache(storm_date, today.isoformat(), cache.with_suffix(".final"))
    return text


def read_facts(path: Path) -> dict[str, dict]:
    """The report facts of the candidate file by storm date. A blank cell becomes None."""
    frame = pd.read_csv(path, dtype={"storm_date": str})
    return {
        row["storm_date"]: {
            "report_count": None if pd.isna(row["report_count"]) else int(row["report_count"]),
            "max_size_in": None if pd.isna(row["max_size_in"]) else float(row["max_size_in"]),
            "report_source": None if pd.isna(row["report_source"]) else str(row["report_source"]),
        }
        for row in frame.to_dict("records")
    }


def read_skipped(path: Path) -> set[str]:
    """The storm dates that the last ranking left out because their SPC daily CSV failed.

    A file that is not a JSON list of ISO dates gives no date and one stderr line.
    """
    if not path.exists():
        return set()
    try:
        days = json.loads(path.read_text(encoding="utf-8"))
        # the round trip refuses the other ISO forms, such as 20260109
        if isinstance(days, list) and all(date.fromisoformat(d).isoformat() == d for d in days):
            return set(days)
    except (OSError, ValueError, TypeError):
        pass
    print(f"{path}: not a JSON list of dates, ignored", file=sys.stderr)
    return set()


def _daily_or_failure(storm_date: date, cache_dir: Path, today: date) -> str | BadDay | None:
    try:
        return daily_csv(storm_date, cache_dir, today)
    except BadDay as exc:
        return exc


def all_days(
    wcm_path: Path,
    index: pd.DataFrame,
    cache_dir: Path | None = None,
    today: date | None = None,
) -> pd.DataFrame:
    """WCM Harris days plus the Harris, TX days of the index after the WCM end from SPC daily CSVs.

    Columns: storm_date, report_count, max_size_in, report_source ("wcm" or "spc-daily").
    A day whose CSV fails is left out and named in `attrs["skipped_days"]`. When every day
    fails, the first failure is raised.
    """
    # shortcut: the daily fill counts preliminary reports, upgrade when SPC publishes the 2026
    # WCM file; the WCM end is the day of the last row of any county, and d >= wcm_end is
    # merged with the daily CSV so a partial end day takes the larger report count
    raw_wcm = _read_wcm(wcm_path)
    wcm = _harris_days_from_df(raw_wcm)
    resolved_cache_dir = DAILY_DIR if cache_dir is None else cache_dir
    today = _utc_today() if today is None else today
    wcm_end = _wcm_last_day_from_df(raw_wcm)
    later = sorted({d for d in index["storm_date"] if d >= wcm_end})
    with ThreadPoolExecutor(FETCH_THREADS) as pool:
        fetched = list(pool.map(lambda d: _daily_or_failure(d, resolved_cache_dir, today), later))
        failures = [r for r in fetched if isinstance(r, BadDay)]
        # SPC can add a report late. One batch per run, after the required days, and none when a
        # required day failed: a slow SPC must not use up the time limit of the cloud run.
        # shortcut: the oldest due days go first, rotate them if 8 days ever fail each night
        due = [
            (i, d, text)
            for i, (d, text) in enumerate(zip(later, fetched, strict=True))
            if not failures
            and isinstance(text, str)
            and (today - d).days in SECOND_FETCH_DAYS
            and not (resolved_cache_dir / f"{d:%y%m%d}.final").exists()
        ][:FETCH_THREADS]
        again = pool.map(lambda x: _second_fetch(x[1], x[2], resolved_cache_dir, today), due)
        for (i, _, _), text in zip(due, again, strict=True):
            fetched[i] = text
    if failures and len(failures) == len(later):
        raise failures[0]
    skipped = [d for d, r in zip(later, fetched, strict=True) if isinstance(r, BadDay)]
    texts = [None if isinstance(r, BadDay) else r for r in fetched]
    for failure in failures:
        print(f"{failure}; the day is left out", file=sys.stderr)
    # one 404 day is a normal skip; a run of them means the URL scheme changed
    after = [r for d, r in zip(later, fetched, strict=True) if d > wcm_end]
    if len(after) > 1 and all(result is None for result in after):
        raise RuntimeError(
            f"SPC daily CSV not found for any of the {len(after)} days after the WCM"
        )
    # a later day with a file proves that the URL scheme still works, so the 404 is a real gap
    newest = max((d for d, t in zip(later, texts, strict=True) if t is not None), default=None)
    for day, text in zip(later, texts, strict=True):
        marker = resolved_cache_dir / f"{day:%y%m%d}.404"
        proven = newest is not None and day < newest and (today - day).days > FRESH_DAYS
        if text is None and day not in skipped and proven and not _known_absent(marker, today):
            files.write_text_atomic(today.isoformat(), marker)
    rows = []
    for day, text in zip(later, texts, strict=True):
        harris = reports.harris_reports(day, text=text) if text is not None else None
        if harris is not None and len(harris):
            rows.append((day, len(harris), harris["size_in"].max(), "spc-daily"))
    filled = pd.DataFrame(rows, columns=list(wcm.columns))
    if filled.empty:
        wcm.attrs["skipped_days"] = skipped
        return wcm
    combined = pd.concat([wcm, filled], ignore_index=True)
    # report_source names the row with the larger report count, "wcm" on a tie; the size is the
    # larger of the two rows
    source_rank = [0 if s == "wcm" else 1 for s in combined["report_source"]]
    ordered = combined.assign(_src_rank=source_rank).sort_values(
        ["storm_date", "report_count", "max_size_in", "_src_rank"],
        ascending=[True, False, False, True],
        kind="mergesort",
    )
    days = (
        ordered.groupby("storm_date", as_index=False, sort=False)
        .agg(
            report_count=("report_count", "max"),
            max_size_in=("max_size_in", "max"),
            report_source=("report_source", "first"),
        )
        .loc[:, list(wcm.columns)]
    )
    days.attrs["skipped_days"] = skipped
    return days


def rank(days: pd.DataFrame, index: pd.DataFrame) -> pd.DataFrame:
    """Join the archive index; keep archive-era days; sort by count desc, size desc, date asc."""
    merged = days.merge(index[["storm_date", "has_12z"]], on="storm_date", how="left")
    merged = merged.loc[merged["storm_date"] >= index["storm_date"].min()]
    merged["has_12z"] = merged["has_12z"].fillna(False).astype(bool)
    merged = merged.sort_values(
        ["report_count", "max_size_in", "storm_date"], ascending=[False, False, True]
    )
    return merged.reset_index(drop=True).loc[:, COLUMNS]


def read_failures(path: Path) -> dict[str, int]:
    """Failed ingest runs per storm date; empty when the file is absent or unreadable."""
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
        return {str(day): int(count) for day, count in doc.items()}
    except (OSError, ValueError, TypeError, AttributeError):
        return {}


def missing_days(
    ranked: pd.DataFrame, swath_dir: Path, failures: Mapping[str, int] | None = None
) -> list[date]:
    """Storm dates with a 12Z file and no swath file under `swath_dir`, newest first.

    A date with more failed ingests comes after a date with fewer, so no date blocks the others.
    """
    failed = failures or {}
    rows = ranked.loc[ranked["has_12z"].eq(True), "storm_date"]  # a blank cell is not True
    missing = (d for d in rows if not (swath_dir / swath.file_name(d)).exists())
    return sorted(missing, key=lambda d: (failed.get(d.isoformat(), 0), -d.toordinal()))
