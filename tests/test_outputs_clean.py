"""Every written output stays free of owner fields and the forbidden word."""

import json

import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from hailprint import files, odin, paths, power
from hailprint.parcels import OWNER_FIELDS
from hailprint.swath import FORBIDDEN_WORD

OUTPUT_DIRS = [paths.OUT_DIR, paths.DERIVED_DIR, paths.SITE_DATA_DIR]
SITE_SRC = paths.ROOT / "site" / "src"
SITE_FIXTURES = paths.ROOT / "site" / "e2e" / "fixtures"
LIVE_FIXTURES = paths.ROOT / "site" / "src" / "live" / "fixtures"
SITE_SUFFIXES = (".ts", ".tsx", ".css")
# Byte ceiling of each per-date impact file (spec Q13). The first real build re-checks them.
SIZE_CEILINGS = {"warnings.geojson": 400_000, "power.json": 60_000, "internet.json": 80_000}


PROVENANCE_KEYS = (b"source", b"product", b"confidence")


def output_files(dirs):
    return [p for d in dirs if d.exists() for p in sorted(d.rglob("*")) if p.is_file()]


def scan(dirs):
    """One `<path>: <hit>` row per output file that holds the forbidden word or an owner field."""
    hits = []
    for path in output_files(dirs):
        if path.suffix == ".parquet":
            cells = pq.read_table(path).to_pandas()
            schema = pq.read_schema(path)
            meta = schema.metadata or {}
            text = " ".join(
                schema.names
                + [k.decode(errors="ignore") for k in meta]
                + [v.decode(errors="ignore") for v in meta.values()]
            )
            hits += [f"{path}: {FORBIDDEN_WORD} in column {c}" for c in forbidden_cells(cells)]
        else:
            text = path.read_bytes().decode(errors="ignore")
        lowered = text.lower()
        if FORBIDDEN_WORD in lowered:
            hits.append(f"{path}: {FORBIDDEN_WORD}")
        hits += [f"{path}: {field}" for field in OWNER_FIELDS if field.lower() in lowered]
    return hits


def forbidden_cells(frame):
    """The columns of the frame with a cell that holds the forbidden word as text."""
    return [
        str(column)
        for column in frame.columns
        # a loop: `map` keeps the datetime dtype of an empty column, and `any` then raises
        if any(FORBIDDEN_WORD in str(cell).lower() for cell in frame[column])
    ]


def missing_keys(root):
    """One `(path, key)` row per Parquet under the root that lacks a provenance key."""
    return [
        (path, key)
        for path in sorted(root.rglob("*.parquet"))
        for key in PROVENANCE_KEYS
        if key not in (pq.read_schema(path).metadata or {})
    ]


def non_json_tokens(root):
    """One `(path, token)` pair per `*.*json` file with a non-JSON constant or syntax error."""
    hits = []
    for path in sorted(root.rglob("*.*json")):
        seen: list[str] = []

        def reject(token: str, found: list[str] = seen) -> None:
            if token not in found:
                found.append(token)

        try:
            json.loads(path.read_text(encoding="utf-8"), parse_constant=reject)
        except json.JSONDecodeError as exc:
            hits.append((path, f"invalid JSON: {exc.msg}"))
        else:
            hits.extend((path, token) for token in seen)
    return hits


def fixture_dirs():
    """Return committed site fixture directories that exist."""
    return [d for d in (SITE_FIXTURES, LIVE_FIXTURES) if d.exists()]


def scan_fixtures(dirs):
    """Return owner-field, forbidden-word, and non-JSON-token hits under fixture directories."""
    return scan(dirs) + [
        f"{path}: {token}" for d in dirs if d.exists() for path, token in non_json_tokens(d)
    ]


@pytest.mark.skipif(not any(d.exists() for d in OUTPUT_DIRS), reason="no outputs written yet")
def test_outputs_contain_no_owner_field_or_forbidden_word():
    assert scan(OUTPUT_DIRS) == []


@pytest.mark.skipif(not paths.SITE_DATA_DIR.exists(), reason="no published files yet")
def test_published_files_hold_no_non_json_token():
    assert non_json_tokens(paths.SITE_DATA_DIR) == []


@pytest.mark.skipif(not paths.SITE_DATA_DIR.exists(), reason="no published files yet")
def test_published_impact_files_stay_under_their_size_ceiling():
    for name, ceiling in SIZE_CEILINGS.items():
        for path in paths.SITE_DATA_DIR.rglob(name):
            assert path.stat().st_size < ceiling, path


@pytest.mark.skipif(not paths.SITE_DATA_DIR.exists(), reason="no published files yet")
def test_published_zip_counts_only_hold_houston_77xxx_or_unknown():
    bad = []
    for path in sorted(paths.SITE_DATA_DIR.rglob("zip-counts.json")):
        doc = json.loads(path.read_text(encoding="utf-8"))
        for row in doc.get("zips", []):
            z = row["zip"]
            if z != "unknown" and not (len(z) == 5 and z.startswith("77") and z.isdigit()):
                bad.append((path.name, z))
    assert bad == []


def test_site_source_holds_no_forbidden_word():
    hits = [
        path
        for path in SITE_SRC.rglob("*")
        if path.suffix in SITE_SUFFIXES
        and FORBIDDEN_WORD in path.read_text(encoding="utf-8").lower()
    ]
    assert hits == []


# the legal text of third parties, which a licence forbids to change
BASEMAP = paths.ROOT / "site" / "public" / "basemap"
LICENCES = (BASEMAP / "fonts" / "OFL.txt", BASEMAP / "sprites" / "LICENSE.md")


def test_site_shell_and_public_files_hold_no_forbidden_word():
    """US-05.6"""
    texts = [paths.ROOT / "site" / "index.html"] + [
        path
        for path in (paths.ROOT / "site" / "public").rglob("*")
        if path.is_file()
        and path.suffix not in (".pmtiles", ".png", ".ico", ".pbf")
        and path not in LICENCES
    ]
    hits = [p for p in texts if FORBIDDEN_WORD in p.read_text(encoding="utf-8").lower()]
    assert hits == []


@pytest.mark.skipif(
    not list(paths.DERIVED_DIR.rglob("*.parquet")), reason="no derived Parquet written yet"
)
def test_every_derived_parquet_carries_the_provenance_keys():
    assert missing_keys(paths.DERIVED_DIR) == []


def write_power_files(root):
    """Write one file of each power kind through `write_atomic` with its real metadata."""
    frame = pd.DataFrame({"fips": ["48201"], "customers_out": pd.array([None], dtype="Int64")})
    odin_meta = {**odin.METADATA, "utilities": json.dumps(["CENTERPOINT ENERGY"])}
    kinds = {
        "eaglei/eaglei-2025.parquet": power.METADATA,
        "odin/odin-2026-10-27.parquet": odin.METADATA,
        "power/power-2025-05-20.parquet": power.METADATA,
        "power/power-2026-10-26.parquet": odin_meta,
    }
    for name, metadata in kinds.items():
        files.write_atomic(frame, root / name, metadata)
    return root


def test_the_scan_reads_the_eaglei_odin_and_power_files(tmp_path):
    root = write_power_files(tmp_path)

    found = {p.relative_to(root).as_posix() for p in output_files([root])}

    assert found == {
        "eaglei/eaglei-2025.parquet",
        "odin/odin-2026-10-27.parquet",
        "power/power-2025-05-20.parquet",
        "power/power-2026-10-26.parquet",
    }
    assert scan([root]) == []
    assert missing_keys(root) == []


def test_the_scan_flags_the_forbidden_word_in_a_power_file_metadata(tmp_path):
    root = write_power_files(tmp_path)
    bad = root / "power" / "power-2026-10-26.parquet"
    table = pq.read_table(bad)
    note = {b"note": f"a {FORBIDDEN_WORD} count".encode()}
    pq.write_table(table.replace_schema_metadata({**table.schema.metadata, **note}), bad)

    assert scan([root]) == [f"{bad}: {FORBIDDEN_WORD}"]


def test_the_scan_flags_a_power_file_without_the_provenance_keys(tmp_path):
    root = write_power_files(tmp_path)
    bare = root / "odin" / "odin-2026-10-27.parquet"
    pq.write_table(pq.read_table(bare).replace_schema_metadata({b"source": b"odin"}), bare)

    assert missing_keys(root) == [(bare, b"product"), (bare, b"confidence")]


def test_forbidden_cells_reports_the_column_of_an_upper_case_hit():
    frame = pd.DataFrame({"note": ["fine", "Hail DAMAGE"], "count": [1, 2], "other": ["a", None]})

    assert forbidden_cells(frame) == ["note"]
    assert forbidden_cells(frame.drop(columns="note")) == []


def test_forbidden_cells_reads_an_empty_time_column():
    # a storm date with no warning writes this shape
    frame = pd.DataFrame({"polygon_begin": pd.to_datetime([], utc=True)})

    assert forbidden_cells(frame) == []


def test_the_scan_flags_the_forbidden_word_in_a_parquet_string_cell(tmp_path):
    pq.write_table(pa.table({"note": ["fine", "Hail DAMAGE"]}), tmp_path / "x.parquet")

    hits = scan([tmp_path])

    assert any("x.parquet" in hit and "column note" in hit for hit in hits)


def test_site_e2e_fixtures_contain_no_owner_field_or_forbidden_word():
    assert SITE_FIXTURES.exists()
    assert scan_fixtures(fixture_dirs()) == []


def test_site_e2e_fixtures_hold_no_non_json_token():
    assert SITE_FIXTURES.exists()
    assert [hit for d in fixture_dirs() for hit in non_json_tokens(d)] == []


def test_the_scan_flags_an_owner_field_and_forbidden_word_in_synthetic_fixtures(tmp_path):
    dirty_owner = tmp_path / "data" / "storms.json"
    dirty_owner.parent.mkdir(parents=True)
    dirty_owner.write_text(json.dumps({"note": OWNER_FIELDS[0]}), encoding="utf-8")
    dirty_word = tmp_path / "data" / "swath.geojson"
    dirty_word.write_text(json.dumps({"note": f"hail {FORBIDDEN_WORD}"}), encoding="utf-8")

    assert scan_fixtures([tmp_path]) == [
        f"{dirty_owner}: {OWNER_FIELDS[0]}",
        f"{dirty_word}: {FORBIDDEN_WORD}",
    ]


def test_non_json_tokens_flags_nan_and_infinity_and_allows_quoted_strings(tmp_path):
    bad_json = tmp_path / "storms.json"
    bad_geojson = tmp_path / "swath.geojson"
    bad_neg_inf = tmp_path / "pairs.json"
    bad_syntax = tmp_path / "broken.json"
    ok_string = tmp_path / "quoted.json"
    bad_json.write_text('{"x": NaN}', encoding="utf-8")
    bad_geojson.write_text('{"x": Infinity}', encoding="utf-8")
    bad_neg_inf.write_text('{"x": -Infinity}', encoding="utf-8")
    bad_syntax.write_text('{"x": ', encoding="utf-8")
    ok_string.write_text('{"note": "NaN and Infinity"}', encoding="utf-8")

    hits = non_json_tokens(tmp_path)
    assert (bad_json, "NaN") in hits
    assert (bad_geojson, "Infinity") in hits
    assert (bad_neg_inf, "-Infinity") in hits
    assert any(path == bad_syntax and token.startswith("invalid JSON:") for path, token in hits)
    assert all(path != ok_string for path, _ in hits)

    combined = scan_fixtures([tmp_path])
    assert f"{bad_json}: NaN" in combined
    assert all(str(ok_string) not in hit for hit in combined)


def test_the_repository_holds_no_github_workflow():
    # Actions stay disabled; scheduling runs on Vercel
    assert not (paths.ROOT / ".github" / "workflows").exists()


def test_forbidden_cells_reads_a_cell_that_is_not_text_as_text():
    frame = pd.DataFrame({"note": pd.Series([["fine"], ["Hail DAMAGE"]])})

    assert forbidden_cells(frame) == ["note"]
