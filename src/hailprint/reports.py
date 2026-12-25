"""SPC preliminary hail reports for one storm date: all rows, near the county, or in Harris."""

import csv
import io
import math
import re
from datetime import date

import geopandas as gpd
import pandas as pd

from hailprint import county, net

SPC_URL = "https://www.spc.noaa.gov/climo/reports/{storm_date:%y%m%d}_rpts_hail.csv"
COLUMNS = ["time", "location", "county", "state", "size_in"]
REQUIRED = ("Time", "Location", "County", "State", "Size", "Lat", "Lon")
# shortcut: BUFFER_KM is one constant; upgrade when the scorer needs a per-call radius above 50 km
BUFFER_KM = 50
MAX_SIZE_IN = 15  # above the 8 in record, so a garbled size never ranks a day


def fetch_hail_csv(storm_date: date) -> str:
    """Return the SPC hail CSV text for the date."""
    return net.get(SPC_URL.format(storm_date=storm_date), timeout=30).decode()


def parse(text: str) -> gpd.GeoDataFrame:
    """Parse every row into points in EPSG:4326 with time, location, county, state, size_in.

    Raises ValueError when the header lacks a column or a row is short, not numeric or out of
    range. Every row is checked on purpose: a corrupt body must fail loud, not rank a day.
    """
    reader = csv.DictReader(io.StringIO(text))
    try:
        header = reader.fieldnames or []
    except csv.Error as exc:
        raise ValueError(f"SPC hail CSV has an unreadable header: {exc!r:.80}") from exc
    missing = [name for name in REQUIRED if name not in header]
    if missing:
        raise ValueError(f"SPC hail CSV lacks the columns {missing}")
    try:
        rows = [
            _checked(
                {
                    "time": row["Time"],
                    "location": row["Location"],
                    "county": row["County"],
                    "state": row["State"],
                    # SPC Size is hundredths of an inch
                    "size_in": int(row["Size"]) / 100,
                    "lat": float(row["Lat"]),
                    "lon": float(row["Lon"]),
                }
            )
            for row in reader
        ]
    except (TypeError, ValueError, OverflowError, csv.Error) as exc:
        raise ValueError(f"SPC hail CSV has a malformed row: {exc!r:.80}") from exc
    frame = pd.DataFrame(rows, columns=[*COLUMNS, "lat", "lon"])
    return gpd.GeoDataFrame(
        frame[COLUMNS],
        geometry=gpd.points_from_xy(frame["lon"], frame["lat"]),
        crs="EPSG:4326",
    )


def _checked(row: dict) -> dict:
    """The row when its time is HHMM and its size and position are in range; ValueError else."""
    if not re.fullmatch(r"([01][0-9]|2[0-3])[0-5][0-9]", row["time"] or ""):
        raise ValueError(f"malformed time {str(row['time'])[:8]!r}")
    ok = (
        0 <= row["size_in"] <= MAX_SIZE_IN
        and math.isfinite(row["lat"])
        and math.isfinite(row["lon"])
        and -90 <= row["lat"] <= 90
        and -180 <= row["lon"] <= 180
    )
    if not ok:
        raise ValueError("size or position out of range")
    return row


def nearby_reports(storm_date: date, text: str | None = None) -> gpd.GeoDataFrame:
    """Reports within BUFFER_KM of the Harris County outline, measured in EPSG:32615 metres."""
    reports = parse(fetch_hail_csv(storm_date) if text is None else text)
    reach = county.outline().to_crs("EPSG:32615").geometry.union_all().buffer(BUFFER_KM * 1000)
    inside = reports.to_crs("EPSG:32615").geometry.within(reach)
    return reports.loc[inside].reset_index(drop=True)


def harris_reports(storm_date: date, text: str | None = None) -> gpd.GeoDataFrame:
    """The reports whose county is Harris and state is TX, by name as the WCM count does.

    The match trims and casefolds both fields: the daily CSV writes `HARRIS` since 2025.
    """
    reports = parse(fetch_hail_csv(storm_date) if text is None else text)
    county_name = reports["county"].str.strip().str.casefold()
    state = reports["state"].str.strip().str.casefold()
    keep = (county_name == "harris") & (state == "tx")
    return reports.loc[keep].reset_index(drop=True)
