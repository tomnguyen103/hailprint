"""MESH download, GRIB2 decode, and the daily max for one storm date."""

import gzip
import re
import zlib
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from pathlib import Path
from typing import Any, cast

import boto3
import eccodes
import numpy as np
import xarray as xr
from botocore import UNSIGNED
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

from hailprint.county import bbox

BUCKET = "noaa-mrms-pds"
PRODUCT = "MESH_Max_1440min_00.50"
UNITS_SOURCE = "NSSL MRMS GRIB2 table; the GRIB2 file carries no unit string"
MAX_DECODE_BYTES = 64 * 1024 * 1024
MAX_GRID_DIM = 20_000
MAX_GRID_CELLS = 50_000_000
MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024  # the largest stored daily file is 1.4 MB
MAX_MESH_MM = 300
NO_COVERAGE = -3
_MAX_FAIL_KEYS = 5
_MAX_DETAIL_CHARS = 160


def key_for(storm_date: date) -> str:
    """Key of the one file that holds the storm date.

    The 1440-minute product stamped T is the max over [T-24h, T]. The file stamped
    D+1 12:00 UTC therefore equals the SPC convective day D (12Z to 12Z).
    """
    d = storm_date + timedelta(days=1)
    return f"CONUS/{PRODUCT}/{d:%Y%m%d}/MRMS_{PRODUCT}_{d:%Y%m%d}-120000.grib2.gz"


def local_path(key: str, raw_dir: Path) -> Path:
    """raw_dir / <folder date> / <file name>."""
    parts = key.split("/")
    if len(parts) != 4 or not re.fullmatch(r"\d{8}", parts[2]):
        raise ValueError(f"unsafe MESH key: {key!r}")
    filename = parts[3]
    # a colon makes a Windows drive prefix
    if not filename or "\\" in filename or ":" in filename or ".." in filename:
        raise ValueError(f"unsafe MESH key: {key!r}")
    base = Path(raw_dir)
    dest = base / parts[2] / filename
    if not dest.resolve().is_relative_to(base.resolve()):
        raise ValueError(f"unsafe MESH key: {key!r}")
    return dest


def s3_client():
    config = Config(signature_version=UNSIGNED, retries={"mode": "standard", "max_attempts": 5})
    return boto3.client("s3", region_name="us-east-1", config=config)


_SINGLE_PART_ETAG_RE = re.compile(r"^[0-9a-f]{32}$")


def list_objects(
    client: Any, bucket: str, prefix: str
) -> Iterator[tuple[str, str | None, int | None]]:
    """Yield (key, single-part MD5 ETag or None, size) for every object under a prefix."""
    token: str | None = None
    seen_tokens: set[str] = set()
    while True:
        kwargs: dict[str, Any] = {"Bucket": bucket, "Prefix": prefix}
        if token is not None:
            kwargs["ContinuationToken"] = token
        resp = client.list_objects_v2(**kwargs)
        for obj in resp.get("Contents", []) or []:
            key = obj.get("Key", "")
            if key and not key.endswith("/"):
                raw_size = obj.get("Size")
                size = (
                    raw_size
                    if isinstance(raw_size, int) and not isinstance(raw_size, bool)
                    else None
                )
                raw_etag = obj.get("ETag")
                etag = raw_etag.strip('"').lower() if isinstance(raw_etag, str) else None
                valid_etag = etag if etag and _SINGLE_PART_ETAG_RE.fullmatch(etag) else None
                yield (key, valid_etag, size)
        if not resp.get("IsTruncated"):
            break
        token = resp.get("NextContinuationToken")
        if not isinstance(token, str) or not token:
            # a partial listing reads as removed objects
            raise RuntimeError(
                f"truncated S3 listing of {bucket}/{prefix} with no continuation token"
            )
        if token in seen_tokens:
            raise RuntimeError("cyclic S3 continuation token")
        seen_tokens.add(token)


def list_keys(client, product: str, day: date) -> list[str]:
    """Every key under CONUS/<product>/<YYYYMMDD>/ in the MRMS bucket."""
    prefix = f"CONUS/{product}/{day:%Y%m%d}/"
    try:
        return [key for key, _, _ in list_objects(client, BUCKET, prefix)]
    except (BotoCoreError, ClientError, OSError) as exc:
        raise RuntimeError(f"MESH list failed for {prefix}: {exc}") from exc


def _download(client: Any, key: str, path: Path) -> None:
    """One transfer; boto3 drops its partial file when the progress callback raises."""
    counts: list[int] = []  # a retried part reports a negative count

    def limit(count: int) -> None:
        counts.append(count)
        if sum(counts) > MAX_DOWNLOAD_BYTES:
            raise RuntimeError(f"MESH object exceeds {MAX_DOWNLOAD_BYTES} bytes")

    client.download_file(BUCKET, key, str(path), Callback=limit)


def download_many(keys: list[str], raw_dir: Path, client=None, workers: int = 8) -> list[Path]:
    """Fetch every key into raw_dir in a bounded pool; skip files present by name.

    Raise RuntimeError on failures; name the failed count, up to _MAX_FAIL_KEYS
    failed keys, and the first root cause.
    """
    paths = [local_path(k, raw_dir) for k in keys]
    # a dict: a repeated key downloads once
    todo = {k: p for k, p in zip(keys, paths, strict=True) if not p.exists()}
    if not todo:
        return paths
    client = client or s3_client()
    for p in todo.values():
        p.parent.mkdir(parents=True, exist_ok=True)
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {k: pool.submit(_download, client, k, p) for k, p in todo.items()}
    failures = [(k, exc) for k, f in futures.items() if (exc := f.exception()) is not None]
    if failures:
        first_exc = failures[0][1]
        shown = ", ".join(k for k, _ in failures[:_MAX_FAIL_KEYS])
        extra = (
            f", +{len(failures) - _MAX_FAIL_KEYS} more" if len(failures) > _MAX_FAIL_KEYS else ""
        )
        detail = str(first_exc)
        if len(detail) > _MAX_DETAIL_CHARS:
            detail = f"{detail[: _MAX_DETAIL_CHARS - 3]}..."
        cause = f"{type(first_exc).__name__}: {detail}" if detail else type(first_exc).__name__
        raise RuntimeError(
            f"missing MESH file(s) ({len(failures)} failed): {shown}{extra} ({cause})"
        ) from first_exc
    return paths


def fetch_12z(storm_date: date, raw_dir: Path, client=None) -> Path:
    """Download the 12Z file for one storm date if absent and return its local path."""
    return download_many([key_for(storm_date)], raw_dir, client=client)[0]


def mask_sentinels(da: xr.DataArray) -> xr.DataArray:
    """Replace every sentinel (-3 no coverage, -1 no data) with NaN."""
    return da.where(da >= 0)


def decode(path: Path, max_bytes: int = MAX_DECODE_BYTES) -> xr.DataArray:
    """Read one MESH file: mask sentinels, shift longitude to -180..180, crop to the Harris bbox.

    ValueError for a cropped cell with no radar coverage or above MAX_MESH_MM.
    """
    path = Path(path)
    opener = gzip.open if path.suffix == ".gz" else open
    # eccodes keys, not cfgrib.open_dataset: cfgrib spends 7 s per file on the
    # 24.5 M-point coordinate build and eccodes reads the grid in 0.2 s
    try:
        with opener(path, "rb") as fh:
            raw = fh.read(max_bytes + 1)
    except (OSError, EOFError, zlib.error) as err:
        raise RuntimeError(f"not a gzip stream: {path}") from err
    if len(raw) > max_bytes:
        raise RuntimeError(f"MESH file {path.name} exceeds {max_bytes} bytes")
    codes_err = getattr(eccodes, "CodesInternalError", Exception)
    try:
        handle = eccodes.codes_new_from_message(raw)
    except codes_err as exc:
        raise RuntimeError(f"bad GRIB2 message in {path}: {exc}") from exc
    del raw
    try:
        # eccodes has no precise return types; these keys hold numbers in a MESH GRIB2 file
        ni = cast(int, eccodes.codes_get(handle, "Ni"))
        nj = cast(int, eccodes.codes_get(handle, "Nj"))
        if ni <= 0 or nj <= 0 or ni > MAX_GRID_DIM or nj > MAX_GRID_DIM or ni * nj > MAX_GRID_CELLS:
            raise RuntimeError(f"grid dimensions out of bounds: {ni}x{nj} in {path}")
        lon0 = cast(float, eccodes.codes_get(handle, "longitudeOfFirstGridPointInDegrees"))
        lat0 = cast(float, eccodes.codes_get(handle, "latitudeOfFirstGridPointInDegrees"))
        dlon = cast(float, eccodes.codes_get(handle, "iDirectionIncrementInDegrees"))
        dlat = cast(float, eccodes.codes_get(handle, "jDirectionIncrementInDegrees"))
        if eccodes.codes_get(handle, "jScansPositively"):
            raise ValueError(f"{path.name}: expected latitude descending")
        # a bitmap hides cells; values would hold fill numbers instead of sizes
        if eccodes.codes_get(handle, "bitmapPresent"):
            raise ValueError(f"{path.name}: bitmapPresent is 1, expected 0")
        try:
            values = eccodes.codes_get_values(handle).reshape(nj, ni)
        except ValueError as exc:
            raise RuntimeError(f"bad GRIB2 message in {path}: {exc}") from exc
    except codes_err as exc:
        raise RuntimeError(f"bad GRIB2 message in {path}: {exc}") from exc
    finally:
        eccodes.codes_release(handle)
    lon = ((lon0 + dlon * np.arange(ni) + 180) % 360) - 180
    lat = lat0 - dlat * np.arange(nj)
    min_lon, min_lat, max_lon, max_lat = bbox()
    # slice the numpy array to the Harris bbox before the DataArray build
    lat_keep = (lat >= min_lat) & (lat <= max_lat)
    lon_keep = (lon >= min_lon) & (lon <= max_lon)
    # one row or column gives no cell size, and no cell gives a swath that reads as "no hail"
    if lat_keep.sum() < 2 or lon_keep.sum() < 2:
        raise RuntimeError(f"no MESH grid over the Harris bbox in {path}")
    lon_cropped = lon[lon_keep]
    lon_order = np.argsort(lon_cropped, kind="stable")
    cropped = values[lat_keep][:, lon_keep][:, lon_order].astype(np.float32)
    del values
    # a masked no-coverage cell would read as "no hail"
    if uncovered := int((cropped == NO_COVERAGE).sum()):
        raise ValueError(f"{path.name}: {uncovered} cell(s) with no radar coverage")
    if (cropped > MAX_MESH_MM).any():
        raise ValueError(f"{path.name}: MESH cell above {MAX_MESH_MM} mm")
    da = xr.DataArray(
        cropped,
        dims=("latitude", "longitude"),
        coords={"latitude": lat[lat_keep], "longitude": lon_cropped[lon_order]},
    )
    da = mask_sentinels(da)
    da.attrs.update(units="mm", units_source=UNITS_SOURCE, product=product_of(path))
    return da


def product_of(path: Path) -> str:
    """The product in an MRMS file name; the daily product for a name without one."""
    found = re.match(r"MRMS_(MESH_Max_\d+min_[\d.]+)_\d{8}-", path.name)
    return found[1] if found else PRODUCT


def daily_max(storm_date: date, raw_dir: Path) -> xr.DataArray:
    """Decode the one 12Z file for the storm date; the exact name skips boto3 partial files."""
    path = local_path(key_for(storm_date), raw_dir)
    if not path.exists():
        raise FileNotFoundError(f"no MESH file at {path}")
    try:
        da = decode(path)
    except RuntimeError:
        path.unlink(missing_ok=True)
        fetch_12z(storm_date, raw_dir)
        da = decode(path)
    da.attrs["file_count"] = 1
    return da
