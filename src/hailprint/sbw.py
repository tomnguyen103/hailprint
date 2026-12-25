"""IEM storm-based warnings for one impact window, kept as allow-listed GeoParquet rows."""

import http.client
import json
from datetime import date

import geopandas as gpd
import pandas as pd
import shapely
from shapely.errors import ShapelyError
from shapely.geometry import shape

from hailprint import county, impact, net

URL = (
    "https://mesonet.agron.iastate.edu/api/1/vtec/sbw_interval.geojson"
    "?begints={begin:%Y-%m-%dT%H:%MZ}&endts={end:%Y-%m-%dT%H:%MZ}&wfo=HGX"
)
PHENOMENA = ("SV", "TO", "FF")
SIGNIFICANCE = "W"
# The feed also carries free text and tag fields. Only these properties leave this module.
ALLOWED = (
    "phenomena",
    "significance",
    "event_label",
    "eventid",
    "polygon_begin",
    "polygon_end",
    "product_id",
)
# The feed names the polygon times with a `utc_` prefix. The output columns drop it.
FEED_KEY = {"polygon_begin": "utc_polygon_begin", "polygon_end": "utc_polygon_end"}
GEOMETRY_TYPES = ("Polygon", "MultiPolygon")
METADATA = {"source": "iem", "product": "sbw"}


def file_name(storm_date: date) -> str:
    return f"warnings-{storm_date}.parquet"


def fetch(storm_date: date) -> str:
    """Return the IEM feed text for the impact window of the storm date."""
    begin, end = impact.window(storm_date)
    try:
        return net.get(URL.format(begin=begin, end=end), timeout=30).decode()
    except (OSError, http.client.HTTPException) as exc:
        raise RuntimeError(f"IEM warnings fetch failed for {storm_date}: {exc}") from exc


def _show(value: object) -> str:
    """A feed value for an error message: its repr cut to 40 characters."""
    return net.clip(repr(value))


MALFORMED = (ShapelyError, TypeError, ValueError, KeyError, AttributeError, OverflowError)


def _malformed(eventid: object, exc: Exception) -> ValueError:
    return ValueError(f"warning {_show(eventid)} has a malformed value: {net.clip(str(exc))}")


def _polygon(geometry: dict) -> shapely.Polygon | shapely.MultiPolygon:
    """The repaired polygon parts of a feed geometry, in longitude and latitude."""
    if geometry.get("type") not in GEOMETRY_TYPES:
        raise ValueError(f"geometry type {_show(geometry.get('type'))} is not a polygon")
    raw = shape(geometry)
    # a NaN fails the comparison too
    if not (abs(shapely.get_coordinates(raw)) <= (180, 90)).all():
        raise ValueError("coordinate is out of range")
    polygons = [
        poly
        for part in shapely.get_parts(shapely.make_valid(raw))
        if isinstance(part, shapely.Polygon | shapely.MultiPolygon)
        for poly in shapely.get_parts(part)
        if isinstance(poly, shapely.Polygon) and not poly.is_empty
    ]
    if not polygons:
        raise ValueError("geometry is empty")
    return polygons[0] if len(polygons) == 1 else shapely.MultiPolygon(polygons)


def parse(text: str, storm_date: date) -> gpd.GeoDataFrame:
    """Keep the SV, TO, and FF warnings (significance W) of the window that reach a metro county.

    A polygon is in the window when it begins before the window end and ends after the window
    start. A polygon that touches a county edge reaches that county. The rows sort by begin
    time, so the feed order never changes the file. A kept type with no geometry, a missing
    allow-listed property, a null or empty event_label or product_id, or a malformed value
    raises ValueError that names the eventid. So does an end at or before its begin, a
    coordinate outside the lon and lat range, or an empty geometry. A warning outside the metro
    fails on its times or its geometry only, never on a property. The message cuts each feed
    value to 40 characters.
    """
    try:
        document = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError(f"IEM warnings feed is not JSON: {exc}") from exc
    if not isinstance(document, dict) or not isinstance(document.get("features"), list):
        raise ValueError("IEM warnings feed is not a FeatureCollection")
    start, end = impact.window(storm_date)
    metro = county.metro().geometry.union_all()
    rows = []
    for feature in document["features"]:
        if not isinstance(feature, dict) or not isinstance(feature.get("properties") or {}, dict):
            raise ValueError("IEM warnings feed holds a feature that is not an object")
        props = feature.get("properties") or {}
        if props.get("phenomena") not in PHENOMENA or props.get("significance") != SIGNIFICANCE:
            continue
        times = [props.get(FEED_KEY[key]) for key in ("polygon_begin", "polygon_end")]
        # text only: a number would parse as 1970 and drop the row with no error
        begins, ends = pd.to_datetime(
            pd.Series([time if isinstance(time, str) else None for time in times]),
            utc=True,
            errors="coerce",
            format="mixed",
        )
        # NaT compares false: an unreadable time or an end before its begin reaches the checks below
        if begins <= ends and (begins >= end or ends <= start):
            continue
        eventid = props.get("eventid")
        geometry = feature.get("geometry")
        if geometry is None:
            raise ValueError(f"warning {_show(eventid)} has no geometry")
        try:
            polygon = _polygon(geometry)
            if not polygon.intersects(metro):
                continue
        except MALFORMED as exc:
            raise _malformed(eventid, exc) from exc
        for key in ALLOWED:
            if FEED_KEY.get(key, key) not in props:
                raise ValueError(f"warning {_show(eventid)} lacks {FEED_KEY.get(key, key)}")
        for key in ("event_label", "product_id"):
            if props[key] is None:
                raise ValueError(f"warning {_show(eventid)} has a null {key}")
            if props[key] == "":
                raise ValueError(f"warning {_show(eventid)} has an empty {key}")
        try:
            row = {key: props[FEED_KEY.get(key, key)] for key in ALLOWED}
            # a list or an object breaks the sort and the drop of duplicate rows with a TypeError
            for key in ("event_label", "product_id"):
                if not isinstance(row[key], str):
                    raise ValueError(f"{key} {_show(row[key])} is not text")
            raw = row["eventid"]
            # int() would store True as 1 and 12.7 as 12
            if isinstance(raw, bool) or (isinstance(raw, float) and not raw.is_integer()):
                raise ValueError(f"eventid {_show(raw)} is not a whole number")
            row["eventid"] = int(raw)
            if not -(2**63) <= row["eventid"] < 2**63:
                raise ValueError("eventid is outside int64")
            for key in ("polygon_begin", "polygon_end"):
                if not isinstance(row[key], str):
                    raise ValueError(f"{key} {_show(row[key])} is not text")
                row[key] = pd.to_datetime(row[key], utc=True)
                if pd.isna(row[key]):
                    raise ValueError("polygon time is empty")
            if row["polygon_end"] <= row["polygon_begin"]:
                raise ValueError("polygon end is not after its begin")
        except MALFORMED as exc:
            raise _malformed(eventid, exc) from exc
        rows.append({**row, "geometry": polygon})
    frame = pd.DataFrame(rows, columns=[*ALLOWED, "geometry"])
    frame["eventid"] = frame["eventid"].astype("int64")
    for column in ("polygon_begin", "polygon_end"):
        frame[column] = pd.to_datetime(frame[column], utc=True)
    frame = frame.sort_values(["polygon_begin", "eventid", "phenomena", "product_id"])
    return gpd.GeoDataFrame(frame.reset_index(drop=True), geometry="geometry", crs="EPSG:4326")
