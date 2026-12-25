"""The live view: the rolling 24 h radar-estimated hail size over the Harris bbox, now.

`build` reads the newest `MESH_Max_1440min_00.50` key (the live window) and the newest
`MESH_Max_60min_00.50` key (the last hour), and returns the four parts of the live view.
`bundle` validates every part and joins them into one JSON document.
A MESH failure raises, so no document exists.
"""

import http.client
import re
import tempfile
import time
import urllib.error
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor, wait
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import geopandas as gpd
import pandas as pd

from hailprint import county, mesh, net, odin, parcels, power, publish, reports, sbw, swath
from hailprint.score import REPORT_SOURCE

HOUR_PRODUCT = "MESH_Max_60min_00.50"
WINDOW = timedelta(hours=24)
NEW_DAY_WAIT = timedelta(hours=3)  # the time that SPC has to create the file of a new day
DAYS_BACK = 2  # the UTC day folders that newest_key lists: today and the previous day
SBW_FILE = "sbw_interval.geojson"
SHARE_DECIMALS = 4
# The function stops at 60 s, and one source with its retries can take 91 s. All reads share this.
SOURCE_WAIT_S = 25
# A failed read raises one of these. An optional source then gets ok: false and the build goes on;
# the 24-hour file ends it.
SOURCE_ERRORS = (RuntimeError, ValueError, OSError, http.client.HTTPException)
# The parts of the live document with their schema kinds, in document order.
KINDS = {"now": "live", "swath": "swath", "reports": "reports", "warnings": "warnings"}
_STAMP_RE = re.compile(r"_(\d{8}-\d{6})\.grib2\.gz$")
_TEMP_PATH_RE = re.compile(
    r"(?:/private)?/tmp/[^\s'\"]+"
    r"|/var/folders/[^\s'\"]+"
    r"|[A-Za-z]:[\\/][^\s'\"]*?(?:Temp|tmp|hailprint-live-)[^\s'\"]*",
    re.IGNORECASE,
)
_REDACTED_RE = re.compile(
    "|".join(re.escape(w) for w in (swath.FORBIDDEN_WORD, *parcels.OWNER_FIELDS)),
    re.IGNORECASE,
)

Doc = publish.Doc


def _sbw(start: datetime, end: datetime) -> str:
    if end.second or end.microsecond:
        end = end.replace(second=0, microsecond=0) + timedelta(minutes=1)
    return net.get(sbw.URL.format(begin=start, end=end), timeout=30).decode()


@dataclass(frozen=True)
class Fetchers:
    """The network reads of the optional sources; tests replace them with fixed answers."""

    spc: Callable[[date], str] = reports.fetch_hail_csv  # the dated file of one convective day
    warnings: Callable[[datetime, datetime], str] = _sbw
    odin: Callable[[], str] = odin.fetch


def valid_time(key: str) -> datetime:
    """The UTC valid time in the stamp of a MESH key; ValueError when the key has no stamp."""
    match = _STAMP_RE.search(key)
    if match is None:
        raise ValueError(f"MESH key has no time stamp: {key!r}")
    return datetime.strptime(match.group(1), "%Y%m%d-%H%M%S").replace(tzinfo=UTC)


def convective_date_of(moment: datetime) -> date:
    """The SPC convective day that holds the instant `moment` (12Z starts the new day)."""
    return (moment.astimezone(UTC) - timedelta(hours=12)).date()


def storm_date_of(end: datetime) -> date:
    """The SPC convective day that holds the window end.

    The window closes at its end, so an end at exactly 12Z belongs to the day before:
    the 12Z key of D+1 gives the storm date D, as `mesh.key_for` names it.
    """
    return (end.astimezone(UTC) - timedelta(hours=12, microseconds=1)).date()


def newest_key(client, product: str, now: datetime) -> str:
    """The newest stamped key of the product in the UTC folder of `now` or the day before.

    RuntimeError when neither folder holds a stamped key.
    """
    today = now.astimezone(UTC).date()
    for back in range(DAYS_BACK):
        day = today - timedelta(days=back)
        keys = [k for k in mesh.list_keys(client, product, day) if _STAMP_RE.search(k)]
        if keys:
            return max(keys, key=valid_time)
    raise RuntimeError(f"no {product} key in the last {DAYS_BACK} UTC day folders")


def build_swath(path: Path, storm_date: date) -> tuple[gpd.GeoDataFrame, float | None]:
    """The swath classes and the largest cell of one MESH file, as `ingest` builds them."""
    da = mesh.decode(path)
    return swath.build_swaths(da, storm_date), swath.max_mesh_mm(da)


def _newest_file(client, product: str, now: datetime, raw_dir: Path) -> tuple[str, Path]:
    """The newest key of the product and its downloaded file."""
    key = newest_key(client, product, now)
    if not raw_dir.exists():  # the key came after the shared limit; nothing cleans a new folder
        raise RuntimeError("the build is over")
    # its own folder: on Windows the path check of mesh can fail while a thread makes the folder
    return key, mesh.download_many([key], raw_dir / product, client=client)[0]


def _read[T](future: Future[T], deadline: float) -> T:
    """The answer of one network read; TimeoutError when the shared deadline passes first."""
    if not wait([future], timeout=max(0.0, deadline - time.monotonic())).done:
        raise TimeoutError(f"no answer in {SOURCE_WAIT_S} s")
    return future.result()


def _clean_message(message: str) -> str:
    """Sanitize a source failure message: redact temp paths, forbidden words, and owner fields."""
    temp_root = re.escape(tempfile.gettempdir())
    message = re.sub(rf"{temp_root}[\\/][^\s'\"]+", "[redacted]", message, flags=re.IGNORECASE)
    message = _TEMP_PATH_RE.sub("[redacted]", message)
    message = _REDACTED_RE.sub("[redacted]", message)
    if len(message) > publish.MESSAGE_CHARS:
        message = message[: publish.MESSAGE_CHARS - 3] + "..."
    return message


def _source(
    source: str,
    product: str,
    ok: bool,
    valid: datetime | None,
    message: str | None,
    *,
    fetched_at: datetime,
) -> Doc:
    """One row of `now.sources`; a message is sanitized and cut to MESSAGE_CHARS."""
    if message is not None:
        message = _clean_message(message)
    return {
        "source": source,
        "product": product,
        "ok": ok,
        "fetched_at": publish.utc_text(fetched_at),
        "valid_time": None if valid is None else publish.utc_text(valid),
        "message": message,
    }


def _failed(source: str, product: str, exc: Exception, *, fetched_at: datetime) -> Doc:
    return _source(
        source, product, False, None, f"{type(exc).__name__}: {exc}", fetched_at=fetched_at
    )


def _last_hour(
    hour_file: Future[tuple[str, Path]], deadline: float, now: datetime
) -> tuple[Doc | None, Doc]:
    """The last-hour block and its source row. A failure gives None and an `ok: false` row."""
    try:
        key, path = _read(hour_file, deadline)
        valid = valid_time(key)
        max_mm = swath.max_mesh_mm(mesh.decode(path))
    except SOURCE_ERRORS as exc:
        return None, _failed(mesh.BUCKET, HOUR_PRODUCT, exc, fetched_at=now)
    block = {"key": key, "valid_time": publish.utc_text(valid), "max_mesh_mm": max_mm}
    return block, _source(mesh.BUCKET, HOUR_PRODUCT, True, valid, None, fetched_at=now)


def _report_times(frame: gpd.GeoDataFrame, day: date) -> pd.Series:
    """The UTC time of each row of the SPC file of convective day `day`.

    A time of 1200 or later falls on `day`, an earlier time on the next day.
    """
    times = []
    for text in frame["time"]:
        moment = datetime(day.year, day.month, day.day, int(text[:2]), int(text[2:]), tzinfo=UTC)
        times.append(moment if text >= "1200" else moment + timedelta(days=1))
    return pd.Series(times, index=frame.index, dtype="datetime64[ns, UTC]")


def window_reports(
    texts: list[tuple[date, str]], start: datetime, end: datetime
) -> gpd.GeoDataFrame:
    """The SPC rows of (convective day, CSV text) pairs in [start, end] and the buffer.

    The rows sort by UTC time and location, and `id` follows that order.
    """
    frames = []
    for day, text in texts:
        frame = reports.nearby_reports(day, text)
        frames.append(frame.assign(utc=_report_times(frame, day)))
    rows = pd.concat(frames, ignore_index=True)
    rows = rows.loc[(rows["utc"] >= start) & (rows["utc"] <= end)]
    rows = rows.sort_values(["utc", "location"], kind="stable").reset_index(drop=True)
    return gpd.GeoDataFrame(rows[[*reports.COLUMNS, "geometry"]], geometry="geometry")


def _spc_text(read: Future[str], deadline: float, day: date, now: datetime) -> str:
    """The CSV text of one day. SPC answers 404 just after 12Z, before the new day has a file.

    Later than NEW_DAY_WAIT, a 404 is a fault: no row would read as no report.
    """
    try:
        return _read(read, deadline)
    except urllib.error.HTTPError as exc:
        if exc.code != 404 or not (
            convective_date_of(now - NEW_DAY_WAIT) < day == convective_date_of(now)
        ):
            raise
        return ",".join(reports.REQUIRED) + "\n"


def window_warnings(text: str, start: datetime, run_time: datetime) -> gpd.GeoDataFrame:
    """The HGX SV, TO, and FF warnings (significance W) that overlap [start, run_time].

    `sbw.parse` keeps the polygons of one impact window (48 h from 12Z). The impact
    windows from the convective day of `start` through `run_time` cover [start, run_time],
    and the overlap rule of `sbw.parse` then applies to the live window.
    """
    first = convective_date_of(start)
    last = convective_date_of(run_time)
    days = max(2, (last - first).days + 1)
    frame = pd.concat(
        [sbw.parse(text, first + timedelta(days=offset)) for offset in range(days)],
        ignore_index=True,
    )
    frame = frame.drop_duplicates(subset=list(sbw.ALLOWED))
    keep = (frame["polygon_begin"] < run_time) & (frame["polygon_end"] > start)
    return gpd.GeoDataFrame(frame.loc[keep].reset_index(drop=True), geometry="geometry")


def power_now(text: str, run_time: datetime) -> tuple[Doc, datetime]:
    """The ODIN customers out per metro county now, with the share out, and the slot time."""
    slot = odin.slot_of(run_time)
    frame = odin.snapshot(text, slot)
    if absent := sorted(set(county.METRO_NAMES) - set(frame["fips"])):
        raise ValueError(f"ODIN holds no count for county {', '.join(absent)}")
    sums = {fips: 0 for fips in county.METRO_NAMES}
    for fips, count in zip(frame["fips"], frame["customers_out"], strict=True):
        sums[fips] += int(count)
    rows = pd.DataFrame({"fips": list(sums), "customers_out": list(sums.values())})
    shares = power.share_out(rows).tolist()
    counties = [
        {
            "fips": fips,
            "name": county.METRO_NAMES[fips],
            "customers_out": out,
            "share_out": round(float(share), SHARE_DECIMALS),
        }
        for (fips, out), share in zip(sums.items(), shares, strict=True)
    ]
    return {"customers_out": sum(sums.values()), "counties": counties}, slot


def build(now: datetime, client, fetchers: Fetchers) -> dict[str, Doc]:
    """The live parts for `now`, by part name.

    A missing or broken 1440-minute file raises RuntimeError.

    The reports, warnings, and power sources are optional: a failure gives `ok: false`, an
    empty layer or a null `power`, and the other sources stay. The layer receipts carry the
    window end as their run time, so a rerun on the same inputs gives the same layer bytes.
    """
    deadline = time.monotonic() + SOURCE_WAIT_S
    pool = ThreadPoolExecutor(max_workers=7)  # one for each read
    # a read that hangs can still hold a file here
    with tempfile.TemporaryDirectory(prefix="hailprint-live-", ignore_cleanup_errors=True) as tmp:
        raw_dir = Path(tmp)
        day_file = pool.submit(_newest_file, client, mesh.PRODUCT, now, raw_dir)
        hour_file = pool.submit(_newest_file, client, HOUR_PRODUCT, now, raw_dir)
        # the two likely days start now; a late MESH key can add the day before them
        today = convective_date_of(now)
        spc_reads = {d: pool.submit(fetchers.spc, d) for d in (today - timedelta(days=1), today)}
        odin_text = pool.submit(fetchers.odin)
        try:
            key, path = _read(day_file, deadline)
            end = valid_time(key)
            start = end - WINDOW
            warnings_text = pool.submit(fetchers.warnings, start, now)
            spc_days = [convective_date_of(start), convective_date_of(end)]
            for day in spc_days:
                if day not in spc_reads:
                    spc_reads[day] = pool.submit(fetchers.spc, day)
            pool.shutdown(wait=False)  # a hanging read ends later on its own
            storm_date = storm_date_of(end)
            swaths, max_mm = build_swath(path, storm_date)
        except SOURCE_ERRORS as exc:
            raise RuntimeError(_clean_message(f"{mesh.PRODUCT}: {exc}")) from exc
        last_hour, hour_source = _last_hour(hour_file, deadline, now)
    name = key.rsplit("/", 1)[1]
    sources = [_source(mesh.BUCKET, mesh.PRODUCT, True, end, None, fetched_at=now), hour_source]

    def rcpt(origins: list[dict[str, str]]) -> Doc:
        return publish.receipt(storm_date, origins, end)

    def empty(origins: list[dict[str, str]]) -> Doc:
        return {"type": "FeatureCollection", "receipt": rcpt(origins), "features": []}

    spc_origins = [
        {
            "source": REPORT_SOURCE,
            "product": publish.SPC_PRODUCT,
            "file": f"{d:%y%m%d}_rpts_hail.csv",
        }
        for d in spc_days
    ]
    try:
        texts = [(d, _spc_text(spc_reads[d], deadline, d, now)) for d in spc_days]
        report_rows = window_reports(texts, start, end)
        reports_doc = publish.reports_doc(report_rows, rcpt(spc_origins))
        publish.validate(reports_doc, "reports")
        publish.dumps(reports_doc, "reports")
        sizes = report_rows["size_in"].tolist()
        sources.append(
            _source(REPORT_SOURCE, publish.SPC_PRODUCT, True, None, None, fetched_at=now)
        )
    except SOURCE_ERRORS as exc:
        reports_doc = empty(spc_origins)
        sizes = []
        sources.append(_failed(REPORT_SOURCE, publish.SPC_PRODUCT, exc, fetched_at=now))
    sbw_origin = {**sbw.METADATA, "file": SBW_FILE}
    try:
        warning_rows = window_warnings(_read(warnings_text, deadline), start, now)
        warnings_doc = publish.warnings_doc(warning_rows, rcpt([sbw_origin]))
        publish.validate(warnings_doc, "warnings")
        publish.dumps(warnings_doc, "warnings")
        ends = warning_rows["polygon_end"].tolist()
        sources.append(
            _source(sbw_origin["source"], sbw_origin["product"], True, None, None, fetched_at=now)
        )
    except SOURCE_ERRORS as exc:
        warnings_doc = empty([sbw_origin])
        ends = []
        sources.append(_failed(sbw_origin["source"], sbw_origin["product"], exc, fetched_at=now))
    try:
        power_block, slot = power_now(_read(odin_text, deadline), now)
        publish.dumps(power_block, "live")
        sources.append(
            _source(
                odin.METADATA["source"], odin.METADATA["product"], True, slot, None, fetched_at=now
            )
        )
    except SOURCE_ERRORS as exc:
        power_block = None
        sources.append(
            _failed(odin.METADATA["source"], odin.METADATA["product"], exc, fetched_at=now)
        )

    now_doc = {
        "kind": "live",
        "run_time": publish.utc_text(now),
        "window": {"start": publish.utc_text(start), "end": publish.utc_text(end)},
        "mesh": {
            "key": key,
            "valid_time": publish.utc_text(end),
            "max_mesh_mm": max_mm,
            "class_count": len(swaths),
        },
        "last_hour": last_hour,
        "reports": {"count": len(sizes), "max_size_in": max(sizes) if sizes else None},
        "warnings": {"count": len(ends), "active": sum(1 for end_ in ends if end_ > now)},
        "power": power_block,
        "sources": sources,
        "confidence": swath.CONFIDENCE,
    }
    commit = publish.code_commit()
    if commit is not None:
        now_doc["commit"] = commit
    swath_origin = {"source": mesh.BUCKET, "product": mesh.PRODUCT, "file": name}
    return {
        "now": now_doc,
        "swath": publish.swath_doc(swaths, rcpt([swath_origin])),
        "reports": reports_doc,
        "warnings": warnings_doc,
    }


def bundle(docs: dict[str, Doc]) -> str:
    """One JSON object of the parts; each part passes its schema and `publish.dumps`."""
    parts = []
    for name, kind in KINDS.items():
        doc = docs[name]
        publish.validate(doc, kind)
        parts.append(f'"{name}":{publish.dumps(doc, kind)}')
    return "{" + ",".join(parts) + "}"
