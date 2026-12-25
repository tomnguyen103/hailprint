"""Build, validate, and serialise the files that `hailprint publish` writes under site/data/."""

import json
import math
import os
from collections.abc import Iterable, Mapping
from datetime import UTC, date, datetime
from functools import cache
from importlib.metadata import version
from importlib.resources import files
from pathlib import Path
from typing import Any, Literal, cast

import geopandas as gpd
import numpy as np
import pandas as pd
import pyarrow.parquet as pq
import shapely
from jsonschema import Draft202012Validator
from referencing import Registry, Resource
from shapely.geometry.polygon import orient

from hailprint import county, impact, internet, power, score, swath
from hailprint.files import FORBIDDEN_WORD, METADATA
from hailprint.parcels import METADATA as PARCELS_METADATA
from hailprint.parcels import OWNER_FIELDS

Doc = dict[str, Any]
LayerKind = Literal["warnings", "power", "internet"]
RECEIPT_KIND = "receipt"
RUN_TIME_FORMAT = "%Y-%m-%dT%H:%M:%SZ"
MESSAGE_CHARS = 200
COORD_DECIMALS = 6
# Warning polygons are context, not a measurement: 4 decimals are about 11 m.
WARNINGS_COORD_DECIMALS = 4
STORMS_DIR = "storms"
SWATH_FILE = "swath.geojson"
REPORTS_FILE = "reports.geojson"
PAIRS_FILE = "pairs.json"
WARNINGS_FILE = "warnings.geojson"
POWER_FILE = "power.json"
INTERNET_FILE = "internet.json"
ZIPS_FILE = "zip-counts.json"
METADATA_KEYS = tuple(METADATA)
SPC_PRODUCT = "preliminary hail reports"
PIPELINE_FILE = "pipeline.json"
MAX_RUNS = 50
# The index entry file keys that carry a receipt the sources table reads, with their schema kind.
RECEIPT_FILES = (
    ("pairs", "pairs"),
    ("zip_counts", "zip-counts"),
    ("power", "power"),
    ("internet", "internet"),
    ("warnings", "warnings"),
)
IMPACT_KEYS: tuple[LayerKind, ...] = ("power", "internet", "warnings")


@cache
def _schemas() -> dict[str, Doc]:
    """The committed schemas by file kind, read from the installed package."""
    folder = files("hailprint") / "schemas"
    suffix = ".schema.json"
    return {
        path.name.removesuffix(suffix): json.loads(path.read_text(encoding="utf-8"))
        for path in folder.iterdir()
        if path.name.endswith(suffix)
    }


@cache
def _validator(kind: str) -> Draft202012Validator:
    schemas = _schemas()
    if kind == RECEIPT_KIND or kind not in schemas:
        raise ValueError(f"unknown file kind {kind!r}")
    registry = Registry().with_resources(
        (schema["$id"], Resource.from_contents(schema)) for schema in schemas.values()
    )
    # the format checker makes `"format": "date"` refuse a day that no calendar has
    checker = Draft202012Validator.FORMAT_CHECKER
    return Draft202012Validator(schemas[kind], registry=registry, format_checker=checker)


def _json_path(parts: Iterable[str | int]) -> str:
    return "$" + "".join(f"[{p}]" if isinstance(p, int) else f".{p}" for p in parts)


def validate(doc: Doc, kind: str) -> None:
    """Raise ValueError with the file kind and the JSON path when the document breaks its schema."""
    errors = sorted(
        _validator(kind).iter_errors(doc), key=lambda e: [str(p) for p in e.absolute_path]
    )
    if errors:
        message = errors[0].message
        if len(message) > MESSAGE_CHARS:
            message = f"{message[:80]} ... {message[-80:]}"
        raise ValueError(f"{kind}: {_json_path(errors[0].absolute_path)}: {message}")


def _find(node: Any, needle: str, parts: tuple[str | int, ...] = ()) -> str | None:
    """The JSON path of the first key or string value that holds `needle` in any case, or None."""
    if isinstance(node, dict):
        for key, value in node.items():
            if needle in str(key).lower():
                return _json_path((*parts, key))
            found = _find(value, needle, (*parts, key))
            if found is not None:
                return found
    elif isinstance(node, list):
        for index, value in enumerate(node):
            found = _find(value, needle, (*parts, index))
            if found is not None:
                return found
    elif isinstance(node, str) and needle in node.lower():
        return _json_path(parts)
    return None


def dumps(doc: Doc, kind: str) -> str:
    """Compact JSON text; NaN, Infinity, the forbidden word, or an owner field raises ValueError.

    The message names the file kind and the JSON path of the first match.
    """
    try:
        text = json.dumps(doc, allow_nan=False, separators=(",", ":"), ensure_ascii=False)
    except ValueError as err:
        raise ValueError(f"{kind}: {err}") from err
    lowered = text.lower()
    if FORBIDDEN_WORD in lowered:
        where = _find(doc, FORBIDDEN_WORD) or "$"
        raise ValueError(f"{kind}: forbidden word {FORBIDDEN_WORD!r} at {where}")
    for field in OWNER_FIELDS:
        if field.lower() in lowered:
            where = _find(doc, field.lower()) or "$"
            raise ValueError(f"{kind}: owner field {field!r} at {where}")
    return text


def _inches(threshold_mm: float) -> float:
    """The size class in inches, exact to the hundredth; `mm / 25.4` alone carries float noise."""
    return round(threshold_mm / 25.4, 2)


def utc_text(run_time: datetime, field: str = "run_time") -> str:
    """Format `run_time` as UTC `YYYY-MM-DDTHH:MM:SSZ`; a naive time raises ValueError."""
    if run_time.tzinfo is None:
        raise ValueError(f"{field} needs a time zone")
    return run_time.astimezone(UTC).strftime(RUN_TIME_FORMAT)


def receipt(storm_date: date, sources: list[dict[str, str]], run_time: datetime) -> Doc:
    """The provenance block of one published file; `run_time` needs a time zone."""
    return {
        "storm_date": storm_date.isoformat(),
        "sources": [dict(source) for source in sources],
        "confidence": swath.CONFIDENCE,
        "run_time": utc_text(run_time),
        "package_version": version("hailprint"),
    }


def _ring(ring: shapely.LinearRing) -> list[list[float]]:
    return [[float(x), float(y)] for x, y in ring.coords]


def _multipolygon(geometry: shapely.Geometry, decimals: int = COORD_DECIMALS) -> Doc:
    """GeoJSON coordinates by RFC 7946: counter-clockwise exteriors, clockwise holes."""
    # shortcut: swath and report coordinates round to 6 decimals (0.1 m), upgrade when a
    # sub-metre use appears
    rounded = shapely.make_valid(shapely.transform(geometry, lambda xy: np.round(xy, decimals)))
    polygons = [
        orient(polygon, 1.0)
        for part in shapely.get_parts(rounded)
        for polygon in shapely.get_parts(part)
        if isinstance(polygon, shapely.Polygon) and not polygon.is_empty
    ]
    return {
        "type": "MultiPolygon",
        "coordinates": [
            [_ring(polygon.exterior), *(_ring(hole) for hole in polygon.interiors)]
            for polygon in polygons
        ],
    }


def swath_doc(swaths: gpd.GeoDataFrame, rcpt: Doc) -> Doc:
    """The swath file as a FeatureCollection: one MultiPolygon per class, sorted by size.

    The area of a class comes from the metric swaths of the scorer, so it equals the swath area
    in the pairs file. A frame without a CRS raises ValueError.
    """
    metric = score.metric_swaths(swaths)
    ordered = swaths.sort_values("threshold_mm").reset_index(drop=True)
    features = [
        {
            "type": "Feature",
            "properties": {
                "threshold_mm": float(row["threshold_mm"]),
                "threshold_in": _inches(float(row["threshold_mm"])),
                "label": str(row["label"]),
                "area_km2": float(area_m2) / 1e6,
            },
            "geometry": _multipolygon(row["geometry"]),
        }
        for row, area_m2 in zip(ordered.to_dict("records"), metric.area, strict=True)
    ]
    return {"type": "FeatureCollection", "receipt": rcpt, "features": features}


def warnings_doc(frame: gpd.GeoDataFrame, rcpt: Doc) -> Doc:
    """The warning polygons as MultiPolygon features, sorted by begin time, eventid, and type.

    Only the allow-listed columns leave the machine. A frame with no row gives an empty
    FeatureCollection.
    """
    ordered = frame.sort_values(["polygon_begin", "eventid", "phenomena", "product_id"])
    features = [
        {
            "type": "Feature",
            "properties": {
                "phenomena": str(row["phenomena"]),
                "significance": str(row["significance"]),
                "event_label": str(row["event_label"]),
                "eventid": int(row["eventid"]),
                "polygon_begin": utc_text(row["polygon_begin"], "polygon_begin"),
                "polygon_end": utc_text(row["polygon_end"], "polygon_end"),
                "product_id": str(row["product_id"]),
            },
            "geometry": _multipolygon(row["geometry"], WARNINGS_COORD_DECIMALS),
        }
        for row in ordered.to_dict("records")
    ]
    return {"type": "FeatureCollection", "receipt": rcpt, "features": features}


def _county_rows(
    frame: pd.DataFrame, fips: str, steps: pd.DatetimeIndex, layer: str
) -> pd.DataFrame:
    """The rows of one county, indexed by step. ValueError when they differ from the window."""
    # a number column matches no county code, so the step message below would name the wrong cause
    if not pd.api.types.is_string_dtype(frame["fips"]):
        raise ValueError(f"{layer}: the fips column is not text")
    rows = frame.loc[frame["fips"] == fips]
    # the Parquet unit varies, so both sides take the unit of the window before they meet
    got = rows["step_utc"].dt.as_unit(steps.unit)
    if len(rows) != len(steps) or not got.isin(steps).all() or not got.is_unique:
        raise ValueError(f"{layer}: {fips}: the steps differ from the impact window")
    return rows.assign(step_utc=got).set_index("step_utc")


def _window_block(start: datetime) -> Doc:
    """The `window` block of the power and internet documents."""
    return {
        "start": utc_text(start),
        "step_minutes": int(impact.STEP.total_seconds() // 60),
        "steps": impact.STEPS,
    }


def power_doc(frame: pd.DataFrame, rcpt: Doc, utilities: list[str] | None = None) -> Doc:
    """The customers without power of the 8 metro counties at the 192 steps of the impact window.

    `frame` holds `fips`, `step_utc`, and `customers_out` (the output of `power.derive`). A
    county step with no source row is null, never zero; an explicit 0 stays 0. The window comes
    from the storm date of the receipt. A county whose steps differ from the window raises
    ValueError that names the county. `utilities` is None for EAGLE-I and the list of ODIN
    utility names for an ODIN file.
    """
    storm_date = date.fromisoformat(rcpt["storm_date"])
    start, _ = impact.window(storm_date)
    steps = impact.steps(storm_date)
    counties = []
    for fips, name in county.METRO_NAMES.items():
        out = _county_rows(frame, fips, steps, "power")["customers_out"].reindex(steps)
        counties.append(
            {
                "fips": fips,
                "name": name,
                "customers": power.MCC[fips],
                "out": [None if pd.isna(value) else int(value) for value in out],
            }
        )
    return {
        "receipt": rcpt,
        "window": _window_block(start),
        "source": rcpt["sources"][0]["source"],
        "utilities": None if utilities is None else list(utilities),
        "counties": counties,
    }


def internet_doc(frame: pd.DataFrame, rcpt: Doc) -> Doc:
    """The internet reachability ratios of the 8 metro counties over the 192 impact-window steps.

    `frame` holds `fips`, `step_utc`, `baseline`, and `ratio` (the output of `internet.derive`).
    A county step with no ratio is null, never zero. A county with no baseline has a null
    `baseline`. The window comes from the storm date of the receipt. A county whose steps differ
    from the window raises ValueError that names the county.
    """
    storm_date = date.fromisoformat(rcpt["storm_date"])
    start, _ = impact.window(storm_date)
    steps = impact.steps(storm_date)
    counties = []
    for fips, name in county.METRO_NAMES.items():
        rows = _county_rows(frame, fips, steps, "internet")
        series = rows["ratio"].reindex(steps)
        baseline = rows["baseline"].iloc[0]
        counties.append(
            {
                "fips": fips,
                "name": name,
                "baseline": None if pd.isna(baseline) else float(baseline),
                "ratio": [None if pd.isna(value) else round(float(value), 3) for value in series],
            }
        )
    return {
        "receipt": rcpt,
        "window": _window_block(start),
        "signal": internet.DATASOURCE,
        "baseline_days": internet.BASELINE_DAYS,
        "counties": counties,
    }


def reports_doc(frame: gpd.GeoDataFrame, rcpt: Doc) -> Doc:
    """The neighbourhood reports as Point features. The `id` is the row index of the frame.

    Only the five report columns leave the machine: the SPC comment text never does.
    """
    points = frame.geometry.to_crs("EPSG:4326")
    features = [
        {
            "type": "Feature",
            "properties": {
                "id": index,
                "time": str(row["time"]),
                "location": str(row["location"]),
                "county": str(row["county"]),
                "state": str(row["state"]),
                "size_in": float(row["size_in"]),
            },
            "geometry": {
                "type": "Point",
                "coordinates": [
                    round(float(point.x), COORD_DECIMALS),
                    round(float(point.y), COORD_DECIMALS),
                ],
            },
        }
        for index, (row, point) in enumerate(zip(frame.to_dict("records"), points, strict=True))
    ]
    return {"type": "FeatureCollection", "receipt": rcpt, "features": features}


def pairs_doc(swaths: gpd.GeoDataFrame, frame: gpd.GeoDataFrame, rcpt: Doc) -> Doc:
    """The radius-free scoring input of one storm date.

    Per report: the edge distance and the distance to each size class (null for an absent class).
    Per class: the swath area and the unverifiable area at every whole kilometre 0 to 20.
    The `id` of a report is its row position, as in the reports file. Classes that do not nest
    raise ValueError.
    """
    metric = score.metric_swaths(swaths)
    swath.require_nested(metric, score.NEST_TOLERANCE_M)
    edge = score.edge_m(frame).to_numpy(dtype=float)
    dist = score.distances(metric, frame)
    # shortcut: unverifiable_km2 is stored for whole-km radii only, upgrade when the UI needs a
    # fractional radius
    areas = [score.areas_km2(metric, frame, km) for km in range(score.MAX_RADIUS_KM + 1)]
    classes = [
        {
            "threshold_mm": float(mm),
            "threshold_in": _inches(mm),
            "label": swath.label(mm),
            "swath_km2": areas[0][index][0],
            "unverifiable_km2": [at_km[index][1] for at_km in areas],
        }
        for index, mm in enumerate(swath.SIZE_CLASSES_MM)
    ]
    columns = [score.dist_column(mm) for mm in swath.SIZE_CLASSES_MM]
    rows = zip(frame["size_in"], edge, dist[columns].to_numpy(dtype=float), strict=True)
    return {
        "receipt": rcpt,
        "radius_km_default": score.DEFAULT_RADIUS_KM,
        "radius_km_max": score.MAX_RADIUS_KM,
        "edge_margin_m": score.EDGE_M,
        "classes": classes,
        "reports": [
            {
                "id": index,
                "size_in": float(size_in),
                "edge_m": float(edge_m),
                "dist_m": [None if math.isnan(d) else float(d) for d in dist_m],
            }
            for index, (size_in, edge_m, dist_m) in enumerate(rows)
        ],
    }


def rescore(doc: Doc, radius_km: float) -> pd.DataFrame:
    """The score table of `score.score_day` for one whole radius, from the pairs document alone.

    A report is scored when its edge distance exceeds the radius plus the edge margin. A size
    class forecasts for it when its distance is not null and at most the radius.
    Raises ValueError for a radius that is not a whole number from 0 to `radius_km_max`, and for
    a document with a missing size class or a distance list of the wrong length.
    """
    top = doc["radius_km_max"]
    if not (math.isfinite(radius_km) and radius_km == int(radius_km) and 0 <= radius_km <= top):
        raise ValueError(f"radius_km must be a whole number from 0 to {top}: {radius_km}")
    by_mm = {c["threshold_mm"]: c for c in doc["classes"]}
    missing = [mm for mm in swath.SIZE_CLASSES_MM if mm not in by_mm]
    if missing:
        raise ValueError(f"pairs: missing size classes {missing}")
    order = [c["threshold_mm"] for c in doc["classes"]]
    scored = [r for r in doc["reports"] if r["edge_m"] > radius_km * 1000 + doc["edge_margin_m"]]
    if any(len(r["dist_m"]) != len(order) for r in scored):
        raise ValueError(f"pairs: a dist_m list does not hold {len(order)} entries")
    nan = math.nan
    columns = {"size_in": [r["size_in"] for r in scored]} | {
        score.dist_column(mm): [nan if r["dist_m"][i] is None else r["dist_m"][i] for r in scored]
        for i, mm in enumerate(order)
    }
    pairs = pd.DataFrame({name: pd.Series(values, dtype=float) for name, values in columns.items()})
    table = score.contingency(pairs, radius_km)
    table.insert(0, "storm_date", doc["receipt"]["storm_date"])
    table["radius_km"] = radius_km
    table["swath_km2"] = [by_mm[mm]["swath_km2"] for mm in swath.SIZE_CLASSES_MM]
    table["unverifiable_km2"] = [
        by_mm[mm]["unverifiable_km2"][int(radius_km)] for mm in swath.SIZE_CLASSES_MM
    ]
    return score.with_skill(table, score.SCORE_COLUMNS)


def zip_doc(zips: pd.DataFrame, rcpt: Doc) -> Doc:
    """Parcel counts per size class and per ZIP. Counts only: no parcel id, no geometry.

    The class count is the sum of its ZIP rows. A ZIP row counts the parcels of its ZIP that
    the class covers, so the lowest class count is the number of parcels hit.
    """
    rows = zips.sort_values(["threshold_mm", "zip"], kind="stable")
    classes = rows.drop_duplicates("threshold_mm")
    records: list[dict[str, Any]] = rows.to_dict("records")
    totals: dict[float, int] = {}
    for row in records:
        key = float(row["threshold_mm"])
        totals[key] = totals.get(key, 0) + int(row["parcel_count"])
    return {
        "receipt": rcpt,
        "classes": [
            {
                "threshold_mm": float(row["threshold_mm"]),
                "threshold_in": _inches(float(row["threshold_mm"])),
                "label": str(row["label"]),
                "parcel_count": totals[float(row["threshold_mm"])],
            }
            for row in classes.to_dict("records")
        ],
        "zips": [
            {
                "zip": str(row["zip"]),
                "threshold_mm": float(row["threshold_mm"]),
                "parcel_count": int(row["parcel_count"]),
            }
            for row in records
        ],
    }


def storms_doc(entries: list[Doc], run_time: datetime) -> Doc:
    """The storms index: the entries newest first, the confidence band, and the run time."""
    return {
        "confidence": swath.CONFIDENCE,
        "run_time": utc_text(run_time),
        "package_version": version("hailprint"),
        "radius_km_default": score.DEFAULT_RADIUS_KM,
        "radius_km_max": score.MAX_RADIUS_KM,
        "storms": sorted(entries, key=lambda entry: entry["storm_date"], reverse=True),
    }


def merge_entries(
    old: list[Doc],
    new: list[Doc],
    data_dir: Path,
    *,
    absent: frozenset[Path] = frozenset(),
    pending: Mapping[Path, str] | None = None,
) -> list[Doc]:
    """The old entries with the new entries over them by storm date.

    An entry stays only while its swath, reports, and pairs files exist under `data_dir`. An
    entry whose ZIP count file is gone loses `zip_counts` and `parcel_total`. An entry whose
    impact file is gone loses that path, so `index_receipts` never reads a missing file.
    A path in `absent` counts as gone. The caller removes that file after it writes the index.
    A path in `pending` counts as present. The caller writes that file before the index.
    """
    pending = pending or {}
    # shortcut: an entry stays until its directory vanishes, upgrade when a prune command is needed
    merged = {e["storm_date"]: e for e in old} | {e["storm_date"]: e for e in new}
    required = ("swath", "reports", "pairs")

    def present(path: str) -> bool:
        full = data_dir / path
        return full not in absent and (full in pending or full.exists())

    kept = [e for e in merged.values() if all(present(e["files"][k]) for k in required)]

    def settled(e: Doc) -> Doc:
        if e["files"]["zip_counts"] and not present(e["files"]["zip_counts"]):
            e = e | {"parcel_total": None, "files": e["files"] | {"zip_counts": None}}
        gone = {k: None for k in IMPACT_KEYS if e["files"][k] and not present(e["files"][k])}
        return e | {"files": e["files"] | gone}

    return [settled(e) for e in kept]


def read_published(path: Path, kind: str) -> Doc:
    """Read one published file and check it against its schema; a bad file raises ValueError."""
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise ValueError(f"{path}: not valid JSON, delete it or fix it") from exc
    try:
        validate(doc, kind)
    except ValueError as exc:
        raise ValueError(f"{path}: {exc}") from None
    return doc


def index_receipts(
    entries: list[Doc], data_dir: Path, pending: Mapping[Path, str] | None = None
) -> list[Doc]:
    """The receipts of every non-null file of every index entry, read from `data_dir`.

    A path in `pending` gives the receipt of its pending text, not of the file on disk.
    """
    pending = pending or {}

    def receipt_of(path: Path, kind: str) -> Doc:
        text = pending.get(path)
        return (read_published(path, kind) if text is None else json.loads(text))["receipt"]

    return [
        receipt_of(data_dir / e["files"][key], kind)
        for e in entries
        for key, kind in RECEIPT_FILES
        if e["files"][key]
    ]


def archive_summary(frame: pd.DataFrame) -> Doc | None:
    """Archive coverage from the archive index, or None for an index with no rows."""
    if frame.empty:
        return None
    days = [
        (pd.Timestamp(d).date(), bool(z))
        for d, z in zip(frame["storm_date"], frame["has_12z"], strict=True)
    ]
    years = sorted({d.year for d, _ in days})
    return {
        "days": len(days),
        "first_storm_date": min(d for d, _ in days).isoformat(),
        "last_storm_date": max(d for d, _ in days).isoformat(),
        "days_without_12z": sum(1 for _, z in days if not z),
        "years": [
            {
                "year": year,
                "days": sum(1 for d, _ in days if d.year == year),
                "days_with_12z": sum(1 for d, z in days if d.year == year and z),
            }
            for year in years
        ],
    }


def sources_of(receipts: list[Doc]) -> list[Doc]:
    """One row per (source, product) over the receipts, with the storm dates sorted."""
    dates: dict[tuple[str, str], set[str]] = {}
    for rcpt in receipts:
        for entry in rcpt["sources"]:
            dates.setdefault((entry["source"], entry["product"]), set()).add(rcpt["storm_date"])
    return [
        {"source": source, "product": product, "storm_dates": sorted(dates[source, product])}
        for source, product in sorted(dates)
    ]


def merge_runs(old: list[Doc], new: Doc) -> list[Doc]:
    """The old runs with the new run over them, newest first, at most 50."""
    # shortcut: merge_runs dedupes by run_time only, upgrade to a run id when two hosts publish
    kept = [run for run in old if run["run_time"] != new["run_time"]]
    return sorted([new, *kept], key=lambda run: run["run_time"], reverse=True)[:MAX_RUNS]


def code_commit() -> str | None:
    """The commit of a Vercel build; else None."""
    return os.environ.get("VERCEL_GIT_COMMIT_SHA", "")[:12] or None


def run_entry(
    storm_dates: list[str],
    file_count: int,
    run_time: datetime,
    skipped_layers: Mapping[LayerKind, int] | None = None,
) -> Doc:
    """One run log row: the run time, the package version, the storm dates, the file count."""
    entry: Doc = {
        "run_time": utc_text(run_time),
        "package_version": version("hailprint"),
        "storm_dates": storm_dates,
        "file_count": file_count,
    }
    commit = code_commit()
    if commit is not None:
        entry["commit"] = commit
    if skipped_layers is not None:
        entry["skipped_layers"] = {kind: int(skipped_layers[kind]) for kind in IMPACT_KEYS}
    return entry


def pipeline_doc(
    runs: list[Doc], archive: Doc | None, sources: list[Doc], run_time: datetime
) -> Doc:
    """The pipeline file: the run log, the archive coverage or null, and the sources."""
    return {
        "confidence": swath.CONFIDENCE,
        "run_time": utc_text(run_time),
        "package_version": version("hailprint"),
        "runs": runs,
        "archive": archive,
        "sources": sources,
    }


def swath_source(path: Path) -> tuple[Doc, float | None]:
    """The MRMS source entry and the largest MESH value, both from the metadata of a swath file.

    A file without the source, product, or confidence key raises ValueError that names the file.
    """
    metadata = pq.read_schema(path).metadata or {}
    values = {key: metadata.get(key.encode(), b"").decode() for key in METADATA_KEYS}
    missing = [key for key, value in values.items() if not value]
    if missing:
        raise ValueError(f"{path.name}: the metadata lacks {', '.join(missing)}")
    max_mesh = metadata.get(b"max_mesh_mm", b"").decode()
    entry = {"source": values["source"], "product": values["product"], "file": path.name}
    return entry, float(max_mesh) if max_mesh else None


def warnings_source(path: Path) -> Doc:
    """The IEM source entry from the metadata of a warnings file.

    A file without the source, product, or confidence key raises ValueError that names the file.
    """
    return swath_source(path)[0]


def power_source(path: Path) -> Doc:
    """The source entry from the metadata of a power file, with `utilities` when the file has them.

    An ODIN file stores `utilities` as JSON text of a list of names. A file without the source,
    product, or confidence key, or with a `utilities` value that is not such a list, raises
    ValueError that names the file.
    """
    entry = swath_source(path)[0]
    raw = (pq.read_schema(path).metadata or {}).get(b"utilities")
    if raw is None:
        return entry
    try:
        utilities = json.loads(raw)
    except ValueError:
        utilities = None
    if not isinstance(utilities, list) or not all(isinstance(name, str) for name in utilities):
        raise ValueError(f"{path.name}: the utilities metadata is not a JSON list of text")
    return {**entry, "utilities": utilities}


def internet_source(path: Path) -> Doc:
    """The IODA source entry from the metadata of an internet file.

    A file without the source, product, or confidence key raises ValueError that names the file.
    """
    return swath_source(path)[0]


def layer_doc(
    kind: LayerKind, frame: pd.DataFrame, source: Doc, storm_date: date, run_time: datetime
) -> Doc:
    """The document of one impact layer, built from its frame and its source entry.

    `source` is the output of `warnings_source`, `power_source`, or `internet_source`. The
    `utilities` key of a power source goes to the document and not to the receipt.
    `build_day` and the dry run of `publish_run.impact_layer` both call this function, so they
    cannot differ.
    """
    origin = {key: source[key] for key in ("source", "product", "file")}
    rcpt = receipt(storm_date, [origin], run_time)
    if kind == "warnings":
        return warnings_doc(cast(gpd.GeoDataFrame, frame), rcpt)
    if kind == "power":
        return power_doc(frame, rcpt, source.get("utilities"))
    return internet_doc(frame, rcpt)


def spc_source(storm_date: date) -> Doc:
    """The source entry of the SPC daily CSV of one storm date."""
    return {
        "source": score.REPORT_SOURCE,
        "product": SPC_PRODUCT,
        "file": f"{storm_date:%y%m%d}.csv",
    }


def hcad_source(zips_path: Path) -> Doc:
    """The source entry of the HCAD parcel counts, from the metadata of the ZIP count file."""
    metadata = pq.read_schema(zips_path).metadata or {}
    # a file written before these keys existed takes the values of `parcels.METADATA`
    values = {
        key: metadata.get(key.encode(), default.encode()).decode()
        for key, default in PARCELS_METADATA.items()
    }
    return {
        "source": values["hcad_source"],
        "product": values["hcad_product"],
        "file": zips_path.name,
    }


def _nullable(value: Any) -> float | None:
    return None if pd.isna(value) else float(value)


def _table_rows(table: pd.DataFrame) -> list[Doc]:
    counts = score.COUNT_COLUMNS
    return [
        {
            "threshold_mm": float(row["threshold_mm"]),
            "threshold_in": _inches(float(row["threshold_mm"])),
            "label": str(row["label"]),
            **{name: int(row[name]) for name in counts},
            **{name: _nullable(row[name]) for name in score.METRIC_COLUMNS},
            **{name: float(row[name]) for name in score.AREA_COLUMNS},
        }
        for row in table.to_dict("records")
    ]


def build_day(
    storm_date: date,
    swaths: gpd.GeoDataFrame,
    nearby: gpd.GeoDataFrame,
    *,
    mrms: Doc,
    max_mesh_mm: float | None,
    spc: Doc,
    zips: pd.DataFrame | None,
    hcad: Doc | None,
    facts: Doc | None,
    run_time: datetime,
    warnings: tuple[pd.DataFrame, Doc] | str | None = None,
    power: tuple[pd.DataFrame, Doc] | str | None = None,
    internet: tuple[pd.DataFrame, Doc] | str | None = None,
) -> tuple[dict[str, str], Doc]:
    """The serialised files of one storm date, by file name, and its entry for the storms index.

    Every document passes its schema and `dumps` before this function returns. The pairs file
    must re-score to the table of `score.score_day` at the default radius, or ValueError names
    the pairs file. `facts` holds the report_count, max_size_in, and report_source of the
    candidate file, or None when the date is absent there. `zips` and `hcad` are both None
    when the date has no parcel counts. `warnings` holds the warnings frame and its IEM source
    entry (or a pre-validated serialised JSON string), or None when the date has no warnings file;
    an empty frame gives an empty FeatureCollection. `power` holds the power frame and its source
    entry (the output of `power_source`, or a pre-validated serialised JSON string), or None when
    the date has no power file; the `utilities` key of the entry goes to the document and not to
    the receipt. `internet` holds the internet frame and its IODA source entry (the output of
    `internet_source`, or a pre-validated serialised JSON string), or None when the date has no
    internet layer.
    """
    day = score.score_day(swaths, nearby, storm_date, score.DEFAULT_RADIUS_KM)

    def stamp(*sources: Doc) -> Doc:
        return receipt(storm_date, list(sources), run_time)

    documents = {
        SWATH_FILE: ("swath", swath_doc(swaths, stamp(mrms))),
        REPORTS_FILE: ("reports", reports_doc(nearby, stamp(spc))),
        PAIRS_FILE: ("pairs", pairs_doc(swaths, nearby, stamp(mrms, spc))),
    }
    parcel_total = None
    if zips is not None and hcad is not None:
        zip_counts = zip_doc(zips, stamp(mrms, hcad))
        documents[ZIPS_FILE] = ("zip-counts", zip_counts)
        parcel_total = zip_counts["classes"][0]["parcel_count"] if zip_counts["classes"] else 0
    texts: dict[str, str] = {}
    layers: tuple[tuple[str, LayerKind, tuple[pd.DataFrame, Doc] | str | None], ...] = (
        (WARNINGS_FILE, "warnings", warnings),
        (POWER_FILE, "power", power),
        (INTERNET_FILE, "internet", internet),
    )
    for file_name, layer_kind, arg in layers:
        if isinstance(arg, str):
            texts[file_name] = arg
        elif arg is not None:
            documents[file_name] = (
                layer_kind,
                layer_doc(layer_kind, *arg, storm_date, run_time),
            )
    for name, (kind, doc) in documents.items():
        validate(doc, kind)
        texts[name] = dumps(doc, kind)
    again = rescore(json.loads(texts[PAIRS_FILE]), score.DEFAULT_RADIUS_KM)
    try:
        pd.testing.assert_frame_equal(again, day.table, check_exact=False, rtol=0, atol=1e-9)
    except AssertionError as err:
        raise ValueError(f"pairs: the re-scorer differs from score_day: {err}") from err
    facts = facts or {}
    folder = f"{STORMS_DIR}/{storm_date}"
    entry = {
        "storm_date": storm_date.isoformat(),
        "report_count": facts.get("report_count"),
        "max_size_in": facts.get("max_size_in"),
        "report_source": facts.get("report_source"),
        "max_mesh_mm": max_mesh_mm,
        "scored_reports": len(day.pairs),
        "excluded_reports": day.excluded,
        "table": _table_rows(day.table),
        "parcel_total": parcel_total,
        "files": {
            "swath": f"{folder}/{SWATH_FILE}",
            "reports": f"{folder}/{REPORTS_FILE}",
            "pairs": f"{folder}/{PAIRS_FILE}",
            "zip_counts": f"{folder}/{ZIPS_FILE}" if ZIPS_FILE in texts else None,
            "power": f"{folder}/{POWER_FILE}" if POWER_FILE in texts else None,
            "internet": f"{folder}/{INTERNET_FILE}" if INTERNET_FILE in texts else None,
            "warnings": f"{folder}/{WARNINGS_FILE}" if WARNINGS_FILE in texts else None,
        },
    }
    index = storms_doc([entry], run_time)
    validate(index, "storms")
    dumps(index, "storms")  # a nan in the entry fails this date, not the whole index
    return texts, entry
