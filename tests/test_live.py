"""The live view: newest MESH keys, the live swath, and the live document."""

import gzip
import json
import threading
import time
import urllib.error
from dataclasses import replace
from datetime import UTC, date, datetime
from email.message import Message as EmailMessage
from pathlib import Path

import eccodes
import numpy as np
import pytest
from botocore.exceptions import ClientError

from hailprint import county, live, mesh, publish, swath
from tests.conftest import RAW_12Z, RAW_DIR, STORM_DATE, needs_raw_mesh

DAY = "CONUS/MESH_Max_1440min_00.50"
HOUR = "CONUS/MESH_Max_60min_00.50"
NOW = datetime(2026, 11, 3, 14, 0, tzinfo=UTC)
NI, NJ = 140, 100
FIXTURES = Path(__file__).parent / "fixtures"


def _key(prefix: str, stamp: str) -> str:
    product = prefix.split("/")[1]
    return f"{prefix}/{stamp[:8]}/MRMS_{product}_{stamp}.grib2.gz"


def grib(values: np.ndarray) -> bytes:
    """A gzip GRIB2 message on the 0.01 degree MRMS grid around the Harris bbox."""
    min_lon, _, _, max_lat = county.bbox()
    lon0, lat0 = round(min_lon - 0.1, 2), round(max_lat + 0.1, 2)
    handle = eccodes.codes_grib_new_from_samples("regular_ll_sfc_grib2")
    try:
        for key, value in (
            ("Ni", NI),
            ("Nj", NJ),
            ("longitudeOfFirstGridPointInDegrees", lon0 % 360),
            ("latitudeOfFirstGridPointInDegrees", lat0),
            ("longitudeOfLastGridPointInDegrees", (lon0 + 0.01 * (NI - 1)) % 360),
            ("latitudeOfLastGridPointInDegrees", lat0 - 0.01 * (NJ - 1)),
            ("iDirectionIncrementInDegrees", 0.01),
            ("jDirectionIncrementInDegrees", 0.01),
            ("jScansPositively", 0),
            ("bitsPerValue", 16),
        ):
            eccodes.codes_set(handle, key, value)
        eccodes.codes_set_values(handle, values.ravel().astype(float))
        return gzip.compress(eccodes.codes_get_message(handle))
    finally:
        eccodes.codes_release(handle)


def field(peak: float, background: float = 0.0) -> np.ndarray:
    """A grid of `background` with one 10 x 20 cell block at `peak` inside the county."""
    values = np.full((NJ, NI), background)
    values[45:55, 60:80] = peak
    return values


class FakeMrms:
    """The noaa-mrms-pds boundary: a key listing and download_file from bytes in memory."""

    def __init__(self, objects: dict[str, bytes]) -> None:
        self.objects = objects
        self.downloaded: list[str] = []

    def list_objects_v2(self, *, Bucket, Prefix="", ContinuationToken=None):
        assert Bucket == mesh.BUCKET
        keys = sorted(k for k in self.objects if k.startswith(Prefix))
        return {"Contents": [{"Key": k, "Size": len(self.objects[k])} for k in keys]}

    def download_file(self, Bucket, Key, Filename, Callback=None):
        assert Bucket == mesh.BUCKET
        self.downloaded.append(Key)
        Path(Filename).write_bytes(self.objects[Key])


def mrms(day_peak: float = 30.0, hour_peak: float = 20.0) -> FakeMrms:
    return FakeMrms(
        {
            _key(DAY, "20261103-130000"): grib(field(5.0)),
            _key(DAY, "20261103-133000"): grib(field(day_peak)),
            _key(HOUR, "20261103-135600"): grib(field(1.0)),
            _key(HOUR, "20261103-135800"): grib(field(hour_peak)),
        }
    )


def answer(now: datetime, client, fetchers) -> dict:
    return json.loads(live.bundle(live.build(now, client, fetchers)))


SPC_HEADER = "Time,Size,Location,County,State,Lat,Lon,Comments\n"
EMPTY_SBW = '{"type": "FeatureCollection", "features": []}'
ODIN_GROUPED = (FIXTURES / "odin_grouped.json").read_text(encoding="utf-8")
# SPC answers with a header and no row, IEM with no feature, ODIN with the grouped fixture
QUIET = live.Fetchers(
    spc=lambda day: SPC_HEADER,
    warnings=lambda start, end: EMPTY_SBW,
    odin=lambda: ODIN_GROUPED,
)


def test_bundle_holds_four_valid_parts():
    doc = answer(NOW, mrms(), QUIET)

    assert list(doc) == ["now", "swath", "reports", "warnings"]
    for name, kind in live.KINDS.items():
        publish.validate(doc[name], kind)
    now = doc["now"]
    assert now["window"] == {"start": "2026-11-02T13:30:00Z", "end": "2026-11-03T13:30:00Z"}
    assert now["run_time"] == "2026-11-03T14:00:00Z"
    assert now["mesh"] == {
        "key": _key(DAY, "20261103-133000"),
        "valid_time": "2026-11-03T13:30:00Z",
        "max_mesh_mm": 30.0,
        "class_count": 2,
    }
    assert now["last_hour"] == {
        "key": _key(HOUR, "20261103-135800"),
        "valid_time": "2026-11-03T13:58:00Z",
        "max_mesh_mm": 20.0,
    }
    assert "files" not in now
    swath_doc = doc["swath"]
    # 30 mm reaches the 19.05 and 25.4 mm classes and stays under 31.75 mm: two classes
    assert [f["properties"]["threshold_mm"] for f in swath_doc["features"]] == [19.05, 25.4]
    # the SPC convective day that holds the window end: 2026-11-03 13:30 - 12 h
    assert swath_doc["receipt"]["storm_date"] == "2026-11-03"


def test_empty_swath():
    doc = answer(NOW, mrms(day_peak=19.0), QUIET)

    assert doc["swath"]["features"] == []
    now = doc["now"]
    assert now["mesh"]["class_count"] == 0
    assert now["mesh"]["max_mesh_mm"] == 19.0


def test_every_class_nests():
    doc = answer(NOW, mrms(day_peak=70.0), QUIET)

    features = doc["swath"]["features"]
    assert [f["properties"]["threshold_mm"] for f in features] == list(swath.SIZE_CLASSES_MM)
    assert doc["now"]["mesh"]["class_count"] == 7


def test_newest_key_previous_day():
    client = FakeMrms(
        {
            _key(DAY, "20261102-233000"): b"",
            _key(DAY, "20261102-230000"): b"",
            _key(DAY, "20261101-233000"): b"",
        }
    )
    just_after_midnight = datetime(2026, 11, 3, 0, 5, tzinfo=UTC)

    assert live.newest_key(client, mesh.PRODUCT, just_after_midnight) == _key(
        DAY, "20261102-233000"
    )


def test_rerun_identical_layers():
    first, second = answer(NOW, mrms(), QUIET), answer(NOW, mrms(), QUIET)
    assert first == second

    second = answer(datetime(2026, 11, 3, 14, 5, tzinfo=UTC), mrms(), QUIET)

    for name in ("swath", "reports", "warnings"):
        assert first[name] == second[name]
    a, b = first["now"], second["now"]
    assert a.pop("run_time") == "2026-11-03T14:00:00Z"
    assert b.pop("run_time") == "2026-11-03T14:05:00Z"
    for source in a["sources"]:
        assert source.pop("fetched_at") == "2026-11-03T14:00:00Z"
    for source in b["sources"]:
        assert source.pop("fetched_at") == "2026-11-03T14:05:00Z"
    assert a == b


def test_mesh_failure_raises():
    empty = FakeMrms({_key(DAY, "20261031-133000"): b""})
    corrupt = mrms()
    corrupt.objects[_key(DAY, "20261103-133000")] = b"not a gzip stream"

    for client in (empty, corrupt):
        with pytest.raises(RuntimeError):
            live.build(NOW, client, QUIET)


def test_valid_time_reads_the_key_stamp():
    assert live.valid_time(mesh.key_for(STORM_DATE)) == datetime(2024, 5, 29, 12, tzinfo=UTC)


@needs_raw_mesh
def test_live_swath_matches_archive():
    key = mesh.key_for(STORM_DATE)
    end = live.valid_time(key)
    storm_date = live.storm_date_of(end)
    assert storm_date == STORM_DATE

    got, max_mm = live.build_swath(RAW_12Z, storm_date)
    daily = mesh.daily_max(STORM_DATE, RAW_DIR)
    want = swath.build_swaths(daily, STORM_DATE)

    assert got["threshold_mm"].tolist() == want["threshold_mm"].tolist()
    for a, b in zip(got.geometry, want.geometry, strict=True):
        assert a.equals(b)
    # the archived 2024-05-28 swath file records 52.8 mm as its largest cell
    assert max_mm == 52.8 == round(float(daily.max()), 2)


# --- ticket 02: windowed SPC reports, HGX warnings, ODIN power, per-source status ---

START = datetime(2026, 11, 2, 13, 30, tzinfo=UTC)
YESTERDAY_CSV = SPC_HEADER + (
    "1329,100,Houston,Harris,TX,29.76,-95.37,one minute before the window\n"
    "1330,100,Houston,Harris,TX,29.76,-95.37,at the window start\n"
    "2200,175,Katy,Harris,TX,29.79,-95.82,inside\n"
    "0100,100,Dallas,Dallas,TX,32.78,-96.80,outside the 50 km buffer\n"
)
TODAY_CSV = SPC_HEADER + (
    "1330,100,Pasadena,Harris,TX,29.69,-95.21,at the window end\n"
    "1331,100,Houston,Harris,TX,29.76,-95.37,one minute after the window\n"
)
HOUSTON = [[[-95.41, 29.81], [-95.37, 29.81], [-95.37, 29.85], [-95.41, 29.85], [-95.41, 29.81]]]


def warning(eventid: int, kind: str, begin: str, end: str, geometry: dict | None = None) -> dict:
    return {
        "type": "Feature",
        "properties": {
            "phenomena": kind,
            "significance": "W",
            "event_label": f"{kind} Warning",
            "eventid": eventid,
            "utc_polygon_begin": begin,
            "utc_polygon_end": end,
            "product_id": f"202611{eventid:03d}-KHGX",
        },
        "geometry": geometry or {"type": "Polygon", "coordinates": HOUSTON},
    }


SBW = json.dumps(
    {
        "type": "FeatureCollection",
        "features": [
            warning(1, "SV", "2026-11-03T13:40:00Z", "2026-11-03T14:30:00Z"),
            warning(2, "TO", "2026-11-02T20:00:00Z", "2026-11-02T20:45:00Z"),
            warning(3, "SV", "2026-11-02T10:00:00Z", "2026-11-02T11:00:00Z"),
            warning(4, "FF", "2026-11-03T14:10:00Z", "2026-11-03T15:00:00Z"),
        ],
    }
)


def spc_of(files: dict):
    """The dated SPC files by convective day; an exception value is raised."""

    def read(day):
        body = files[day]
        if isinstance(body, Exception):
            raise body
        return body

    return read


# NOW is 2026-11-03 14:00, so the live window holds the convective days 11-02 and 11-03
D2, D1, D0 = date(2026, 11, 1), date(2026, 11, 2), date(2026, 11, 3)


def days(today: str | Exception = TODAY_CSV, yesterday: str | Exception = YESTERDAY_CSV):
    return spc_of({D0: today, D1: yesterday})


def busy(**overrides) -> live.Fetchers:
    fields = {
        "spc": days(),
        "warnings": lambda start, end: SBW,
        "odin": lambda: ODIN_GROUPED,
    }
    return live.Fetchers(**{**fields, **overrides})


def test_sources_fill_the_layers():
    asked = []

    def warnings(start, end):
        asked.append((start, end))
        return SBW

    doc = answer(NOW, mrms(), busy(warnings=warnings))

    for name, kind in live.KINDS.items():
        publish.validate(doc[name], kind)
    # IEM gets the window start and the run time
    assert asked == [(START, NOW)]
    now = doc["now"]
    assert now["reports"] == {"count": 3, "max_size_in": 1.75}
    # eventid 1 ends after the run time; 3 ends before the start, 4 begins after the run time
    assert now["warnings"] == {"count": 2, "active": 1}
    events = [f["properties"]["eventid"] for f in doc["warnings"]["features"]]
    assert events == [2, 1]
    # tests/fixtures/odin_grouped.json: 13 + 1 + 1 + 3 + 714 + 1 + 2 customers out
    assert now["power"]["customers_out"] == 735
    harris = next(c for c in now["power"]["counties"] if c["fips"] == "48201")
    # 714 of the 1 827 686 MCC customers of Harris
    assert harris == {"fips": "48201", "name": "Harris", "customers_out": 714, "share_out": 0.0004}
    liberty = next(c for c in now["power"]["counties"] if c["fips"] == "48291")
    assert liberty["customers_out"] == 0 and liberty["share_out"] == 0
    assert len(now["power"]["counties"]) == 8
    assert [(s["source"], s["ok"]) for s in now["sources"]] == [
        ("noaa-mrms-pds", True),
        ("noaa-mrms-pds", True),
        ("spc-daily", True),
        ("iem", True),
        ("odin", True),
    ]
    odin_row = now["sources"][4]
    assert odin_row["valid_time"] == "2026-11-03T14:00:00Z"


def test_window_closed_interval():
    doc = answer(NOW, mrms(), busy())

    features = doc["reports"]["features"]
    assert [(f["properties"]["time"], f["properties"]["location"]) for f in features] == [
        ("1330", "Houston"),
        ("2200", "Katy"),
        ("1330", "Pasadena"),
    ]
    assert [f["properties"]["id"] for f in features] == [0, 1, 2]


def _bad_odin() -> str:
    return json.dumps(
        {
            "total_count": 1,
            "results": [
                {"communitydescriptor": "48201", "name": "CENTERPOINT", "customers_out": -5}
            ],
        }
    )


def _null_harris() -> str:
    record = {"communitydescriptor": "48201", "name": "CENTERPOINT", "customers_out": None}
    return json.dumps({"total_count": 1, "results": [record]})


def _drop(*args):
    raise OSError("connection reset by peer")


def _long(*args):
    raise RuntimeError("x" * 500)


BAD_POINT = warning(9, "SV", "2026-11-03T13:40:00Z", "2026-11-03T14:30:00Z", {"type": "Point"})


@pytest.mark.parametrize(
    ("overrides", "failed", "text"),
    [
        (
            {"spc": days(today=TODAY_CSV + "1340,abc,Houston,Harris,TX,29.7,-95.3,x\n")},
            "spc-daily",
            "malformed row",
        ),
        (
            {"spc": days(yesterday=OSError("connection reset by peer"))},
            "spc-daily",
            "connection reset",
        ),
        (
            {
                "spc": days(
                    today="Size,Location,County,State,Lat,Lon,Comments,Time\n"
                    "100,Houston,Harris,TX,29.76,-95.37,x\n"
                )
            },
            "spc-daily",
            "malformed time",
        ),
        (
            {
                "warnings": lambda s, e: json.dumps(
                    {"type": "FeatureCollection", "features": [BAD_POINT]}
                )
            },
            "iem",
            "not a polygon",
        ),
        (
            {
                "warnings": lambda s, e: json.dumps(
                    {
                        "type": "FeatureCollection",
                        "features": [
                            warning(-1, "SV", "2026-11-03T13:40:00Z", "2026-11-03T14:30:00Z")
                        ],
                    }
                )
            },
            "iem",
            "eventid",
        ),
        (
            {
                "spc": days(
                    today=SPC_HEADER
                    + f"1330,100,Houston {swath.FORBIDDEN_WORD},Harris,TX,29.76,-95.37,x\n"
                )
            },
            "spc-daily",
            "[redacted]",
        ),
        ({"odin": _bad_odin}, "odin", "customers_out"),
        ({"odin": _long}, "odin", "xxx"),
        ({"odin": _null_harris}, "odin", "no count for county 48201"),
    ],
)
def test_optional_source_failure_keeps_others(overrides, failed, text):
    doc = answer(NOW, mrms(), busy(**overrides))

    for name, kind in live.KINDS.items():
        publish.validate(doc[name], kind)
    now = doc["now"]
    rows = {s["source"]: s for s in now["sources"]}
    assert rows[failed]["ok"] is False
    assert text in rows[failed]["message"]
    assert swath.FORBIDDEN_WORD not in rows[failed]["message"].lower()
    assert len(rows[failed]["message"]) <= 200
    assert all(s["ok"] for s in now["sources"] if s["source"] != failed)
    if failed == "spc-daily":
        assert doc["reports"]["features"] == []
        assert now["reports"] == {"count": 0, "max_size_in": None}
        assert now["warnings"]["count"] == 2
    elif failed == "iem":
        assert doc["warnings"]["features"] == []
        assert now["warnings"] == {"count": 0, "active": 0}
        assert now["reports"]["count"] == 3
    else:
        assert now["power"] is None
        assert now["reports"]["count"] == 3


def test_corrupt_last_hour_and_forbidden_word_redacted():
    client = mrms()
    client.objects[_key(HOUR, "20261103-135800")] = b"not a gzip stream"
    fetchers = busy(
        odin=lambda: (_ for _ in ()).throw(
            RuntimeError(f"bad /tmp/secret/odin.json with {swath.FORBIDDEN_WORD.upper()} CurrOwner")
        )
    )
    doc = answer(NOW, client, fetchers)

    now = doc["now"]
    assert now["last_hour"] is None
    hour_row = next(s for s in now["sources"] if s["product"] == live.HOUR_PRODUCT)
    assert hour_row["ok"] is False
    assert "hailprint-live-" not in hour_row["message"]
    assert "/tmp/" not in hour_row["message"]
    odin_row = next(s for s in now["sources"] if s["source"] == "odin")
    assert odin_row["ok"] is False
    assert "/tmp/" not in odin_row["message"]
    assert swath.FORBIDDEN_WORD not in odin_row["message"].lower()
    assert "currowner" not in odin_row["message"].lower()
    assert "[redacted]" in odin_row["message"]


def test_convective_boundary_at_exact_12z():
    run_time = datetime(2026, 11, 3, 12, 0, tzinfo=UTC)
    start = datetime(2026, 11, 2, 12, 0, tzinfo=UTC)
    client = FakeMrms(
        {
            _key(DAY, "20261103-120000"): grib(field(30.0)),
            _key(HOUR, "20261103-120000"): grib(field(20.0)),
        }
    )
    yesterday_csv = SPC_HEADER + "1200,125,Houston,Harris,TX,29.76,-95.37,at 12Z yesterday\n"
    today_csv = SPC_HEADER + "1200,150,Pasadena,Harris,TX,29.69,-95.21,at 12Z today\n"
    sbw_12z = json.dumps(
        {
            "type": "FeatureCollection",
            "features": [
                warning(1, "SV", "2026-11-02T12:00:00Z", "2026-11-02T12:45:00Z"),
                warning(2, "TO", "2026-11-03T11:45:00Z", "2026-11-03T12:15:00Z"),
            ],
        }
    )
    fetchers = busy(
        spc=spc_of({D0: today_csv, D1: yesterday_csv}),
        warnings=lambda s, e: sbw_12z,
    )

    assert live.convective_date_of(start).isoformat() == "2026-11-02"
    assert live.convective_date_of(run_time).isoformat() == "2026-11-03"
    assert live.storm_date_of(run_time).isoformat() == "2026-11-02"

    doc = answer(run_time, client, fetchers)
    now = doc["now"]
    assert now["reports"] == {"count": 2, "max_size_in": 1.5}
    assert now["warnings"] == {"count": 2, "active": 1}


def test_last_hour_s3_client_error_marks_source_failed():
    class FlakyHourMrms(FakeMrms):
        def list_objects_v2(self, *, Bucket, Prefix="", ContinuationToken=None):
            if live.HOUR_PRODUCT in Prefix:
                raise ClientError(
                    {"Error": {"Code": "SlowDown", "Message": "Reduce your request rate"}},
                    "ListObjectsV2",
                )
            return super().list_objects_v2(
                Bucket=Bucket, Prefix=Prefix, ContinuationToken=ContinuationToken
            )

    client = FlakyHourMrms({_key(DAY, "20261103-133000"): grib(field(30.0))})
    doc = answer(NOW, client, QUIET)

    now = doc["now"]
    assert now["last_hour"] is None
    hour_row = next(s for s in now["sources"] if s["product"] == live.HOUR_PRODUCT)
    assert hour_row["ok"] is False
    assert "SlowDown" in hour_row["message"]


def test_window_warnings_spans_three_convective_days_when_mesh_lags():
    start = datetime(2026, 11, 1, 11, 0, tzinfo=UTC)
    run_time = datetime(2026, 11, 3, 12, 30, tzinfo=UTC)
    sbw_late = json.dumps(
        {
            "type": "FeatureCollection",
            "features": [
                warning(1, "SV", "2026-11-03T12:05:00Z", "2026-11-03T12:45:00Z"),
            ],
        }
    )
    rows = live.window_warnings(sbw_late, start, run_time)
    assert rows["eventid"].tolist() == [1]


@pytest.mark.parametrize(
    ("end", "expected_endts"),
    [
        (datetime(2026, 11, 3, 12, 34, 0, tzinfo=UTC), "2026-11-03T12:34Z"),
        (datetime(2026, 11, 3, 12, 34, 1, tzinfo=UTC), "2026-11-03T12:35Z"),
        (datetime(2026, 11, 3, 12, 34, 0, 500, tzinfo=UTC), "2026-11-03T12:35Z"),
    ],
)
def test_sbw_rounds_end_up_to_the_next_whole_minute_when_subminute(
    monkeypatch, end: datetime, expected_endts: str
):
    urls: list[str] = []
    monkeypatch.setattr(live.net, "get", lambda url, timeout: urls.append(url) or b"{}")

    live._sbw(datetime(2026, 11, 2, 12, 34, 0, tzinfo=UTC), end)

    assert urls == [
        "https://mesonet.agron.iastate.edu/api/1/vtec/sbw_interval.geojson"
        f"?begints=2026-11-02T12:34Z&endts={expected_endts}&wfo=HGX"
    ]


def test_live_names_the_commit_of_a_deployed_build(monkeypatch):
    """US-02.1"""
    monkeypatch.delenv("VERCEL_GIT_COMMIT_SHA", raising=False)
    assert "commit" not in answer(NOW, mrms(), QUIET)["now"]

    monkeypatch.setenv("VERCEL_GIT_COMMIT_SHA", "7ef0040abcde0123456789")
    assert answer(NOW, mrms(), QUIET)["now"]["commit"] == "7ef0040abcde"


class HangingMrms(FakeMrms):
    """The bucket accepts the key listing of `product` and sends nothing until `release`."""

    def __init__(self, objects: dict[str, bytes], product: str, release: threading.Event) -> None:
        super().__init__(objects)
        self.product, self.release = product, release

    def list_objects_v2(self, *, Bucket, Prefix="", ContinuationToken=None):
        if self.product in Prefix:
            self.release.wait(20)
        return super().list_objects_v2(Bucket=Bucket, Prefix=Prefix)


def test_hanging_sources_fail_alone_and_share_one_wait(monkeypatch):
    release = threading.Event()

    def hang(*_window):
        release.wait(20)
        return ""

    monkeypatch.setattr(live, "SOURCE_WAIT_S", 2)
    client = HangingMrms(mrms().objects, live.HOUR_PRODUCT, release)
    began = time.monotonic()
    try:
        docs = live.build(NOW, client, replace(QUIET, warnings=hang, odin=hang))
        waited = time.monotonic() - began
    finally:
        release.set()

    assert waited < 5  # one wait for each of the three sources takes 6 s
    rows = docs["now"]["sources"]
    assert [(row["product"], row["message"]) for row in rows if not row["ok"]] == [
        (product, "TimeoutError: no answer in 2 s")
        for product in (
            live.HOUR_PRODUCT,
            live.sbw.METADATA["product"],
            live.odin.METADATA["product"],
        )
    ]
    assert docs["now"]["mesh"]["max_mesh_mm"] == pytest.approx(30.0)
    assert docs["now"]["last_hour"] is None
    assert docs["now"]["power"] is None


def test_a_hanging_mesh_day_file_ends_the_build(monkeypatch):
    release = threading.Event()
    monkeypatch.setattr(live, "SOURCE_WAIT_S", 0.2)
    try:
        with pytest.raises(RuntimeError, match="no answer in 0.2 s"):
            live.build(NOW, HangingMrms(mrms().objects, live.mesh.PRODUCT, release), QUIET)
        assert not release.is_set()
    finally:
        release.set()


def test_a_late_mesh_key_makes_no_folder(tmp_path):
    """The build removed its folder before the key came, so nothing can clean a new one."""
    removed = tmp_path / "removed"
    with pytest.raises(RuntimeError, match="the build is over"):
        live._newest_file(mrms(), mesh.PRODUCT, NOW, removed)

    assert not removed.exists()


def test_spc_and_odin_do_not_wait_for_the_mesh_day_file(monkeypatch):
    """A slow day file must not use up the time of a healthy source."""
    started = threading.Barrier(3, action=lambda: release.set())
    release = threading.Event()
    monkeypatch.setattr(live, "SOURCE_WAIT_S", 5)

    def spc(day):
        started.wait(5)
        return SPC_HEADER

    def outages():
        started.wait(5)
        return ODIN_GROUPED

    client = HangingMrms(mrms().objects, live.mesh.PRODUCT, release)
    fetchers = replace(QUIET, spc=spc, odin=outages)

    docs = live.build(NOW, client, fetchers)

    assert [row for row in docs["now"]["sources"] if not row["ok"]] == []


def test_the_two_mesh_files_share_no_folder():
    """Two threads that make one folder can fail the path check of `mesh.local_path`."""
    folders: list[Path] = []

    class Recorder(FakeMrms):
        def download_file(self, Bucket, Key, Filename, Callback=None):
            folders.append(Path(Filename).parent)
            super().download_file(Bucket, Key, Filename)

    live.build(NOW, Recorder(mrms().objects), QUIET)

    assert len(set(folders)) == 2


def _not_found() -> urllib.error.HTTPError:
    return urllib.error.HTTPError("https://spc.test", 404, "Not Found", EmailMessage(), None)


def test_reports_read_the_dated_file_of_each_convective_day_of_the_window():
    # at 12:02 the newest file ends at 11:58, so the window starts on the day before yesterday
    run_time = datetime(2026, 11, 3, 12, 2, tzinfo=UTC)
    client = FakeMrms({_key(DAY, "20261103-115800"): grib(field(30.0))})
    row = "1159,100,Katy,Harris,TX,29.79,-95.82,x\n"
    fetchers = busy(spc=spc_of({D2: SPC_HEADER + row, D1: SPC_HEADER, D0: _not_found()}))

    doc = answer(run_time, client, fetchers)

    assert doc["now"]["reports"] == {"count": 1, "max_size_in": 1.0}
    assert [s["file"] for s in doc["reports"]["receipt"]["sources"]] == [
        "261101_rpts_hail.csv",
        "261102_rpts_hail.csv",
    ]


@pytest.mark.parametrize(("clock", "ok"), [((14, 59), True), ((15, 0), False)])
def test_a_404_of_the_present_day_is_a_fault_from_15z(clock, ok):
    run_time = datetime(2026, 11, 3, *clock, tzinfo=UTC)

    doc = answer(run_time, mrms(), busy(spc=days(today=_not_found())))

    row = next(s for s in doc["now"]["sources"] if s["source"] == "spc-daily")
    assert row["ok"] is ok


def test_a_404_of_the_day_that_just_started_holds_no_report():
    run_time = datetime(2026, 11, 3, 12, 3, tzinfo=UTC)
    client = FakeMrms({_key(DAY, "20261103-120000"): grib(field(30.0))})
    fetchers = busy(spc=spc_of({D1: YESTERDAY_CSV, D0: _not_found()}))

    doc = answer(run_time, client, fetchers)

    row = next(s for s in doc["now"]["sources"] if s["source"] == "spc-daily")
    assert row["ok"] is True
    # 1330 and 2200 of 2026-11-02; the 0100 row is outside the buffer
    assert doc["now"]["reports"] == {"count": 3, "max_size_in": 1.75}


def test_a_404_of_a_finished_day_fails_the_reports_source():
    doc = answer(NOW, mrms(), busy(spc=days(yesterday=_not_found())))

    row = next(s for s in doc["now"]["sources"] if s["source"] == "spc-daily")
    assert row["ok"] is False
    assert "404" in row["message"]
