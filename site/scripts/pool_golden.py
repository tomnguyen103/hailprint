"""The oracles for site/src/pool.test.ts and site/src/rescore.test.ts, from `publish.rescore`.

Run with `uv run python site/scripts/pool_golden.py`. It writes `site/data/pooled-golden.json` (the
pooled table at every whole radius, gitignored) and `site/src/fixtures/pairs-golden.json`
(committed: two published pairs files with their tables at the radii of `FIXTURE_RADII`).
"""

import json
from pathlib import Path
from typing import Any

import pandas as pd

from hailprint import files, paths, publish, score

GOLDEN_FILE = "pooled-golden.json"
FIXTURE_FILE = paths.ROOT / "site" / "src" / "fixtures" / "pairs-golden.json"
# small storm dates whose reports leave the scoring domain at different radii
FIXTURE_DATES = ("2024-03-15", "2024-03-21")
FIXTURE_RADII = (0, 5, 20)
TABLE_KEYS = [
    *score.CLASS_COLUMNS,
    *score.COUNT_COLUMNS,
    *score.METRIC_COLUMNS,
    *score.AREA_COLUMNS,
]
ROW_KEYS = [*TABLE_KEYS, "report_count"]


def _cell(value: Any) -> Any:
    if isinstance(value, str):
        return value
    if pd.isna(value):
        return None
    return float(value) if isinstance(value, float) else int(value)


def rows(table: pd.DataFrame, keys: list[str] = ROW_KEYS) -> list[dict[str, Any]]:
    """The `keys` of each row; a count stays an int, a NaN metric becomes null."""
    return [{key: _cell(record[key]) for key in keys} for record in table.to_dict("records")]


def write_fixture(storms_dir: Path) -> None:
    docs = [
        json.loads((storms_dir / day / publish.PAIRS_FILE).read_text("utf-8"))
        for day in FIXTURE_DATES
    ]
    for doc in docs:
        publish.validate(doc, "pairs")
    radii = {}
    for radius in FIXTURE_RADII:
        tables = [publish.rescore(doc, radius) for doc in docs]
        radii[str(radius)] = {
            "storms": [rows(table, TABLE_KEYS) for table in tables],
            "pooled": rows(score.pool(tables)),
        }
    text = json.dumps({"docs": docs, "radii": radii}, separators=(",", ":"), allow_nan=False)
    print(files.write_text_atomic(text + "\n", FIXTURE_FILE))


def main() -> None:
    storms_dir = paths.SITE_DATA_DIR / publish.STORMS_DIR
    docs = [
        json.loads(path.read_text("utf-8"))
        for path in sorted(storms_dir.glob(f"*/{publish.PAIRS_FILE}"))
    ]
    if not docs:
        raise SystemExit(f"no {publish.PAIRS_FILE} under {storms_dir}")
    tops = {doc["radius_km_max"] for doc in docs}
    if len(tops) != 1:
        raise SystemExit(f"mixed radius_km_max across pairs files: {sorted(tops)}")
    top = tops.pop()
    radii = {
        str(radius): rows(score.pool([publish.rescore(doc, radius) for doc in docs]))
        for radius in range(top + 1)
    }
    text = json.dumps({"radius_km_max": top, "radii": radii}, indent=1, allow_nan=False)
    out = files.write_text_atomic(text + "\n", paths.SITE_DATA_DIR / GOLDEN_FILE)
    print(f"{out}: {len(docs)} storm dates, R 0..{top}")
    write_fixture(storms_dir)


if __name__ == "__main__":
    main()
