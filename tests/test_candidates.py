import http.client
import io
import urllib.error
import urllib.request
import zipfile
from contextlib import contextmanager
from datetime import date, time, timedelta
from email.message import Message as EmailMessage

import pandas as pd
import pytest

from hailprint import __main__ as cli
from hailprint import archive, candidates, net, reports
from hailprint.__main__ import main
from tests.conftest import needs_wcm


@pytest.mark.parametrize(
    ("day", "clock", "want"),
    [
        (date(2024, 5, 28), time(12, 23), date(2024, 5, 28)),
        (date(2024, 5, 29), time(5, 59), date(2024, 5, 28)),
        (date(2024, 5, 29), time(6, 0), date(2024, 5, 29)),
    ],
)
def test_convective_day_shifts_cst_to_the_spc_day(day, clock, want):
    assert candidates.convective_day(day, clock) == want


def _harris_days(path):
    return candidates._harris_days_from_df(candidates._read_wcm(path))


def _wcm_last_day(path):
    return candidates._wcm_last_day_from_df(candidates._read_wcm(path))


def _wcm_csv(tmp_path, tz=None, drop_tz=False):
    rows = pd.DataFrame(
        {
            "om": [1, 2, 3, 4, 5],
            "date": ["2024-05-28", "2024-05-28", "2024-05-29", "2024-05-28", "2024-05-28"],
            "time": ["12:23:00", "13:30:00", "05:59:00", "14:00:00", "14:00:00"],
            "st": ["TX", "TX", "TX", "TX", "OK"],
            "mag": [1.0, 1.75, 1.25, 2.0, 2.5],
            "f1": [201, 0, 0, 157, 201],
            "f2": [0, 201, 0, 0, 0],
            "f3": [0, 0, 0, 0, 0],
            "f4": [0, 0, 201, 0, 0],
            "tz": [3, 3, 3, 3, 3],
            "edat": ["", "", "", "", ""],
        }
    )
    if tz is not None:
        rows["tz"] = tz
    if drop_tz:
        rows = rows.drop(columns="tz")
    path = tmp_path / "wcm.csv.zip"
    rows.to_csv(path, index=False, compression={"method": "zip", "archive_name": "wcm.csv"})
    return path


def test_harris_days_keeps_tx_rows_with_201_in_any_f_column(tmp_path):
    df = _harris_days(_wcm_csv(tmp_path))

    assert df["storm_date"].tolist() == [date(2024, 5, 28)]
    assert df["report_count"].tolist() == [3]
    assert df["max_size_in"].tolist() == [1.75]


def test_harris_days_rejects_a_harris_row_with_another_time_zone(tmp_path):
    path = _wcm_csv(tmp_path, tz=[3, 9, 3, 3, 3])

    with pytest.raises(ValueError, match="9"):
        _harris_days(path)


def test_harris_days_ignores_the_time_zone_of_a_row_outside_harris(tmp_path):
    path = _wcm_csv(tmp_path, tz=[3, 3, 3, 9, 9])

    assert _harris_days(path)["report_count"].tolist() == [3]


def test_harris_days_is_the_same_on_a_second_call(tmp_path):
    path = _wcm_csv(tmp_path)

    pd.testing.assert_frame_equal(_harris_days(path), _harris_days(path))


def test_harris_days_without_a_tz_column_names_the_column(tmp_path):
    with pytest.raises(ValueError, match="tz"):
        _harris_days(_wcm_csv(tmp_path, drop_tz=True))


def test_rank_sorts_by_count_then_size_and_drops_days_before_the_archive():
    days = pd.DataFrame(
        {
            "storm_date": [
                date(2024, 5, 28),
                date(2024, 5, 29),
                date(2019, 1, 1),
                date(2024, 6, 1),
            ],
            "report_count": [9, 1, 20, 9],
            "max_size_in": [1.75, 1.0, 3.0, 2.0],
            "report_source": ["wcm", "wcm", "wcm", "spc-daily"],
        }
    )
    index = pd.DataFrame(
        {"storm_date": [date(2020, 10, 13), date(2024, 5, 28)], "has_12z": [True, True]}
    )

    ranked = candidates.rank(days, index)

    assert list(ranked.columns) == candidates.COLUMNS
    assert ranked["storm_date"].tolist() == [date(2024, 6, 1), date(2024, 5, 28), date(2024, 5, 29)]
    assert ranked["has_12z"].tolist() == [False, True, False]
    assert ranked["report_source"].tolist() == ["spc-daily", "wcm", "wcm"]


def test_candidates_without_index_exits_1(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(archive, "INDEX_PATH", tmp_path / "missing.parquet")
    assert main(["candidates"]) == 1
    assert "hailprint index" in capsys.readouterr().err


def _fake_urlopen(body):
    @contextmanager
    def urlopen(url, timeout=None):
        yield io.BytesIO(body)

    return urlopen


def test_fetch_database_rejects_a_non_zip_body(tmp_path, monkeypatch):
    path = tmp_path / "spc" / "hail.csv.zip"
    monkeypatch.setattr(urllib.request, "urlopen", _fake_urlopen(b"not a zip"))

    with pytest.raises(RuntimeError, match="not a zip archive"):
        candidates.fetch_database(path)

    assert not path.exists()
    assert list(path.parent.glob("*.tmp")) == []


def test_fetch_database_wraps_a_url_error_and_removes_the_tmp_file(tmp_path, monkeypatch):
    path = tmp_path / "spc" / "hail.csv.zip"

    def urlopen(url, timeout=None):
        raise urllib.error.URLError("boom")

    monkeypatch.setattr(urllib.request, "urlopen", urlopen)

    with pytest.raises(RuntimeError, match="WCM download failed"):
        candidates.fetch_database(path)

    assert list(path.parent.glob("*.tmp")) == []


def test_fetch_database_wraps_a_short_read(tmp_path, monkeypatch):
    path = tmp_path / "spc" / "hail.csv.zip"

    def urlopen(url, timeout=None):
        raise http.client.IncompleteRead(b"x")

    monkeypatch.setattr(urllib.request, "urlopen", urlopen)
    monkeypatch.setattr(net.time, "sleep", lambda s: None)

    with pytest.raises(RuntimeError, match="WCM download failed"):
        candidates.fetch_database(path)

    assert list(path.parent.glob("*.tmp")) == []


@pytest.mark.parametrize("fault", ["member", "encrypted flag"])
def test_fetch_database_fetches_again_a_corrupt_cached_zip(tmp_path, monkeypatch, fault):
    good = io.BytesIO()
    with zipfile.ZipFile(good, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("wcm.csv", "".join(f"{i},{i * i}\n" for i in range(2000)))
    raw = good.getvalue()
    bad = bytearray(raw)
    if fault == "member":
        bad[200:300] = bytes(100)
    else:
        bad[raw.index(b"PK\x01\x02") + 8] |= 1  # a flag bit of the central directory
    path = tmp_path / "hail.csv.zip"
    path.write_bytes(bad)
    monkeypatch.setattr(urllib.request, "urlopen", _fake_urlopen(raw))

    assert candidates.fetch_database(path).read_bytes() == raw


@needs_wcm
def test_wcm_database_counts_for_the_oracle_days():
    df = _harris_days(candidates.WCM_PATH).set_index("storm_date")
    assert df.loc[date(2024, 5, 28), "report_count"] == 9
    assert df.loc[date(2024, 5, 29), "report_count"] == 1


# --- daily-CSV fill after the WCM end (the synthetic WCM zip ends on 2024-05-28) ---

WCM_END = date(2024, 5, 28)
SPC_HEADER = "Time,Size,Location,County,State,Lat,Lon,Comments\n"
THREE_HARRIS = SPC_HEADER + (
    "1800,100,A,Harris,TX,29.9,-95.4,x\n"
    "1810,175,B,Harris,TX,29.8,-95.3,x\n"
    "1820,150,C,Harris,TX,29.7,-95.2,x\n"
)
NOT_HARRIS = SPC_HEADER + (
    "1800,100,Hamilton,Harris,GA,32.75,-84.87,x\n1810,200,Sugar Land,Fort Bend,TX,29.62,-95.63,x\n"
)


def _index(*days):
    return pd.DataFrame({"storm_date": list(days), "has_12z": [True] * len(days)})


def _serve(monkeypatch, bodies):
    """Patch the SPC fetch; a body that is an exception is raised. Returns the call log."""
    calls = []

    def fetch(storm_date):
        calls.append(storm_date)
        body = bodies[storm_date]
        if isinstance(body, Exception):
            raise body
        return body

    monkeypatch.setattr(reports, "fetch_hail_csv", fetch)
    return calls


def _all_days(tmp_path, index, today=date(2026, 10, 26)):
    return candidates.all_days(_wcm_csv(tmp_path), index, cache_dir=tmp_path / "daily", today=today)


def test_wcm_last_day_is_the_last_convective_day_of_any_row(tmp_path):
    assert _wcm_last_day(_wcm_csv(tmp_path)) == WCM_END


def test_all_days_fills_a_day_after_the_wcm_end_from_the_daily_csv(tmp_path, monkeypatch):
    day = date(2026, 1, 5)
    _serve(monkeypatch, {WCM_END: THREE_HARRIS, day: THREE_HARRIS})

    days = _all_days(tmp_path, _index(WCM_END, day)).set_index("storm_date")

    assert days.loc[day, "report_count"] == 3
    assert days.loc[day, "max_size_in"] == 1.75
    assert days.loc[day, "report_source"] == "spc-daily"
    assert days.loc[WCM_END, "report_source"] == "wcm"
    assert days.loc[WCM_END, "report_count"] == 3


def test_all_days_fetches_only_days_after_the_last_wcm_day(tmp_path, monkeypatch):
    next_day = date(2024, 5, 29)
    calls = _serve(monkeypatch, {WCM_END: THREE_HARRIS, next_day: THREE_HARRIS})

    days = _all_days(tmp_path, _index(date(2024, 5, 27), WCM_END, next_day))

    assert sorted(calls) == [WCM_END, next_day]
    assert days["report_source"].tolist() == ["wcm", "spc-daily"]


def test_all_days_merges_wcm_end_day_with_daily_csv_taking_max_count_and_size(
    tmp_path, monkeypatch
):
    # WCM has 3 reports, max 1.75 in on WCM_END (2024-05-28).
    # Daily CSV for WCM_END has 4 reports (including early morning next calendar day), max 2.50 in.
    four_harris = THREE_HARRIS + "0800,250,D,Harris,TX,29.75,-95.25,x\n"
    _serve(monkeypatch, {WCM_END: four_harris})

    days = _all_days(tmp_path, _index(WCM_END)).set_index("storm_date")

    assert days.loc[WCM_END, "report_count"] == 4
    assert days.loc[WCM_END, "max_size_in"] == 2.50
    assert days.loc[WCM_END, "report_source"] == "spc-daily"


def test_all_days_drops_a_day_with_no_harris_tx_row(tmp_path, monkeypatch):
    day = date(2026, 1, 5)
    _serve(monkeypatch, {WCM_END: THREE_HARRIS, day: NOT_HARRIS})

    days = _all_days(tmp_path, _index(WCM_END, day))

    assert days["storm_date"].tolist() == [WCM_END]


def test_all_days_caches_an_old_day_and_refetches_a_fresh_day(tmp_path, monkeypatch):
    today = date(2026, 10, 26)
    old, fresh = date(2026, 1, 5), date(2026, 10, 24)
    calls = _serve(monkeypatch, {old: THREE_HARRIS, fresh: THREE_HARRIS})
    index = _index(old, fresh)

    _all_days(tmp_path, index, today)
    _all_days(tmp_path, index, today)

    assert sorted(calls) == [old, fresh, fresh]
    assert [f.name for f in (tmp_path / "daily").iterdir()] == ["260105.csv"]


def test_all_days_skips_a_404_day_with_one_stderr_line(tmp_path, monkeypatch, capsys):
    gone, there = date(2026, 1, 5), date(2026, 1, 6)
    not_found = urllib.error.HTTPError("u", 404, "Not Found", EmailMessage(), None)
    _serve(monkeypatch, {gone: not_found, there: THREE_HARRIS})

    days = _all_days(tmp_path, _index(gone, there))

    assert days.loc[days["report_source"] == "spc-daily", "storm_date"].tolist() == [there]
    lines = capsys.readouterr().err.splitlines()
    assert len(lines) == 1
    assert "2026-01-05" in lines[0]


def test_all_days_names_the_date_of_a_network_error_and_leaves_no_tmp_file(tmp_path, monkeypatch):
    day = date(2026, 1, 6)
    _serve(monkeypatch, {day: urllib.error.URLError("boom")})

    with pytest.raises(RuntimeError, match="2026-01-06"):
        _all_days(tmp_path, _index(day))

    assert list((tmp_path / "daily").glob("*")) == []


def test_candidates_command_writes_the_report_source_column(tmp_path, monkeypatch, capsys):
    index = _index(date(2024, 5, 28), date(2026, 1, 5))
    index_path = tmp_path / "mesh-archive.parquet"
    index.to_parquet(index_path)
    out_path = tmp_path / "candidate-days.csv"
    days = pd.DataFrame(
        {
            "storm_date": [date(2024, 5, 28), date(2026, 1, 5)],
            "report_count": [9, 3],
            "max_size_in": [1.75, 1.5],
            "report_source": ["wcm", "spc-daily"],
        }
    )
    monkeypatch.setattr(archive, "INDEX_PATH", index_path)
    monkeypatch.setattr(candidates, "CANDIDATES_PATH", out_path)
    monkeypatch.setattr(candidates, "fetch_database", lambda: tmp_path / "wcm.zip")
    monkeypatch.setattr(candidates, "all_days", lambda wcm_path, index_df: days)

    assert main(["candidates"]) == 0

    written = pd.read_csv(out_path)
    assert list(written.columns) == candidates.COLUMNS
    assert written["report_source"].tolist() == ["wcm", "spc-daily"]
    assert "spc-daily" in capsys.readouterr().out


def _missing_env(tmp_path, monkeypatch, swath_dates=(date(2024, 5, 28),)):
    """Three ranked days: two with a 12Z file, one without; a swath file per `swath_dates`."""
    index = pd.DataFrame(
        {
            "storm_date": [date(2024, 5, 28), date(2026, 1, 5), date(2024, 6, 1)],
            "has_12z": [True, True, False],
        }
    )
    index_path = tmp_path / "mesh-archive.parquet"
    index.to_parquet(index_path)
    days = pd.DataFrame(
        {
            "storm_date": [date(2024, 5, 28), date(2026, 1, 5), date(2024, 6, 1)],
            "report_count": [9, 3, 2],
            "max_size_in": [1.75, 1.5, 1.0],
            "report_source": ["wcm", "spc-daily", "wcm"],
        }
    )
    swath_dir = tmp_path / "swaths"
    swath_dir.mkdir()
    for d in swath_dates:
        (swath_dir / f"swaths-{d}.parquet").write_bytes(b"")
    out_path = tmp_path / "candidate-days.csv"
    monkeypatch.setattr(archive, "INDEX_PATH", index_path)
    monkeypatch.setattr(candidates, "CANDIDATES_PATH", out_path)
    monkeypatch.setattr(candidates, "fetch_database", lambda: tmp_path / "wcm.zip")
    monkeypatch.setattr(candidates, "all_days", lambda wcm_path, index_df: days)
    monkeypatch.setattr(cli, "DERIVED_DIR", swath_dir)
    return out_path, swath_dir


def test_candidates_missing_prints_the_one_day_without_a_swath_file(tmp_path, monkeypatch, capsys):
    out_path, _ = _missing_env(tmp_path, monkeypatch)

    assert main(["candidates", "--missing"]) == 0

    assert capsys.readouterr().out == "2026-01-05\n"
    assert list(pd.read_csv(out_path).columns) == candidates.COLUMNS


def test_candidates_missing_top_1_prints_the_newest_of_two(tmp_path, monkeypatch, capsys):
    _missing_env(tmp_path, monkeypatch, swath_dates=())

    assert main(["candidates", "--missing", "--top", "1"]) == 0

    assert capsys.readouterr().out == "2026-01-05\n"


def test_candidates_top_below_1_fails_with_the_flag_name(tmp_path, monkeypatch, capsys):
    _missing_env(tmp_path, monkeypatch)

    assert main(["candidates", "--missing", "--top", "0"]) == 1

    captured = capsys.readouterr()
    assert captured.out == ""
    assert "--top" in captured.err


def test_candidates_missing_prints_nothing_when_every_day_is_present(tmp_path, monkeypatch, capsys):
    _missing_env(tmp_path, monkeypatch, swath_dates=(date(2024, 5, 28), date(2026, 1, 5)))

    assert main(["candidates", "--missing"]) == 0

    assert capsys.readouterr().out == ""


def test_candidates_missing_omits_the_table(tmp_path, monkeypatch, capsys):
    _missing_env(tmp_path, monkeypatch)

    main(["candidates", "--missing"])

    assert "report_count" not in capsys.readouterr().out


def test_candidates_missing_without_index_exits_1(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(archive, "INDEX_PATH", tmp_path / "missing.parquet")

    assert main(["candidates", "--missing"]) == 1

    assert "hailprint index" in capsys.readouterr().err


def test_candidates_missing_is_empty_after_the_swath_file_appears(tmp_path, monkeypatch, capsys):
    _, swath_dir = _missing_env(tmp_path, monkeypatch)
    main(["candidates", "--missing"])
    (swath_dir / "swaths-2026-01-05.parquet").write_bytes(b"")
    capsys.readouterr()

    assert main(["candidates", "--missing"]) == 0

    assert capsys.readouterr().out == ""


def test_missing_days_is_newest_first(tmp_path):
    ranked = pd.DataFrame(
        {
            "storm_date": [date(2024, 5, 28), date(2026, 1, 5), date(2024, 6, 1)],
            "has_12z": [True, True, False],
        }
    )

    assert candidates.missing_days(ranked, tmp_path) == [date(2026, 1, 5), date(2024, 5, 28)]


def test_all_days_does_not_cache_a_body_that_fails_to_parse(tmp_path, monkeypatch):
    day = date(2026, 1, 5)
    _serve(monkeypatch, {day: "<html>Service Unavailable</html>"})

    with pytest.raises(RuntimeError, match="2026-01-05"):
        _all_days(tmp_path, _index(day))

    assert list((tmp_path / "daily").glob("*")) == []


def test_all_days_fetches_again_when_the_cache_file_no_longer_parses(tmp_path, monkeypatch, capsys):
    day = date(2026, 1, 5)
    cache = tmp_path / "daily"
    cache.mkdir()
    (cache / "260105.csv").write_text("", encoding="utf-8")
    calls = _serve(monkeypatch, {day: THREE_HARRIS})

    days = _all_days(tmp_path, _index(day))

    assert calls == [day]
    assert days.loc[days["report_source"] == "spc-daily", "report_count"].tolist() == [3]
    assert (cache / "260105.csv").read_text(encoding="utf-8") == THREE_HARRIS
    assert "260105.csv" in capsys.readouterr().err


def test_all_days_raises_when_every_fill_day_is_a_404(tmp_path, monkeypatch):
    days = [date(2026, 1, 5), date(2026, 1, 6)]
    not_found = urllib.error.HTTPError("u", 404, "Not Found", EmailMessage(), None)
    _serve(monkeypatch, {d: not_found for d in days})

    with pytest.raises(RuntimeError, match="any of the 2 days"):
        _all_days(tmp_path, _index(*days))


def test_all_days_leaves_out_a_mix_of_404_and_failed_days(tmp_path, monkeypatch):
    absent, broken = date(2026, 1, 5), date(2026, 1, 6)
    not_found = urllib.error.HTTPError("u", 404, "Not Found", EmailMessage(), None)
    _serve(monkeypatch, {absent: not_found, broken: RuntimeError("body over the limit")})

    days = _all_days(tmp_path, _index(absent, broken))

    assert days.attrs["skipped_days"] == [broken]


@pytest.mark.parametrize(("newest_has_a_file", "marked"), [(True, True), (False, False)])
def test_a_404_day_gets_its_marker_only_when_a_later_day_has_a_file(
    tmp_path, monkeypatch, newest_has_a_file, marked
):
    first, absent, newest = date(2026, 1, 5), date(2026, 1, 6), date(2026, 1, 7)
    not_found = urllib.error.HTTPError("u", 404, "Not Found", EmailMessage(), None)
    last = THREE_HARRIS if newest_has_a_file else not_found
    _serve(monkeypatch, {first: THREE_HARRIS, absent: not_found, newest: last})

    _all_days(tmp_path, _index(first, absent, newest), today=date(2026, 10, 26))

    assert (tmp_path / "daily" / "260106.404").exists() is marked


def test_all_days_names_the_date_when_the_cache_write_fails(tmp_path, monkeypatch):
    day = date(2026, 1, 5)
    _serve(monkeypatch, {day: THREE_HARRIS})

    def boom(text, path):
        raise OSError("disk full")

    monkeypatch.setattr(candidates.files, "write_text_atomic", boom)

    with pytest.raises(RuntimeError, match="2026-01-05"):
        _all_days(tmp_path, _index(day))


@pytest.mark.parametrize(("age", "cached"), [(3, False), (4, True)])
def test_all_days_caches_a_day_only_after_it_is_older_than_fresh_days(
    tmp_path, monkeypatch, age, cached
):
    today = date(2026, 10, 26)
    day = today - timedelta(days=age)
    _serve(monkeypatch, {day: THREE_HARRIS})

    _all_days(tmp_path, _index(day), today=today)

    assert (tmp_path / "daily" / f"{day:%y%m%d}.csv").exists() is cached


def test_all_days_names_the_date_on_a_server_error(tmp_path, monkeypatch):
    day = date(2026, 1, 5)
    boom = urllib.error.HTTPError("u", 500, "Server Error", EmailMessage(), None)
    _serve(monkeypatch, {day: boom})

    with pytest.raises(RuntimeError, match="2026-01-05"):
        _all_days(tmp_path, _index(day))

    assert list((tmp_path / "daily").glob("*")) == []


def test_all_days_fetches_again_when_the_cache_file_is_not_utf8(tmp_path, monkeypatch):
    day = date(2026, 1, 5)
    cache = tmp_path / "daily"
    cache.mkdir()
    (cache / "260105.csv").write_bytes(b"\xff\xfe\x00bad")
    calls = _serve(monkeypatch, {day: THREE_HARRIS})

    _all_days(tmp_path, _index(day))

    assert calls == [day]


def test_all_days_fetches_a_repeated_index_day_once(tmp_path, monkeypatch):
    day = date(2026, 1, 5)
    calls = _serve(monkeypatch, {day: THREE_HARRIS})

    _all_days(tmp_path, _index(day, day))

    assert calls == [day]


def test_all_days_skips_a_single_404_day_and_keeps_the_wcm_rows(tmp_path, monkeypatch):
    day = date(2026, 1, 5)
    boom = urllib.error.HTTPError("u", 404, "Not Found", EmailMessage(), None)
    _serve(monkeypatch, {day: boom})

    days = _all_days(tmp_path, _index(day))

    assert "spc-daily" not in set(days["report_source"])


def test_read_facts_types_the_filled_cells_and_gives_none_for_a_blank_one(tmp_path):
    path = tmp_path / "candidate-days.csv"
    path.write_text(
        "storm_date,report_count,max_size_in,has_12z,report_source\n"
        "2024-05-28,10,,True,wcm\n"
        "2023-06-23,13,2.75,True,spc-daily\n",
        encoding="utf-8",
    )

    facts = candidates.read_facts(path)

    assert facts == {
        "2024-05-28": {"report_count": 10, "max_size_in": None, "report_source": "wcm"},
        "2023-06-23": {"report_count": 13, "max_size_in": 2.75, "report_source": "spc-daily"},
    }
    assert type(facts["2023-06-23"]["report_count"]) is int
    assert type(facts["2023-06-23"]["max_size_in"]) is float


def test_all_days_takes_the_larger_size_when_the_smaller_count_has_it(tmp_path, monkeypatch):
    # WCM on WCM_END has 3 reports, max_size_in = 1.75.
    # Daily CSV on WCM_END has 1 report, max_size_in = 3.00.
    one_huge_harris = SPC_HEADER + "1800,300,A,Harris,TX,29.9,-95.4,x\n"
    _serve(monkeypatch, {WCM_END: one_huge_harris})

    days = _all_days(tmp_path, _index(WCM_END)).set_index("storm_date")

    assert days.loc[WCM_END, "report_count"] == 3
    assert days.loc[WCM_END, "report_source"] == "wcm"
    assert days.loc[WCM_END, "max_size_in"] == 3.00


def test_wcm_zip_rejects_oversized_uncompressed_entry(tmp_path, monkeypatch):
    path = _wcm_csv(tmp_path)
    monkeypatch.setattr(candidates, "MAX_WCM_UNCOMPRESSED_BYTES", 10)
    with pytest.raises(RuntimeError, match="zip uncompressed size exceeds 10 bytes"):
        _harris_days(path)


def test_an_oversized_cached_zip_is_refused_before_its_full_read(tmp_path, monkeypatch):
    path = _wcm_csv(tmp_path)
    raw = path.read_bytes()
    monkeypatch.setattr(candidates, "MAX_WCM_UNCOMPRESSED_BYTES", 10)
    monkeypatch.setattr(zipfile.ZipFile, "testzip", lambda self: pytest.fail("a full read"))
    monkeypatch.setattr(urllib.request, "urlopen", _fake_urlopen(raw))

    with pytest.raises(RuntimeError, match="zip uncompressed size exceeds 10 bytes"):
        candidates.fetch_database(path)


def test_wcm_chunk_selection_handles_unsorted_dates_midnight_rollovers_nulls_and_non_iso(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(candidates, "WCM_CHUNK_ROWS", 3)
    rows = pd.DataFrame(
        {
            "om": [1, 2, 3, 4, 5, 6],
            "date": [
                "2025-06-10",
                "2024-05-28",
                "2025-06-15",
                "2025-06-10",
                "2025-06-09",
                "2024-05-29",
            ],
            "time": ["05:59:00", "14:00:00", None, "06:00:00", "23:50:00", "05:59:00"],
            "st": ["OK", "TX", "OK", "OK", "OK", "TX"],
            "mag": [1.0, 1.5, 1.0, 2.0, 1.25, 2.25],
            "f1": [201, 201, 201, 1, 1, 201],
            "f2": [0, 0, 0, 0, 0, 0],
            "f3": [0, 0, 0, 0, 0, 0],
            "f4": [0, 0, 0, 0, 0, 0],
            "tz": [3, 3, 3, 3, 3, 3],
        }
    )
    iso_zip = tmp_path / "unsorted.csv.zip"
    rows.to_csv(iso_zip, index=False, compression={"method": "zip", "archive_name": "wcm.csv"})

    assert _wcm_last_day(iso_zip) == date(2025, 6, 10)
    harris = _harris_days(iso_zip)
    assert harris["storm_date"].tolist() == [date(2024, 5, 28)]
    assert harris["report_count"].tolist() == [2]
    assert harris["max_size_in"].tolist() == [2.25]

    slash_rows = rows.iloc[:2].copy()
    slash_rows["date"] = ["06/10/2025", "05/28/2024"]
    slash_zip = tmp_path / "slash.csv.zip"
    slash_rows.to_csv(
        slash_zip, index=False, compression={"method": "zip", "archive_name": "wcm.csv"}
    )
    assert _wcm_last_day(slash_zip) == date(2025, 6, 9)

    for label, bad_date, bad_time in (
        ("bad_time", "2024-05-20", "BAD_TIME"),
        ("bad_month", "2024-99-99", "12:00:00"),
        ("bad_feb30", "2024-02-30", "12:00:00"),
    ):
        corrupt = rows.iloc[:2].copy()
        corrupt["date"] = [bad_date, "2025-06-10"]
        corrupt["time"] = [bad_time, "18:00:00"]
        corrupt["st"] = ["OK", "OK"]
        corrupt_zip = tmp_path / f"{label}.csv.zip"
        corrupt.to_csv(
            corrupt_zip, index=False, compression={"method": "zip", "archive_name": "wcm.csv"}
        )
        with pytest.raises(ValueError):
            _wcm_last_day(corrupt_zip)


def test_all_days_leaves_out_a_malformed_day_and_ranks_the_others(tmp_path, monkeypatch, capsys):
    """US-01.1: one bad SPC file does not stop the ranking."""
    bad, good = date(2026, 1, 5), date(2026, 1, 6)
    _serve(monkeypatch, {bad: "not,a,hail,csv\n1,2,3,4\n", good: THREE_HARRIS})

    days = _all_days(tmp_path, _index(bad, good))

    assert good in days["storm_date"].tolist()
    assert bad not in days["storm_date"].tolist()
    assert days.attrs["skipped_days"] == [bad]
    assert "2026-01-05" in capsys.readouterr().err
    assert not (tmp_path / "daily" / "260105.404").exists()


def test_all_days_raises_when_every_day_is_malformed(tmp_path, monkeypatch):
    """US-01.2"""
    days = [date(2026, 1, 5), date(2026, 1, 6)]
    _serve(monkeypatch, {d: "not,a,hail,csv\n1,2,3,4\n" for d in days})

    with pytest.raises(RuntimeError, match="2026-01-05"):
        _all_days(tmp_path, _index(*days))


def test_candidates_command_exits_3_and_writes_the_file_when_a_day_is_left_out(
    tmp_path, monkeypatch, capsys
):
    """US-01.1"""
    out_path, _ = _missing_env(tmp_path, monkeypatch)
    days = candidates.all_days(None, None)
    days.attrs["skipped_days"] = [date(2026, 1, 9)]
    monkeypatch.setattr(candidates, "all_days", lambda wcm_path, index_df: days)

    assert main(["candidates", "--missing"]) == 3

    captured = capsys.readouterr()
    assert captured.out == "2026-01-05\n"
    assert "2026-01-09" in captured.err
    assert out_path.is_file()
    skipped_path = out_path.with_name(candidates.SKIPPED_FILE)
    assert candidates.read_skipped(skipped_path) == {"2026-01-09"}

    days.attrs["skipped_days"] = []
    assert main(["candidates", "--missing"]) == 0
    assert candidates.read_skipped(skipped_path) == set()


def test_all_days_asks_again_for_an_absent_day_only_after_recheck_days(tmp_path, monkeypatch):
    """US-04.1"""
    gone, there = date(2026, 1, 5), date(2026, 1, 6)
    asked: list[date] = []

    def fetch(day: date) -> str:
        asked.append(day)
        if day == gone:
            raise urllib.error.HTTPError("u", 404, "Not Found", EmailMessage(), None)
        return THREE_HARRIS

    monkeypatch.setattr(candidates.reports, "fetch_hail_csv", fetch)
    first = date(2026, 2, 1)

    for age in (0, 1, candidates.RECHECK_DAYS - 1):
        _all_days(tmp_path, _index(gone, there), first + timedelta(days=age))
    assert asked.count(gone) == 1

    _all_days(tmp_path, _index(gone, there), first + timedelta(days=candidates.RECHECK_DAYS))
    assert asked.count(gone) == 2


EDGE = candidates.SECOND_FETCH_DAYS.start


def _cached(tmp_path, *days: date):
    cache_dir = tmp_path / "daily"
    cache_dir.mkdir()
    for day in days:
        (cache_dir / f"{day:%y%m%d}.csv").write_text(THREE_HARRIS, encoding="utf-8")
    return cache_dir


def test_a_cached_day_is_fetched_once_more_at_30_days(tmp_path, monkeypatch, capsys):
    """P-03"""
    day = date(2026, 1, 5)
    cache_dir = _cached(tmp_path, day)
    late = THREE_HARRIS + THREE_HARRIS.splitlines()[-1] + "\n"
    calls = _serve(monkeypatch, {day: late})

    def count(age: int) -> int:
        ranked = _all_days(tmp_path, _index(day), day + timedelta(days=age))
        return ranked.set_index("storm_date").loc[day, "report_count"]

    assert (count(EDGE - 1), len(calls)) == (3, 0)
    assert (count(EDGE), len(calls)) == (4, 1)
    assert "SPC changed the daily CSV for 2026-01-05" in capsys.readouterr().err
    assert (count(EDGE), count(EDGE + 5), count(400), len(calls)) == (4, 4, 4, 1)
    assert candidates.daily_csv(day, cache_dir, day + timedelta(days=EDGE)) == late


@pytest.mark.parametrize("answer", [urllib.error.URLError("down"), "<html>busy</html>", SPC_HEADER])
def test_a_failed_second_fetch_keeps_the_cached_day_and_asks_again(tmp_path, monkeypatch, answer):
    """P-03"""
    day = date(2026, 1, 5)
    cache_dir = _cached(tmp_path, day)
    calls = _serve(monkeypatch, {day: answer})

    for _ in range(2):
        ranked = _all_days(tmp_path, _index(day), day + timedelta(days=EDGE))
        assert ranked.set_index("storm_date").loc[day, "report_count"] == 3

    assert len(calls) == 2
    assert (cache_dir / "260105.csv").read_text(encoding="utf-8") == THREE_HARRIS
    assert not (cache_dir / "260105.final").exists()


def test_a_failed_cache_write_of_a_second_fetch_does_not_stop_the_ranking(tmp_path, monkeypatch):
    """P-03"""
    day = date(2026, 1, 5)
    _cached(tmp_path, day)
    _serve(monkeypatch, {day: THREE_HARRIS})

    def refuse(*_):
        raise PermissionError(13, "Permission denied")

    monkeypatch.setattr(candidates.files, "write_text_atomic", refuse)

    ranked = _all_days(tmp_path, _index(day), day + timedelta(days=EDGE))
    assert ranked.set_index("storm_date").loc[day, "report_count"] == 3


def test_second_fetches_follow_the_required_days_one_batch_per_run(tmp_path, monkeypatch):
    """P-03"""
    today = date(2026, 3, 10)
    ages = [candidates.SECOND_FETCH_DAYS.stop, *range(EDGE, EDGE + candidates.FETCH_THREADS + 2)]
    old = [today - timedelta(days=age) for age in ages]
    fresh = today - timedelta(days=1)
    _cached(tmp_path, *old)
    calls = _serve(monkeypatch, dict.fromkeys([*old, fresh], THREE_HARRIS))

    _all_days(tmp_path, _index(*old, fresh), today)
    assert calls[0] == fresh
    assert len(calls) == 1 + candidates.FETCH_THREADS

    _all_days(tmp_path, _index(*old, fresh), today)
    assert len(calls) == 2 + candidates.FETCH_THREADS + 2
    assert old[0] not in calls


def test_a_failed_required_day_leaves_out_the_second_fetches(tmp_path, monkeypatch):
    """P-03: a slow SPC must not take the time limit twice."""
    due = date(2026, 1, 5)
    today = due + timedelta(days=EDGE)
    fresh = today - timedelta(days=1)
    _cached(tmp_path, due)
    calls = _serve(monkeypatch, {due: THREE_HARRIS, fresh: urllib.error.URLError("timed out")})

    _all_days(tmp_path, _index(due, fresh), today)
    assert calls == [fresh]


def test_all_days_never_marks_a_fresh_day_as_absent(tmp_path, monkeypatch):
    gone, there = date(2026, 1, 5), date(2026, 1, 6)
    not_found = urllib.error.HTTPError("u", 404, "Not Found", EmailMessage(), None)
    _serve(monkeypatch, {gone: not_found, there: THREE_HARRIS})

    _all_days(tmp_path, _index(gone, there), gone + timedelta(days=candidates.FRESH_DAYS))

    assert list((tmp_path / "daily").glob("*.404")) == []


def test_missing_days_puts_a_failed_date_after_the_untried_dates(tmp_path):
    """US-03.1"""
    old, new = date(2024, 5, 28), date(2026, 1, 5)
    ranked = pd.DataFrame({"storm_date": [old, new], "has_12z": [True, True]})

    assert candidates.missing_days(ranked, tmp_path) == [new, old]
    assert candidates.missing_days(ranked, tmp_path, {new.isoformat(): 1}) == [old, new]


@pytest.mark.parametrize("text", ["", "[]", '{"2026-01-05": null}', "\x00"])
def test_read_failures_is_empty_for_an_unreadable_file(tmp_path, text):
    path = tmp_path / candidates.FAILURES_FILE
    path.write_text(text, encoding="utf-8")

    assert candidates.read_failures(path) == {}
    assert candidates.read_failures(tmp_path / "absent.json") == {}


@pytest.mark.parametrize("text", ["{not json", '{"2026-01-09": 1}', "[1]", '["2026-13-01"]'])
def test_a_bad_skipped_days_file_gives_no_day_and_one_line_that_names_it(tmp_path, capsys, text):
    path = tmp_path / candidates.SKIPPED_FILE
    path.write_text(text, encoding="utf-8")

    assert candidates.read_skipped(path) == set()

    [line] = capsys.readouterr().err.splitlines()
    assert str(path) in line


def test_fetch_database_replaces_a_cut_cached_zip(tmp_path, monkeypatch):
    whole = _wcm_csv(tmp_path).read_bytes()
    path = tmp_path / "cache.zip"
    path.write_bytes(whole[: len(whole) // 2])
    monkeypatch.setattr(urllib.request, "urlopen", _fake_urlopen(whole))

    assert candidates.fetch_database(path).read_bytes() == whole


def test_all_days_takes_the_larger_size_on_the_wcm_end_day(tmp_path, monkeypatch):
    # the WCM has 3 reports up to 1.75 in on its end day; the daily CSV has 4 reports of 1.00 in
    small = SPC_HEADER + "".join(f"180{i},100,A,Harris,TX,29.9,-95.4,x\n" for i in range(4))
    _serve(monkeypatch, {WCM_END: small})

    days = _all_days(tmp_path, _index(WCM_END)).set_index("storm_date")

    assert days.loc[WCM_END, "report_count"] == 4
    assert days.loc[WCM_END, "max_size_in"] == 1.75


@pytest.mark.parametrize("mag", [-9.0, 99.0, None])
def test_harris_days_rejects_a_size_out_of_range(mag):
    rows = pd.DataFrame(
        {
            "date": ["2024-05-28"],
            "time": ["12:00:00"],
            "tz": [3],
            "st": ["TX"],
            "mag": [mag],
            "f1": [201],
            "f2": [0],
            "f3": [0],
            "f4": [0],
        }
    ).astype({"mag": float})

    with pytest.raises(ValueError, match="size out of range"):
        candidates._harris_days_from_df(rows)


def test_a_blank_has_12z_is_not_a_12z_file(tmp_path):
    path = tmp_path / "candidate-days.csv"
    path.write_text("storm_date,has_12z\n2024-05-27,True\n2024-05-28,\n", encoding="utf-8")
    ranked = pd.read_csv(path)
    ranked["storm_date"] = ranked["storm_date"].map(date.fromisoformat)

    assert candidates.missing_days(ranked, tmp_path) == [date(2024, 5, 27)]
