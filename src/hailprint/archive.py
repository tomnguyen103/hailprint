"""Archive index: one row per MESH archive day from one bucket listing."""

from datetime import date, datetime, timedelta

import pandas as pd
from botocore.exceptions import BotoCoreError, ClientError

from hailprint.mesh import BUCKET, PRODUCT, list_objects, s3_client
from hailprint.paths import DERIVED_DIR

INDEX_PATH = DERIVED_DIR / "index" / "mesh-archive.parquet"
COLUMNS = ["storm_date", "file_count", "bytes", "has_12z"]
PREFIX = f"CONUS/{PRODUCT}/"


def _parse_folder_date(folder: object) -> date | None:
    if not isinstance(folder, str) or len(folder) != 8 or not folder.isdigit():
        return None
    try:
        return datetime.strptime(folder, "%Y%m%d").date() - timedelta(days=1)
    except ValueError:
        return None


def build_index(client=None) -> pd.DataFrame:
    """Group the listing by folder date; storm_date is the folder date minus one day."""
    try:
        listing = list(list_objects(client or s3_client(), BUCKET, PREFIX))
    except (BotoCoreError, ClientError, OSError) as exc:
        raise RuntimeError(f"MESH list failed for {PREFIX}: {exc}") from exc
    objects = pd.DataFrame([(key, size) for key, _, size in listing], columns=["key", "size"])
    if objects.empty:
        raise RuntimeError(f"no objects under s3://{BUCKET}/{PREFIX}")
    objects["folder"] = objects["key"].str.split("/").str[2]
    objects["storm_date"] = [_parse_folder_date(f) for f in objects["folder"]]
    objects = objects.loc[objects["storm_date"].notna()].copy()
    if objects.empty:
        raise RuntimeError(f"no objects under s3://{BUCKET}/{PREFIX}")
    if objects["size"].isna().any():
        raise RuntimeError(f"an object under s3://{BUCKET}/{PREFIX} has no size")
    objects["is_12z"] = objects["key"].str.endswith("-120000.grib2.gz")
    grouped = objects.groupby("folder", as_index=False).agg(
        storm_date=("storm_date", "first"),
        file_count=("key", "size"),
        bytes=("size", "sum"),
        has_12z=("is_12z", "any"),
    )
    return grouped.sort_values("storm_date").reset_index(drop=True).loc[:, COLUMNS]
