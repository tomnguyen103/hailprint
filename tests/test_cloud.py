import hashlib
import importlib
import json
import os
import pkgutil
import re
import threading
import time
import urllib.request
from datetime import UTC, date, datetime
from io import BytesIO
from pathlib import Path

import pandas as pd
import pytest

import hailprint
from hailprint import __main__ as cli
from hailprint import archive, cloud, mesh, net, paths, publish_run
from tests.test_live import FIXTURES, FakeMrms, field, grib


class FakeS3:
    def __init__(self, initial: dict[tuple[str, str], bytes] | None = None) -> None:
        self.objects: dict[tuple[str, str], bytes] = dict(initial or {})
        self.puts: list[tuple[str, str, dict[str, str]]] = []
        self.deletes: list[tuple[str, str]] = []
        self.events: list[tuple[str, str, str]] = []

    def list_objects_v2(
        self,
        *,
        Bucket: str,
        Prefix: str = "",
        ContinuationToken: str | None = None,
    ) -> dict:
        keys = sorted(k for (b, k) in self.objects if b == Bucket and k.startswith(Prefix))
        start = int(ContinuationToken) if ContinuationToken is not None else 0
        page = keys[start : start + 2]
        out: dict = {"Contents": [{"Key": k} for k in page]}
        if start + 2 < len(keys):
            out["IsTruncated"] = True
            out["NextContinuationToken"] = str(start + 2)
        else:
            out["IsTruncated"] = False
        return out

    def get_object(self, *, Bucket: str, Key: str) -> dict:
        body = self.objects[(Bucket, Key)]
        return {"Body": BytesIO(body)}

    def put_object(self, *, Bucket: str, Key: str, Body: bytes, **extra: str) -> None:
        self.objects[(Bucket, Key)] = Body
        self.puts.append((Bucket, Key, extra))
        self.events.append(("put", Bucket, Key))

    def delete_object(self, *, Bucket: str, Key: str) -> None:
        self.objects.pop((Bucket, Key), None)
        self.deletes.append((Bucket, Key))
        self.events.append(("delete", Bucket, Key))


VALID_ENV = {
    "SUPABASE_S3_ENDPOINT": "https://example.supabase.co/storage/v1/s3",
    "SUPABASE_S3_REGION": "us-east-1",
    "SUPABASE_S3_ACCESS_KEY_ID": "ak_test_id",
    "SUPABASE_S3_SECRET_ACCESS_KEY": "sk_super_secret_value",
    "HAILPRINT_STATE_BUCKET": "hailprint-state",
    "HAILPRINT_PUBLIC_BUCKET": "hailprint-public",
}


def test_config_from_env_reads_all_six_variables():
    cfg = cloud.Config.from_env(VALID_ENV)

    assert cfg.endpoint == "https://example.supabase.co/storage/v1/s3"
    assert cfg.region == "us-east-1"
    assert cfg.access_key_id == "ak_test_id"
    assert cfg.secret_access_key == "sk_super_secret_value"
    assert cfg.state_bucket == "hailprint-state"
    assert cfg.public_bucket == "hailprint-public"


def test_config_from_env_rejects_missing_vars_without_leaking_values():
    env = dict(VALID_ENV)
    del env["SUPABASE_S3_SECRET_ACCESS_KEY"]
    env["HAILPRINT_PUBLIC_BUCKET"] = ""

    with pytest.raises(ValueError) as exc_info:
        cloud.Config.from_env(env)

    msg = str(exc_info.value)
    assert "SUPABASE_S3_SECRET_ACCESS_KEY" in msg
    assert "HAILPRINT_PUBLIC_BUCKET" in msg
    assert "sk_super_secret_value" not in msg
    assert "ak_test_id" not in msg


def test_sync_down_and_sync_up_skip_unchanged_and_order_public_uploads(tmp_path: Path):
    s3 = FakeS3(
        {
            ("hailprint-state", "raw/spc/1955-2025_hail.csv.zip"): b"wcm-bytes",
            ("hailprint-state", "derived/index/candidate-days.csv"): b"storm_date\n2024-05-28\n",
            ("hailprint-public", "storms/2024-05-28/swath.geojson"): b'{"old":1}',
            ("hailprint-public", "storms.json"): b'{"storms":["2024-05-28"]}',
        }
    )
    data_dir = tmp_path / "data"
    site_dir = tmp_path / "site" / "data"

    state = cloud.sync_down(s3, "hailprint-state", ("raw/spc/", "derived/"), data_dir)
    pub_state = cloud.sync_down(s3, "hailprint-public", ("",), site_dir)

    assert (data_dir / "raw" / "spc" / "1955-2025_hail.csv.zip").read_bytes() == b"wcm-bytes"
    assert (
        state.digests[("hailprint-state", "raw/spc/1955-2025_hail.csv.zip")]
        == hashlib.sha256(b"wcm-bytes").hexdigest()
    )

    # Mutate candidate-days.csv; keep wcm-bytes unchanged
    (data_dir / "derived" / "index" / "candidate-days.csv").write_bytes(
        b"storm_date\n2024-05-28\n2025-05-01\n"
    )
    uploaded_state = cloud.sync_up(s3, "hailprint-state", ("raw/spc/", "derived/"), data_dir, state)
    assert uploaded_state == ["derived/index/candidate-days.csv"]

    # Add a new storm date and update root index files in site/data
    new_storm_dir = site_dir / "storms" / "2025-05-01"
    new_storm_dir.mkdir(parents=True, exist_ok=True)
    (new_storm_dir / "swath.geojson").write_bytes(b'{"type":"FeatureCollection"}')
    (new_storm_dir / "pairs.json").write_bytes(b'{"pairs":[]}')
    (site_dir / "storms.json").write_bytes(b'{"storms":["2025-05-01","2024-05-28"]}')
    (site_dir / "pipeline.json").write_bytes(b'{"runs":[]}')

    s3.puts.clear()
    uploaded_pub = cloud.sync_up(s3, "hailprint-public", ("",), site_dir, pub_state, public=True)

    assert uploaded_pub == [
        "storms/2025-05-01/pairs.json",
        "storms/2025-05-01/swath.geojson",
        "pipeline.json",
        "storms.json",
    ]
    put_meta = {key: extra for (_, key, extra) in s3.puts}
    assert put_meta["storms/2025-05-01/swath.geojson"] == {
        "CacheControl": "max-age=60",
        "ContentType": "application/geo+json",
    }
    assert put_meta["storms.json"] == {
        "CacheControl": "max-age=60",
        "ContentType": "application/json",
    }


def test_sync_down_and_sync_up_on_empty_or_clean_tree_perform_zero_puts(tmp_path: Path):
    s3 = FakeS3()
    data_dir = tmp_path / "data"

    state = cloud.sync_down(s3, "hailprint-state", ("raw/spc/", "derived/"), data_dir)
    assert state.digests == {}

    uploaded = cloud.sync_up(s3, "hailprint-state", ("raw/spc/", "derived/"), data_dir, state)
    assert uploaded == []
    assert s3.puts == []


def test_sync_down_rejects_unsafe_keys(tmp_path: Path):
    for bad_key in ("../escape.txt", "/abs/path.txt", "C:/win/escape.txt", "a\\b.txt"):
        s3 = FakeS3({("hailprint-state", bad_key): b"bad"})
        with pytest.raises(ValueError, match="unsafe S3 key"):
            cloud.sync_down(s3, "hailprint-state", ("",), tmp_path / "data")


def test_sync_up_excludes_odin_prefix_on_state_upload(tmp_path: Path):
    s3 = FakeS3()
    data_dir = tmp_path / "data"
    state = cloud.sync_down(s3, "hailprint-state", ("raw/spc/", "derived/"), data_dir)

    (data_dir / "derived" / "odin").mkdir(parents=True)
    (data_dir / "derived" / "odin" / "odin-2026-10-29.parquet").write_bytes(b"odin")
    (data_dir / "derived" / "scores.parquet").write_bytes(b"scores")

    uploaded = cloud.sync_up(
        s3,
        "hailprint-state",
        ("raw/spc/", "derived/"),
        data_dir,
        state,
        exclude_prefixes=("derived/odin/",),
    )

    assert uploaded == ["derived/scores.parquet"]
    assert ("hailprint-state", "derived/odin/odin-2026-10-29.parquet") not in s3.objects


def test_sync_up_mirror_deletes_stale_public_objects_after_index_upload(tmp_path: Path):
    s3 = FakeS3(
        {
            ("hailprint-public", "storms/2024-05-28/swath.geojson"): b'{"swath":1}',
            ("hailprint-public", "storms/2024-05-28/internet.json"): b'{"internet":1}',
            ("hailprint-public", "storms.json"): b'{"old":true}',
        }
    )
    site_dir = tmp_path / "site" / "data"
    pub_state = cloud.sync_down(s3, "hailprint-public", ("",), site_dir)

    # Simulate publish removing stale internet.json and updating storms.json + swath.geojson
    (site_dir / "storms" / "2024-05-28" / "internet.json").unlink()
    (site_dir / "storms" / "2024-05-28" / "swath.geojson").write_bytes(b'{"swath":2}')
    (site_dir / "storms.json").write_bytes(b'{"old":false}')

    s3.events.clear()
    cloud.sync_up(s3, "hailprint-public", ("",), site_dir, pub_state, public=True, mirror=True)

    assert s3.events == [
        ("put", "hailprint-public", "storms/2024-05-28/swath.geojson"),
        ("put", "hailprint-public", "storms.json"),
        ("delete", "hailprint-public", "storms/2024-05-28/internet.json"),
    ]
    assert ("hailprint-public", "storms/2024-05-28/internet.json") not in s3.objects


def test_parse_max_ingest_accepts_default_and_positive_integers_and_rejects_bad_values():
    assert cloud.parse_max_ingest({}) == 5
    assert cloud.parse_max_ingest({"MAX_INGEST": "1"}) == 1
    assert cloud.parse_max_ingest({"MAX_INGEST": "12"}) == 12

    for bad in ("0", "-2", "abc", "", "5;rm"):
        with pytest.raises(ValueError) as exc_info:
            cloud.parse_max_ingest({"MAX_INGEST": bad})
        assert str(exc_info.value) == "MAX_INGEST must be a whole number from 1"
        if bad:
            assert bad not in str(exc_info.value)


def test_nightly_runs_pipeline_in_order_and_skips_parcels_without_gdb(tmp_path: Path):
    calls: list[list[str]] = []

    def fake_cli(argv: list[str]) -> int:
        calls.append(list(argv))
        if argv[:2] == ["candidates", "--missing"]:
            cand_dir = tmp_path / "data" / "derived" / "index"
            cand_dir.mkdir(parents=True, exist_ok=True)
            (cand_dir / "candidate-days.csv").write_text(
                "storm_date,report_count,max_size_in,has_12z,report_source\n"
                "2025-05-01,10,2.0,True,wcm\n"
                "2024-05-28,9,2.0,True,wcm\n",
                encoding="utf-8",
            )
        return 0

    rc = cloud.nightly(fake_cli, tmp_path, env={"MAX_INGEST": "2"})

    assert rc == 0
    assert calls == [
        ["index"],
        ["candidates", "--missing", "--top", "2"],
        ["ingest", "2025-05-01"],
        ["ingest", "2024-05-28"],
        ["score"],
        ["warnings", "--missing"],
        ["power", "--missing"],
        ["internet", "--missing"],
        ["publish"],
    ]


def test_nightly_keeps_network_time_for_publish(tmp_path: Path):
    """publish reads the SPC file of each new storm date again."""
    left: dict[str, float] = {}
    steps = _candidate_cli(tmp_path, failing=set())

    def fake_cli(argv: list[str]) -> int:
        left[argv[0]] = net._deadline - time.monotonic()
        return steps(argv)

    with net.time_limit(0):
        assert cloud.nightly(fake_cli, tmp_path, env={}) == 0

    assert left["internet"] <= 0
    assert 0 < left["publish"] <= cloud.PUBLISH_NET_S
    with net.time_limit(150):
        assert cloud.nightly(fake_cli, tmp_path, env={}) == 0
    assert left["publish"] > cloud.PUBLISH_NET_S  # a normal run keeps all its time

    # sync, CPU, and upload need the rest of the 300 s of the function
    assert cloud.NET_LIMIT_S + cloud.PUBLISH_NET_S <= 220


def test_nightly_runs_parcels_when_gdb_present_and_passes_with_internet(tmp_path: Path):
    (tmp_path / "data" / "raw" / "hcad" / "extracted" / "Parcels.gdb").mkdir(parents=True)
    calls: list[list[str]] = []

    def fake_cli(argv: list[str]) -> int:
        calls.append(list(argv))
        if argv[:2] == ["candidates", "--missing"]:
            cand_dir = tmp_path / "data" / "derived" / "index"
            cand_dir.mkdir(parents=True, exist_ok=True)
            (cand_dir / "candidate-days.csv").write_text(
                "storm_date,report_count,max_size_in,has_12z,report_source\n"
                "2025-05-01,10,2.0,True,wcm\n",
                encoding="utf-8",
            )
        return 0

    rc = cloud.nightly(fake_cli, tmp_path, env={"MAX_INGEST": "1", "PUBLISH_INTERNET": "1"})

    assert rc == 0
    assert calls == [
        ["index"],
        ["candidates", "--missing", "--top", "1"],
        ["ingest", "2025-05-01"],
        ["parcels", "2025-05-01"],
        ["score"],
        ["warnings", "--missing"],
        ["power", "--missing"],
        ["internet", "--missing"],
        ["publish", "--with-internet"],
    ]


def test_nightly_continues_when_one_ingest_or_addon_layer_fails(tmp_path: Path, capsys):
    calls: list[list[str]] = []

    def fake_cli(argv: list[str]) -> int:
        calls.append(list(argv))
        if argv[:2] == ["candidates", "--missing"]:
            cand_dir = tmp_path / "data" / "derived" / "index"
            cand_dir.mkdir(parents=True, exist_ok=True)
            (cand_dir / "candidate-days.csv").write_text(
                "storm_date,report_count,max_size_in,has_12z,report_source\n"
                "2025-05-02,10,2.0,True,wcm\n"
                "2025-05-01,9,2.0,True,wcm\n",
                encoding="utf-8",
            )
            return 0
        if argv == ["ingest", "2025-05-02"]:
            return 1
        if argv[0] in ("warnings", "power", "internet"):
            return 1
        return 0

    rc = cloud.nightly(fake_cli, tmp_path, env={})
    err = capsys.readouterr().err

    assert rc == 3
    assert ["ingest", "2025-05-01"] in calls
    assert ["publish"] in calls
    assert "ingest 2025-05-02 failed; skipped" in err
    assert "warnings failed; publish goes on" in err
    assert "power failed; publish goes on" in err
    assert "internet failed; publish goes on" in err


def test_backfill_fetches_only_missing_eaglei_years_and_publishes(tmp_path: Path):
    eaglei_dir = tmp_path / "data" / "derived" / "eaglei"
    eaglei_dir.mkdir(parents=True)
    (eaglei_dir / "eaglei-2023.parquet").write_bytes(b"2023")
    calls: list[list[str]] = []

    def fake_cli(argv: list[str]) -> int:
        calls.append(list(argv))
        return 0

    rc = cloud.backfill(fake_cli, tmp_path, env={"PUBLISH_INTERNET": "1"})

    assert rc == 0
    assert calls == [
        ["warnings", "--missing"],
        ["eaglei", "2020", "2021", "2022", "2024", "2025"],
        ["power", "--missing"],
        ["internet", "--missing"],
        ["publish", "--with-internet"],
    ]


def test_run_cloud_nightly_syncs_down_runs_and_syncs_up_without_odin(tmp_path: Path):
    s3 = FakeS3(
        {
            ("hailprint-state", "raw/spc/1955-2025_hail.csv.zip"): b"wcm",
            ("hailprint-public", "storms/2024-05-28/internet.json"): b'{"old":1}',
            ("hailprint-public", "storms.json"): b'{"storms":[]}',
        }
    )
    calls: list[list[str]] = []

    def fake_cli(argv: list[str]) -> int:
        calls.append(list(argv))
        if argv[:2] == ["candidates", "--missing"]:
            cand_dir = tmp_path / "data" / "derived" / "index"
            cand_dir.mkdir(parents=True, exist_ok=True)
            (cand_dir / "candidate-days.csv").write_text(
                "storm_date,report_count,max_size_in,has_12z,report_source\n",
                encoding="utf-8",
            )
        if argv == ["publish"]:
            # Simulate publish writing a new file, updating storms.json, removing internet.json
            (tmp_path / "data" / "derived" / "scores").mkdir(parents=True, exist_ok=True)
            (tmp_path / "data" / "derived" / "scores" / "pooled.parquet").write_bytes(b"pooled")
            (tmp_path / "data" / "derived" / "odin").mkdir(parents=True, exist_ok=True)
            (tmp_path / "data" / "derived" / "odin" / "odin-2026-10-29.parquet").write_bytes(
                b"should-not-upload"
            )
            (tmp_path / "site" / "data" / "storms" / "2024-05-28" / "internet.json").unlink()
            (tmp_path / "site" / "data" / "storms" / "2024-05-28" / "swath.geojson").write_bytes(
                b'{"type":"FeatureCollection"}'
            )
            (tmp_path / "site" / "data" / "storms.json").write_bytes(b'{"storms":["2024-05-28"]}')
        return 0

    rc = cloud.run_cloud(
        "nightly",
        client=s3,
        root=tmp_path,
        env=VALID_ENV,
        run_cli=fake_cli,
    )

    assert rc == 0
    assert ("hailprint-state", "derived/scores/pooled.parquet") in s3.objects
    assert ("hailprint-state", "derived/odin/odin-2026-10-29.parquet") not in s3.objects
    assert ("hailprint-public", "storms/2024-05-28/swath.geojson") in s3.objects
    assert ("hailprint-public", "storms/2024-05-28/internet.json") not in s3.objects


def test_run_cloud_odin_syncs_only_todays_odin_file_and_skips_upload_on_failure(tmp_path: Path):
    now = datetime(2026, 10, 29, 14, 7, tzinfo=UTC)
    odin_key = "derived/odin/odin-2026-10-29.parquet"
    s3 = FakeS3(
        {
            ("hailprint-state", odin_key): b"slot-1",
            ("hailprint-state", "raw/spc/1955-2025_hail.csv.zip"): b"wcm",
        }
    )

    def ok_cli(argv: list[str]) -> int:
        assert argv == ["odin"]
        (tmp_path / "data" / odin_key).write_bytes(b"slot-1+slot-2")
        return 0

    rc = cloud.run_cloud("odin", client=s3, root=tmp_path, env=VALID_ENV, run_cli=ok_cli, now=now)
    assert rc == 0
    assert not (tmp_path / "data" / "raw" / "spc" / "1955-2025_hail.csv.zip").exists()
    assert s3.objects[("hailprint-state", odin_key)] == b"slot-1+slot-2"

    s3.puts.clear()

    def fail_cli(argv: list[str]) -> int:
        return 1

    rc_fail = cloud.run_cloud(
        "odin", client=s3, root=tmp_path, env=VALID_ENV, run_cli=fail_cli, now=now
    )
    assert rc_fail == 1
    assert s3.puts == []


def test_cli_cloud_subcommand_routes_to_run_cloud(monkeypatch):
    recorded: list[str] = []

    def fake_run_cloud(task: str, storm_dates: list[date]) -> int:
        recorded.append(task)
        return 0

    monkeypatch.setattr(cloud, "run_cloud", fake_run_cloud)

    assert cli.main(["cloud", "nightly"]) == 0
    assert cli.main(["cloud", "odin"]) == 0
    assert cli.main(["cloud", "backfill"]) == 0
    assert recorded == ["nightly", "odin", "backfill"]


def test_cli_cloud_returns_the_code_of_run_cloud(monkeypatch):
    """US-05.3"""
    monkeypatch.setattr(cloud, "run_cloud", lambda task, storm_dates: 3)

    assert cli.main(["cloud", "backfill"]) == 3


@pytest.mark.parametrize("task", [cloud.nightly, cloud.backfill])
def test_publish_internet_0_leaves_the_internet_layer_out(tmp_path: Path, task):
    """US-05.4"""
    calls: list[list[str]] = []

    def fake_cli(argv: list[str]) -> int:
        calls.append(list(argv))
        if argv[0] == "candidates":  # nightly stops at a missing candidate file
            path = tmp_path / "data" / "derived" / "index" / "candidate-days.csv"
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(
                "storm_date,report_count,max_size_in,has_12z,report_source\n", encoding="utf-8"
            )
        return 0

    task(fake_cli, tmp_path, env={"PUBLISH_INTERNET": "0"})

    assert calls[-1] == ["publish"]


def test_cli_context_moves_every_path_under_the_root(tmp_path: Path):
    """US-05.8"""
    modules = [
        importlib.import_module(info.name)
        for info in pkgutil.walk_packages(hailprint.__path__, "hailprint.")
    ]
    # these point at the code itself, or only build a moved constant at import time
    fixed = {
        ("hailprint.paths", "_REPO_ROOT"),
        ("hailprint.county", "_METRO"),
        ("hailprint.archive", "DERIVED_DIR"),
        ("hailprint.candidates", "DERIVED_DIR"),
        ("hailprint.candidates", "RAW_DIR"),
    }
    found = [
        (module, name)
        for module in modules
        for name, value in vars(module).items()
        if isinstance(value, Path)
        and value.is_relative_to(paths.ROOT)
        and (module.__name__, name) not in fixed
    ]
    assert found

    with cloud._cli_context(tmp_path, None):
        outside = [
            f"{module.__name__}.{name}"
            for module, name in found
            if not getattr(module, name).is_relative_to(tmp_path)
        ]
    assert outside == []


def test_the_local_cron_scripts_are_gone():
    for removed in (
        paths.ROOT / "scripts" / "nightly.sh",
        paths.ROOT / "scripts" / "deploy.sh",
        paths.ROOT / "scripts" / "hailprint.cron",
        paths.ROOT / "tests" / "test_scripts.py",
    ):
        assert not removed.exists(), f"{removed} should be removed"


def test_s3_client_exchanges_session_token_when_access_key_has_colon_credentials(monkeypatch):
    captured: dict[str, object] = {}

    def fake_fetch(project_ref: str, anon_key: str, email: str, password: str) -> str:
        captured["fetch"] = (project_ref, anon_key, email, password)
        return "jwt-token-123"

    def fake_boto3_client(service: str, **kwargs: object) -> dict[str, object]:
        captured["boto"] = (service, kwargs)
        return kwargs

    monkeypatch.setattr(cloud, "_fetch_session_token", fake_fetch)
    monkeypatch.setattr(cloud.boto3, "client", fake_boto3_client)

    cfg = cloud.Config(
        endpoint="https://ref.storage.supabase.co/storage/v1/s3",
        region="us-east-1",
        access_key_id="ref:worker@example.com:s3cret",
        secret_access_key="anon-jwt",
        state_bucket="hailprint-state",
        public_bucket="hailprint-public",
    )
    cloud.s3_client(cfg)
    assert captured["fetch"] == ("ref", "anon-jwt", "worker@example.com", "s3cret")
    service, kwargs = captured["boto"]  # type: ignore[misc]
    assert service == "s3"
    assert kwargs["aws_access_key_id"] == "ref"  # type: ignore[index]
    assert kwargs["aws_secret_access_key"] == "anon-jwt"  # type: ignore[index]
    assert kwargs["aws_session_token"] == "jwt-token-123"  # type: ignore[index]


def test_s3_client_rejects_malformed_project_ref():
    cfg = cloud.Config(
        endpoint="https://ref.storage.supabase.co/storage/v1/s3",
        region="us-east-1",
        access_key_id="bad@evil.com:worker@example.com:s3cret",
        secret_access_key="anon-jwt",
        state_bucket="hailprint-state",
        public_bucket="hailprint-public",
    )
    with pytest.raises(ValueError, match="project_ref"):
        cloud.s3_client(cfg)


def test_sync_down_rejects_oversized_s3_object_and_disallowed_public_key(tmp_path: Path):
    s3_big = FakeS3({("hailprint-state", "raw/spc/big.bin"): b"12345678901"})
    with pytest.raises(RuntimeError, match="exceeds"):
        cloud.sync_down(s3_big, "hailprint-state", ("raw/spc/",), tmp_path / "data", max_bytes=10)
    assert not (tmp_path / "data" / "raw" / "spc" / "big.bin").exists()

    s3_big_pub = FakeS3({("hailprint-public", "storms.json"): b"12345678901"})
    with pytest.raises(RuntimeError, match="storms\\.json.*exceeds"):
        cloud.sync_down(
            s3_big_pub,
            "hailprint-public",
            ("",),
            tmp_path / "site" / "data",
            max_bytes=10,
            public=True,
        )
    assert not (tmp_path / "site" / "data" / "storms.json").exists()


def test_collect_local_keys_ignores_symlinks(tmp_path: Path):
    base = tmp_path / "site" / "data"
    base.mkdir(parents=True)
    secret = tmp_path / "secret.txt"
    secret.write_text("top-secret", encoding="utf-8")
    (base / "storms.json").write_text("{}", encoding="utf-8")
    link = base / "leak.json"
    try:
        link.symlink_to(secret)
    except OSError:
        pytest.skip("symlinks not supported in this environment")
    keys = cloud._collect_local_keys(base, ("",), ())
    assert keys == ["storms.json"]


def test_run_cloud_propagates_custom_root_and_now_to_default_cli(tmp_path: Path, monkeypatch):
    s3 = FakeS3()
    fixed_now = datetime(2026, 10, 29, 23, 59, 59, tzinfo=UTC)
    monkeypatch.setattr(
        cli.odin,
        "fetch",
        lambda: '{"total_count": 0, "results": []}',
    )
    rc = cloud.run_cloud("odin", client=s3, root=tmp_path, env=VALID_ENV, now=fixed_now)
    assert rc == 0
    expected_key = "derived/odin/odin-2026-10-29.parquet"
    assert (tmp_path / "data" / expected_key).exists()
    assert ("hailprint-state", expected_key) in s3.objects


def test_run_cloud_odin_syncs_both_days_across_midnight(tmp_path: Path):
    pre_now = datetime(2026, 10, 29, 23, 59, 59, tzinfo=UTC)
    day1_key = "derived/odin/odin-2026-10-29.parquet"
    day2_key = "derived/odin/odin-2026-10-30.parquet"
    s3 = FakeS3(
        {
            ("hailprint-state", day1_key): b"day1",
            ("hailprint-state", day2_key): b"existing-day2",
        }
    )

    def midnight_cli(argv: list[str]) -> int:
        assert argv == ["odin"]
        assert (tmp_path / "data" / day2_key).read_bytes() == b"existing-day2"
        (tmp_path / "data" / day2_key).write_bytes(b"existing-day2+midnight")
        return 0

    rc = cloud.run_cloud(
        "odin", client=s3, root=tmp_path, env=VALID_ENV, run_cli=midnight_cli, now=pre_now
    )
    assert rc == 0
    assert s3.objects.get(("hailprint-state", day2_key)) == b"existing-day2+midnight"


def test_run_cloud_nightly_uploads_state_but_no_public_key_when_publish_fails(tmp_path: Path):
    s3 = FakeS3({("hailprint-public", "storms.json"): b'{"storms":[]}'})

    def failing_publish_cli(argv: list[str]) -> int:
        if argv[:2] == ["candidates", "--missing"]:
            cand_dir = tmp_path / "data" / "derived" / "index"
            cand_dir.mkdir(parents=True, exist_ok=True)
            (cand_dir / "candidate-days.csv").write_text(
                "storm_date,report_count,max_size_in,has_12z,report_source\n",
                encoding="utf-8",
            )
        if argv == ["score"]:
            # stands for the swath file that ingest wrote before publish failed
            swaths = tmp_path / "data" / "derived" / "swaths"
            swaths.mkdir(parents=True, exist_ok=True)
            (swaths / "swaths-2024-05-28.parquet").write_bytes(b"swath")
        if argv == ["publish"]:
            storm_dir = tmp_path / "site" / "data" / "storms" / "2024-05-28"
            storm_dir.mkdir(parents=True, exist_ok=True)
            (storm_dir / "swath.geojson").write_bytes(b'{"type":"FeatureCollection"}')
            return 1
        return 0

    rc = cloud.run_cloud(
        "nightly", client=s3, root=tmp_path, env=VALID_ENV, run_cli=failing_publish_cli
    )
    assert rc == 1
    assert ("hailprint-state", "derived/swaths/swaths-2024-05-28.parquet") in s3.objects
    assert [key for bucket, key, _ in s3.puts if bucket == "hailprint-public"] == []


def _publish_cli(tmp_path: Path, publish_rc: int, calls: list[list[str]]):
    """A fake CLI: an empty candidate file, and a publish that writes one file and exits rc."""

    def fake_cli(argv: list[str]) -> int:
        calls.append(list(argv))
        if argv[:2] == ["candidates", "--missing"]:
            cand_dir = tmp_path / "data" / "derived" / "index"
            cand_dir.mkdir(parents=True, exist_ok=True)
            (cand_dir / "candidate-days.csv").write_text(
                "storm_date,report_count,max_size_in,has_12z,report_source\n",
                encoding="utf-8",
            )
        if argv == ["publish"]:
            storm_dir = tmp_path / "site" / "data" / "storms" / "2024-05-28"
            storm_dir.mkdir(parents=True, exist_ok=True)
            (storm_dir / "swath.geojson").write_bytes(b'{"type":"FeatureCollection"}')
            scores = tmp_path / "data" / "derived" / "scores"
            scores.mkdir(parents=True, exist_ok=True)
            (scores / "pooled.parquet").write_bytes(b"pooled")
            return publish_rc
        return 0

    return fake_cli


@pytest.mark.parametrize("task", ["nightly", "backfill"])
def test_run_cloud_uploads_state_and_public_files_after_a_partial_publish_and_returns_3(
    tmp_path: Path, task: str
):
    s3 = FakeS3({("hailprint-public", "storms.json"): b'{"storms":[]}'})
    calls: list[list[str]] = []

    rc = cloud.run_cloud(
        task, client=s3, root=tmp_path, env=VALID_ENV, run_cli=_publish_cli(tmp_path, 3, calls)
    )

    assert rc == 3
    assert ["publish"] in calls
    assert ("hailprint-state", "derived/scores/pooled.parquet") in s3.objects
    assert ("hailprint-public", "storms/2024-05-28/swath.geojson") in s3.objects


def test_run_cloud_nightly_uploads_no_unchanged_file_when_index_fails(tmp_path: Path):
    """State syncs up on every exit code; an index failure with no changed file uploads nothing."""
    s3 = FakeS3({("hailprint-public", "storms.json"): b'{"storms":[]}'})
    calls: list[list[str]] = []
    publish_cli = _publish_cli(tmp_path, 0, calls)

    def failing_index(argv: list[str]) -> int:
        return 1 if argv == ["index"] else publish_cli(argv)

    rc = cloud.run_cloud("nightly", client=s3, root=tmp_path, env=VALID_ENV, run_cli=failing_index)

    assert rc == 1
    assert calls == []
    assert s3.puts == []


@pytest.mark.parametrize("task", ["nightly", "backfill"])
def test_run_cloud_builds_a_fresh_client_for_the_upload_phase(
    tmp_path: Path, monkeypatch, task: str
):
    built: list[FakeS3] = []

    def fake_s3_client(config: cloud.Config) -> FakeS3:
        built.append(FakeS3({("hailprint-public", "storms.json"): b'{"storms":[]}'}))
        return built[-1]

    monkeypatch.setattr(cloud, "s3_client", fake_s3_client)
    calls: list[list[str]] = []

    rc = cloud.run_cloud(
        task, root=tmp_path, env=VALID_ENV, run_cli=_publish_cli(tmp_path, 0, calls)
    )

    assert rc == 0
    assert len(built) == 2
    assert built[0].puts == []
    assert ("hailprint-public", "storms/2024-05-28/swath.geojson") in built[1].objects


def test_run_cloud_with_an_injected_client_serves_both_phases_with_it(tmp_path: Path, monkeypatch):
    def no_client(config: cloud.Config) -> FakeS3:
        raise AssertionError("an injected client builds no other client")

    monkeypatch.setattr(cloud, "s3_client", no_client)
    s3 = FakeS3({("hailprint-public", "storms.json"): b'{"storms":[]}'})
    calls: list[list[str]] = []

    rc = cloud.run_cloud(
        "nightly", client=s3, root=tmp_path, env=VALID_ENV, run_cli=_publish_cli(tmp_path, 0, calls)
    )

    assert rc == 0
    assert ("hailprint-public", "storms/2024-05-28/swath.geojson") in s3.objects


def test_run_cloud_odin_uploads_its_own_day_keys_and_never_a_stale_local_odin_file(
    tmp_path: Path,
):
    now = datetime(2026, 10, 29, 14, 7, tzinfo=UTC)
    odin_key = "derived/odin/odin-2026-10-29.parquet"
    stale = tmp_path / "data" / "derived" / "odin" / "odin-2020-01-01.parquet"
    stale.parent.mkdir(parents=True)
    stale.write_bytes(b"stale")
    s3 = FakeS3()

    def ok_cli(argv: list[str]) -> int:
        (tmp_path / "data" / odin_key).write_bytes(b"slot")
        return 0

    rc = cloud.run_cloud("odin", client=s3, root=tmp_path, env=VALID_ENV, run_cli=ok_cli, now=now)

    assert rc == 0
    assert [key for _, key, _ in s3.puts] == [odin_key]


def test_sync_up_enforces_max_bytes_boundary(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(cloud, "MAX_BYTES", 10)
    s3 = FakeS3()
    data_dir = tmp_path / "data"
    state = cloud.SyncState()
    raw_dir = data_dir / "raw" / "spc"
    raw_dir.mkdir(parents=True)

    (raw_dir / "exact.bin").write_bytes(b"0123456789")
    uploaded = cloud.sync_up(s3, "hailprint-state", ("raw/spc/",), data_dir, state)
    assert uploaded == ["raw/spc/exact.bin"]

    (raw_dir / "a_small.bin").write_bytes(b"ok")
    (raw_dir / "big.bin").write_bytes(b"0123456789X")
    with pytest.raises(RuntimeError, match="local file raw/spc/big.bin exceeds 10 bytes"):
        cloud.sync_up(s3, "hailprint-state", ("raw/spc/",), data_dir, state)
    assert ("hailprint-state", "raw/spc/big.bin") not in s3.objects
    assert ("hailprint-state", "raw/spc/a_small.bin") not in s3.objects


def test_operations_doc_describes_user_token_fallback():
    ops_text = (paths.ROOT / "docs" / "operations.md").read_text(encoding="utf-8")
    assert "project_ref:email:password" in ops_text


def test_nightly_calls_candidates_missing_days_directly_when_candidate_csv_exists(
    tmp_path: Path,
):
    cand_dir = tmp_path / "data" / "derived" / "index"
    cand_dir.mkdir(parents=True)
    (cand_dir / "candidate-days.csv").write_text(
        "storm_date,report_count,max_size_in,has_12z,report_source\n"
        "2025-05-01,8,2.0,True,wcm\n"
        "2024-05-28,5,1.5,True,wcm\n",
        encoding="utf-8",
    )
    calls: list[list[str]] = []

    def silent_cli(argv: list[str]) -> int:
        calls.append(list(argv))
        return 0

    rc = cloud.nightly(silent_cli, tmp_path, env={"MAX_INGEST": "1"})
    assert rc == 0
    assert ["ingest", "2025-05-01"] in calls


def test_sync_up_public_skips_disallowed_keys(tmp_path: Path):
    s3 = FakeS3()
    site_dir = tmp_path / "site" / "data"
    pub_state = cloud.sync_down(s3, "hailprint-public", ("",), site_dir)
    site_dir.mkdir(parents=True, exist_ok=True)

    (site_dir / "storms.json").write_bytes(b'{"storms":[]}')
    (site_dir / ".DS_Store").write_bytes(b"junk")
    (site_dir / "notes.txt").write_bytes(b"junk")

    uploaded = cloud.sync_up(s3, "hailprint-public", ("",), site_dir, pub_state, public=True)
    assert uploaded == ["storms.json"]
    assert ("hailprint-public", ".DS_Store") not in s3.objects
    assert ("hailprint-public", "notes.txt") not in s3.objects


def test_nightly_returns_nonzero_when_candidate_csv_missing_after_candidates(
    tmp_path: Path, capsys
):
    rc = cloud.nightly(lambda _argv: 0, tmp_path, env={"MAX_INGEST": "1"})
    assert rc == 1
    assert "no candidate-days.csv" in capsys.readouterr().err


def test_config_from_env_rejects_non_https_endpoint():
    env = dict(VALID_ENV)
    env["SUPABASE_S3_ENDPOINT"] = "http://example.supabase.co/storage/v1/s3"
    with pytest.raises(ValueError, match="SUPABASE_S3_ENDPOINT must start with https://"):
        cloud.Config.from_env(env)


def test_s3_client_rejects_single_colon_access_key_id():
    cfg = cloud.Config(
        endpoint="https://ref.storage.supabase.co/storage/v1/s3",
        region="us-east-1",
        access_key_id="ref:only_one_colon",
        secret_access_key="anon-jwt",
        state_bucket="hailprint-state",
        public_bucket="hailprint-public",
    )
    with pytest.raises(
        ValueError,
        match="SUPABASE_S3_ACCESS_KEY_ID with ':' must have format project_ref:email:password",
    ):
        cloud.s3_client(cfg)


def test_nightly_and_backfill_continue_when_score_or_eaglei_fails(tmp_path: Path, capsys):
    cand_dir = tmp_path / "data" / "derived" / "index"
    cand_dir.mkdir(parents=True)
    (cand_dir / "candidate-days.csv").write_text(
        "storm_date,report_count,max_size_in,has_12z,report_source\n",
        encoding="utf-8",
    )
    nightly_calls: list[list[str]] = []

    def fail_score_cli(argv: list[str]) -> int:
        nightly_calls.append(list(argv))
        return 1 if argv == ["score"] else 0

    assert cloud.nightly(fail_score_cli, tmp_path, env={}) == 3
    assert ["publish"] in nightly_calls
    assert "score failed; publish goes on" in capsys.readouterr().err

    backfill_calls: list[list[str]] = []

    def fail_eaglei_cli(argv: list[str]) -> int:
        backfill_calls.append(list(argv))
        return 1 if argv[0] == "eaglei" else 0

    assert cloud.backfill(fail_eaglei_cli, tmp_path, env={}) == 3
    assert ["publish"] in backfill_calls
    assert "eaglei failed; publish goes on" in capsys.readouterr().err


LIVE_NAMES = ("now.json", "swath.geojson", "reports.geojson", "warnings.geojson")


def _write_live(site_dir: Path, tag: bytes) -> None:
    live_dir = site_dir / "live"
    live_dir.mkdir(parents=True, exist_ok=True)
    for name in LIVE_NAMES:
        (live_dir / name).write_bytes(tag + name.encode())


def test_the_live_task_is_gone(tmp_path: Path):
    with pytest.raises(ValueError, match="unknown cloud task"):
        cloud.run_cloud("live", client=FakeS3(), root=tmp_path, env=VALID_ENV)


@pytest.mark.parametrize("task", ["nightly", "backfill"])
def test_nightly_excludes_live_prefix(tmp_path: Path, task: str):
    s3 = FakeS3(
        {
            ("hailprint-public", "storms.json"): b'{"storms":[]}',
            ("hailprint-public", "live/now.json"): b"live-owned",
            ("hailprint-public", "live/swath.geojson"): b"live-owned",
        }
    )
    site_dir = tmp_path / "site" / "data"

    def fake_cli(argv: list[str]) -> int:
        if argv[:2] == ["candidates", "--missing"]:
            cand_dir = tmp_path / "data" / "derived" / "index"
            cand_dir.mkdir(parents=True, exist_ok=True)
            (cand_dir / "candidate-days.csv").write_text(
                "storm_date,report_count,max_size_in,has_12z,report_source\n", encoding="utf-8"
            )
        if argv[0] == "publish":
            assert not (site_dir / "live").exists()  # no live object was downloaded
            (site_dir / "storms.json").write_bytes(b'{"storms":["2024-05-28"]}')
            # a local live file never uploads from nightly or backfill
            _write_live(site_dir, b"local:")
        return 0

    rc = cloud.run_cloud(task, client=s3, root=tmp_path, env=VALID_ENV, run_cli=fake_cli)

    assert rc == 0
    assert [key for b, key, _ in s3.puts if b == "hailprint-public"] == ["storms.json"]
    assert s3.deletes == []
    assert s3.objects[("hailprint-public", "live/now.json")] == b"live-owned"
    assert s3.objects[("hailprint-public", "live/swath.geojson")] == b"live-owned"


def test_config_repr_hides_credentials_and_sync_down_rejects_out_of_prefix_keys(tmp_path: Path):
    cfg = cloud.Config.from_env(VALID_ENV)
    assert VALID_ENV["SUPABASE_S3_ACCESS_KEY_ID"] not in repr(cfg)
    assert VALID_ENV["SUPABASE_S3_SECRET_ACCESS_KEY"] not in repr(cfg)

    class RogueS3(FakeS3):
        def list_objects_v2(
            self,
            *,
            Bucket: str,
            Prefix: str = "",
            ContinuationToken: str | None = None,
        ) -> dict:
            return {"Contents": [{"Key": "other/secret.bin", "Size": 2}], "IsTruncated": False}

    s3 = RogueS3({("hailprint-state", "other/secret.bin"): b"no"})
    with pytest.raises(ValueError, match="unsafe S3 key"):
        cloud.sync_down(s3, "hailprint-state", ("raw/spc/",), tmp_path / "data")


def test_sync_down_skips_get_object_when_local_md5_matches_single_part_etag(tmp_path: Path):
    payload = b"cached-wcm-bytes"
    etag = f'"{hashlib.md5(payload).hexdigest()}"'  # noqa: S324

    class ETagS3(FakeS3):
        def list_objects_v2(
            self,
            *,
            Bucket: str,
            Prefix: str = "",
            ContinuationToken: str | None = None,
        ) -> dict:
            return {
                "Contents": [
                    {"Key": "raw/spc/1955-2025_hail.csv.zip", "Size": len(payload), "ETag": etag}
                ],
                "IsTruncated": False,
            }

        def get_object(self, *, Bucket: str, Key: str) -> dict:
            raise AssertionError("get_object should be skipped when local MD5 matches ETag")

    data_dir = tmp_path / "data"
    local_file = data_dir / "raw" / "spc" / "1955-2025_hail.csv.zip"
    local_file.parent.mkdir(parents=True, exist_ok=True)
    local_file.write_bytes(payload)

    s3 = ETagS3({("hailprint-state", "raw/spc/1955-2025_hail.csv.zip"): payload})
    state = cloud.sync_down(s3, "hailprint-state", ("raw/spc/",), data_dir)
    assert (
        state.digests[("hailprint-state", "raw/spc/1955-2025_hail.csv.zip")]
        == hashlib.sha256(payload).hexdigest()
    )


def test_sync_down_skips_prior_state_digest_and_fetches_remaining_in_parallel(
    tmp_path: Path,
):
    payload_a = b"cached-by-sha256"
    payload_b = b"remote-file-b"
    payload_c = b"remote-file-c"
    data_dir = tmp_path / "data"
    local_a = data_dir / "derived" / "a.parquet"
    local_a.parent.mkdir(parents=True, exist_ok=True)
    local_a.write_bytes(payload_a)

    prior = cloud.SyncState(
        digests={("hailprint-state", "derived/a.parquet"): hashlib.sha256(payload_a).hexdigest()}
    )
    fetched: list[str] = []

    class TrackingS3(FakeS3):
        def get_object(self, *, Bucket: str, Key: str) -> dict:
            fetched.append(Key)
            return super().get_object(Bucket=Bucket, Key=Key)

    s3 = TrackingS3(
        {
            ("hailprint-state", "derived/a.parquet"): payload_a,
            ("hailprint-state", "derived/b.parquet"): payload_b,
            ("hailprint-state", "derived/c.parquet"): payload_c,
        }
    )
    state = cloud.sync_down(s3, "hailprint-state", ("derived/",), data_dir, prior_state=prior)
    assert "derived/a.parquet" not in fetched
    assert sorted(fetched) == ["derived/b.parquet", "derived/c.parquet"]
    assert (data_dir / "derived" / "b.parquet").read_bytes() == payload_b
    assert (data_dir / "derived" / "c.parquet").read_bytes() == payload_c
    assert len(state.digests) == 3


def test_a_final_marker_stays_local_when_the_upload_of_its_csv_fails(tmp_path: Path):
    class FailingS3(FakeS3):
        def put_object(self, *, Key: str, **kwargs):
            if Key.endswith("260105.csv"):
                raise RuntimeError("upload failed")
            return super().put_object(Key=Key, **kwargs)

    daily = tmp_path / "raw" / "spc" / "daily"
    daily.mkdir(parents=True)
    (daily / "260105.csv").write_text("new", encoding="utf-8")
    (daily / "260105.final").write_text("2026-02-04", encoding="utf-8")

    failing, healthy = FailingS3(), FakeS3()
    with pytest.raises(RuntimeError, match="upload failed"):
        cloud.sync_up(failing, "state", ("raw/spc/",), tmp_path, cloud.SyncState())
    assert not any(key.endswith(".final") for _, key in failing.objects)

    keys = cloud.sync_up(healthy, "state", ("raw/spc/",), tmp_path, cloud.SyncState())
    assert keys == ["raw/spc/daily/260105.csv", "raw/spc/daily/260105.final"]


def test_sync_up_uploads_rank0_in_parallel_before_rank1_and_aborts_before_index_on_rank0_error(
    tmp_path: Path,
):
    site_dir = tmp_path / "site" / "data"
    storm_dir = site_dir / "storms" / "2025-05-01"
    storm_dir.mkdir(parents=True)
    (storm_dir / "pairs.json").write_bytes(b'{"pairs":[]}')
    (storm_dir / "swath.geojson").write_bytes(b'{"type":"FeatureCollection"}')
    (site_dir / "pipeline.json").write_bytes(b'{"runs":[]}')
    (site_dir / "storms.json").write_bytes(b'{"storms":["2025-05-01"]}')

    barrier = threading.Barrier(2, timeout=2.0)
    lock = threading.Lock()
    active_rank0 = 0

    class BarrierS3(FakeS3):
        def put_object(self, *, Bucket: str, Key: str, Body: bytes, **extra: str) -> None:
            nonlocal active_rank0
            if Key.startswith("storms/"):
                with lock:
                    active_rank0 += 1
                try:
                    barrier.wait()
                    with lock:
                        super().put_object(Bucket=Bucket, Key=Key, Body=Body, **extra)
                finally:
                    with lock:
                        active_rank0 -= 1
            else:
                with lock:
                    assert active_rank0 == 0
                    assert ("hailprint-public", "storms/2025-05-01/pairs.json") in self.objects
                    assert ("hailprint-public", "storms/2025-05-01/swath.geojson") in self.objects
                    super().put_object(Bucket=Bucket, Key=Key, Body=Body, **extra)

    s3 = BarrierS3()
    state = cloud.SyncState()
    uploaded = cloud.sync_up(s3, "hailprint-public", ("",), site_dir, state, public=True)
    assert uploaded == [
        "storms/2025-05-01/pairs.json",
        "storms/2025-05-01/swath.geojson",
        "pipeline.json",
        "storms.json",
    ]

    class FailingRank0S3(FakeS3):
        def put_object(self, *, Bucket: str, Key: str, Body: bytes, **extra: str) -> None:
            if Key == "storms/2025-05-01/swath.geojson":
                raise RuntimeError("s3 rank 0 boom")
            with lock:
                super().put_object(Bucket=Bucket, Key=Key, Body=Body, **extra)

    fail_s3 = FailingRank0S3()
    with pytest.raises(RuntimeError, match="s3 rank 0 boom"):
        cloud.sync_up(fail_s3, "hailprint-public", ("",), site_dir, cloud.SyncState(), public=True)
    assert ("hailprint-public", "storms.json") not in fail_s3.objects
    assert ("hailprint-public", "pipeline.json") not in fail_s3.objects

    queue_dir = tmp_path / "queued"
    queue_dir.mkdir()
    for idx in range(5):
        (queue_dir / f"f{idx:02d}.parquet").write_bytes(b"payload")
    started: list[str] = []

    class CancelS3(FakeS3):
        def put_object(self, *, Bucket: str, Key: str, Body: bytes, **extra: str) -> None:
            with lock:
                started.append(Key)
            if Key == "f00.parquet":
                raise RuntimeError("abort rank 0 queue")
            super().put_object(Bucket=Bucket, Key=Key, Body=Body, **extra)

    orig_threads = cloud.SYNC_THREADS
    cloud.SYNC_THREADS = 1
    try:
        with pytest.raises(RuntimeError, match="abort rank 0 queue"):
            cloud.sync_up(CancelS3(), "hailprint-state", ("",), queue_dir, cloud.SyncState())
    finally:
        cloud.SYNC_THREADS = orig_threads
    assert len(started) < 5


def test_sync_up_scopes_traversal_to_prefixes_and_rejects_symlinks(tmp_path: Path, monkeypatch):
    data_dir = tmp_path / "data"
    (data_dir / "raw" / "mesh").mkdir(parents=True)
    (data_dir / "raw" / "mesh" / "20240529.grib2").write_bytes(b"mesh")
    (data_dir / "raw" / "hcad").mkdir(parents=True)
    (data_dir / "raw" / "hcad" / "huge.gdb").write_bytes(b"hcad")
    (data_dir / "raw" / "spc").mkdir(parents=True)
    (data_dir / "raw" / "spc" / "wcm.zip").write_bytes(b"wcm")
    (data_dir / "derived" / "odin").mkdir(parents=True)
    (data_dir / "derived" / "scores.parquet").write_bytes(b"scores")
    (data_dir / "derived" / "scores.parquet.tmp").write_bytes(b"tmp")
    (data_dir / "derived" / "odin" / "odin-2026-10-28.parquet").write_bytes(b"old")
    (data_dir / "derived" / "odin" / "odin-2026-10-29.parquet").write_bytes(b"today")
    (data_dir / "derived" / "odin" / "odin-2026-10-30.parquet").write_bytes(b"next")
    (data_dir / "derived" / "odin" / "odin-2026-10-31").mkdir(parents=True)
    (data_dir / "derived" / "odin" / "odin-2026-10-31" / "slot.parquet").write_bytes(b"sub")

    outside = tmp_path / "outside"
    outside.mkdir()
    secret = outside / "secret.parquet"
    secret.write_bytes(b"secret")
    try:
        (data_dir / "derived" / "leak.parquet").symlink_to(secret)
        (data_dir / "derived" / "linked_dir").symlink_to(outside, target_is_directory=True)
    except OSError:
        pass

    orig_scandir = os.scandir

    def guarded_scandir(path=None):
        text = os.fspath(path).replace("\\", "/") if path is not None else ""
        if text.endswith(("/raw/mesh", "/raw/hcad")):
            raise RuntimeError(f"unscoped scan entered {text}")
        return orig_scandir(path)

    monkeypatch.setattr(os, "scandir", guarded_scandir)

    s3 = FakeS3()
    uploaded_state = cloud.sync_up(
        s3,
        "hailprint-state",
        cloud.STATE_PREFIXES,
        data_dir,
        cloud.SyncState(),
        exclude_prefixes=(cloud.ODIN_PREFIX,),
    )
    assert uploaded_state == ["derived/scores.parquet", "raw/spc/wcm.zip"]

    uploaded_exact = cloud.sync_up(
        s3,
        "hailprint-state",
        ("derived/odin/odin-2026-10-29.parquet",),
        data_dir,
        cloud.SyncState(),
    )
    assert uploaded_exact == ["derived/odin/odin-2026-10-29.parquet"]

    uploaded_partial = cloud.sync_up(
        s3,
        "hailprint-state",
        ("derived/odin/odin-2026-10-3",),
        data_dir,
        cloud.SyncState(),
    )
    assert uploaded_partial == [
        "derived/odin/odin-2026-10-30.parquet",
        "derived/odin/odin-2026-10-31/slot.parquet",
    ]
    assert cloud.sync_up(s3, "hailprint-state", (), data_dir, cloud.SyncState()) == []


def test_collect_local_keys_sorts_results_handles_dot_prefixes_and_rejects_drive_colons(
    tmp_path: Path, monkeypatch
):
    base = tmp_path / "data"
    (base / "z_dir").mkdir(parents=True)
    (base / "a_dir").mkdir(parents=True)
    (base / "derived").mkdir(parents=True)
    (base / "derived_extra").mkdir(parents=True)
    (base / "z_dir" / "z.parquet").write_bytes(b"z")
    (base / "a_dir" / "a.parquet").write_bytes(b"a")
    (base / ".keep").write_bytes(b"k")
    (base / "derived" / ".keep").write_bytes(b"dk")
    (base / "derived_extra" / "b.parquet").write_bytes(b"b")

    orig_scandir = os.scandir

    def forbid_sibling(path=None):
        text = os.fspath(path).replace("\\", "/") if path is not None else ""
        if text.endswith("/derived_extra"):
            raise RuntimeError(f"dot prefix scanned sibling {text}")
        return orig_scandir(path)

    monkeypatch.setattr(os, "scandir", forbid_sibling)

    assert cloud._collect_local_keys(base, ("z_dir/", "a_dir/", "a_dir/a.parquet"), ()) == [
        "a_dir/a.parquet",
        "z_dir/z.parquet",
    ]
    assert cloud._collect_local_keys(base, (".",), ()) == [".keep"]
    assert cloud._collect_local_keys(base, ("derived/.",), ()) == ["derived/.keep"]
    for unsafe in ("C:derived/", "./derived/", "derived//odin/", "..", "derived/.."):
        assert cloud._collect_local_keys(base, (unsafe,), ()) == []


def test_public_sync_down_skips_unmanaged_and_oversized_ignored_keys_idempotently(tmp_path: Path):
    gets: list[str] = []

    class TrackingSizeS3(FakeS3):
        def list_objects_v2(
            self,
            *,
            Bucket: str,
            Prefix: str = "",
            ContinuationToken: str | None = None,
        ) -> dict:
            resp = super().list_objects_v2(
                Bucket=Bucket, Prefix=Prefix, ContinuationToken=ContinuationToken
            )
            for item in resp["Contents"]:
                item["Size"] = len(self.objects[(Bucket, item["Key"])])
            return resp

        def get_object(self, *, Bucket: str, Key: str) -> dict:
            gets.append(Key)
            return super().get_object(Bucket=Bucket, Key=Key)

    storms_bytes = b'{"storms":[]}'
    pipeline_bytes = b'{"runs":[]}'
    s3 = TrackingSizeS3(
        {
            ("hailprint-public", "storms.json"): storms_bytes,
            ("hailprint-public", "pipeline.json"): pipeline_bytes,
            ("hailprint-public", "pooled-golden.json"): b'{"extra":1}',
            ("hailprint-public", ".emptyFolderPlaceholder"): b"",
            ("hailprint-public", "storms/2024-05-28/evil.html"): b"<html>",
            ("hailprint-public", "oversized-unmanaged.json"): b"x" * 200,
        }
    )
    site_dir = tmp_path / "site" / "data"

    state1 = cloud.sync_down(s3, "hailprint-public", ("",), site_dir, max_bytes=64, public=True)
    assert sorted(gets) == ["pipeline.json", "storms.json"]
    assert (site_dir / "storms.json").read_bytes() == storms_bytes
    assert (site_dir / "pipeline.json").read_bytes() == pipeline_bytes
    for ignored in (
        "pooled-golden.json",
        ".emptyFolderPlaceholder",
        "storms/2024-05-28/evil.html",
        "oversized-unmanaged.json",
    ):
        assert not (site_dir / ignored).exists()
        assert ("hailprint-public", ignored) not in state1.remote_keys
        assert ("hailprint-public", ignored) not in state1.digests

    gets.clear()
    state2 = cloud.sync_down(
        s3,
        "hailprint-public",
        ("",),
        site_dir,
        max_bytes=64,
        public=True,
        prior_state=state1,
    )
    assert gets == []
    assert state2.remote_keys == {
        ("hailprint-public", "storms.json"),
        ("hailprint-public", "pipeline.json"),
    }
    assert set(state2.digests) == state2.remote_keys


def test_run_cloud_nightly_ignores_unmanaged_public_object_and_keeps_local_extras(tmp_path: Path):
    s3 = FakeS3(
        {
            ("hailprint-public", "storms.json"): b'{"storms":[]}',
            ("hailprint-public", "pipeline.json"): b'{"runs":[]}',
            ("hailprint-public", "pooled-golden.json"): b'{"golden":true}',
        }
    )
    site_dir = tmp_path / "site" / "data"
    site_dir.mkdir(parents=True)
    (site_dir / "storms.json").write_bytes(b'{"storms":["old"]}')
    (site_dir / "local-note.txt").write_bytes(b"keep-local")

    def fake_cli(argv: list[str]) -> int:
        if argv[:2] == ["candidates", "--missing"]:
            cand_dir = tmp_path / "data" / "derived" / "index"
            cand_dir.mkdir(parents=True, exist_ok=True)
            (cand_dir / "candidate-days.csv").write_text(
                "storm_date,report_count,max_size_in,has_12z,report_source\n",
                encoding="utf-8",
            )
        if argv == ["publish"]:
            assert (site_dir / "storms.json").read_bytes() == b'{"storms":[]}'
            assert (site_dir / "pipeline.json").read_bytes() == b'{"runs":[]}'
            (site_dir / "storms.json").write_bytes(b'{"storms":["2024-05-28"]}')
        return 0

    rc = cloud.run_cloud("nightly", client=s3, root=tmp_path, env=VALID_ENV, run_cli=fake_cli)
    assert rc == 0
    assert not (site_dir / "pooled-golden.json").exists()
    assert (site_dir / "local-note.txt").read_bytes() == b"keep-local"
    assert (site_dir / "storms.json").read_bytes() == b'{"storms":["2024-05-28"]}'
    assert ("hailprint-public", "pooled-golden.json") in s3.objects
    assert ("hailprint-public", "pooled-golden.json") not in s3.deletes


@pytest.mark.parametrize(
    ("public", "prefixes", "bad_key"),
    [
        (False, ("",), "../escape.json"),
        (False, ("",), "storms/2024-05-28/../evil.html"),
        (False, ("",), "/abs.json"),
        (False, ("",), "C:/win.json"),
        (False, ("",), "a\\b.json"),
        (False, ("storms/",), "other/secret.json"),
        (True, ("storms/",), "other/secret.json"),
    ],
)
def test_sync_down_denies_traversal_and_foreign_prefix_keys_before_writes(
    tmp_path: Path, public: bool, prefixes: tuple[str, ...], bad_key: str
):
    bucket = "hailprint-public" if public else "hailprint-state"
    valid_key = "storms/2024-05-28/swath.geojson"

    class RogueListS3(FakeS3):
        def list_objects_v2(
            self,
            *,
            Bucket: str,
            Prefix: str = "",
            ContinuationToken: str | None = None,
        ) -> dict:
            # Return every bucket key regardless of Prefix to model an out-of-prefix S3 listing.
            keys = sorted(k for (b, k) in self.objects if b == Bucket)
            return {
                "Contents": [{"Key": k, "Size": len(self.objects[(Bucket, k)])} for k in keys],
                "IsTruncated": False,
            }

    s3 = RogueListS3({(bucket, valid_key): b"{}", (bucket, bad_key): b"bad"})
    target = tmp_path / ("site" if public else "data")

    with pytest.raises(ValueError, match="unsafe S3 key"):
        cloud.sync_down(s3, bucket, prefixes, target, public=public)

    assert not (target / valid_key).exists()


@pytest.mark.parametrize(
    "bad_key",
    ["derived/./odin/a.parquet", "derived//odin/a.parquet", "derived/."],
)
def test_sync_down_rejects_dot_and_empty_segments_before_writes(tmp_path: Path, bad_key: str):
    class ListingS3(FakeS3):
        def list_objects_v2(
            self,
            *,
            Bucket: str,
            Prefix: str = "",
            ContinuationToken: str | None = None,
        ) -> dict:
            return {
                "Contents": [
                    {"Key": bad_key, "Size": 4},
                    {"Key": "derived/scores.parquet", "Size": 4},
                ],
                "IsTruncated": False,
            }

    s3 = ListingS3({("hailprint-state", "derived/scores.parquet"): b"good"})
    data_dir = tmp_path / "data"

    with pytest.raises(ValueError, match="unsafe S3 key"):
        cloud.sync_down(
            s3,
            "hailprint-state",
            ("derived/",),
            data_dir,
            public=False,
        )

    assert not data_dir.exists() or list(data_dir.rglob("*")) == []


def test_sync_down_fails_fast_on_page_one_oversized_managed_key(tmp_path: Path):
    tokens_seen: list[str | None] = []

    class PaginatedOversizedS3(FakeS3):
        def list_objects_v2(
            self,
            *,
            Bucket: str,
            Prefix: str = "",
            ContinuationToken: str | None = None,
        ) -> dict:
            tokens_seen.append(ContinuationToken)
            if ContinuationToken is None:
                return {
                    "Contents": [{"Key": "derived/huge.parquet", "Size": 100}],
                    "IsTruncated": True,
                    "NextContinuationToken": "page-2",
                }
            raise AssertionError("page 2 should not be fetched")

    s3 = PaginatedOversizedS3()
    with pytest.raises(RuntimeError, match="exceeds 64 bytes"):
        cloud.sync_down(s3, "hailprint-state", ("derived/",), tmp_path / "data", max_bytes=64)

    assert tokens_seen == [None]


def test_list_objects_and_sync_down_reject_cyclic_continuation_token(tmp_path: Path):
    class CyclicS3(FakeS3):
        def list_objects_v2(
            self,
            *,
            Bucket: str,
            Prefix: str = "",
            ContinuationToken: str | None = None,
        ) -> dict:
            return {
                "Contents": [{"Key": "derived/a.parquet", "Size": 1}],
                "IsTruncated": True,
                "NextContinuationToken": "repeat-token",
            }

    s3 = CyclicS3({("hailprint-state", "derived/a.parquet"): b"a"})

    with pytest.raises(RuntimeError, match="cyclic S3 continuation token"):
        list(cloud.mesh.list_objects(s3, "hailprint-state", "derived/"))

    with pytest.raises(RuntimeError, match="cyclic S3 continuation token"):
        cloud.sync_down(s3, "hailprint-state", ("derived/",), tmp_path / "data")


def _candidate_cli(tmp_path: Path, failing: set[str], publish_rc: int = 0):
    """A fake CLI: one candidate day; steps in `failing` exit 1; publish exits publish_rc."""

    def fake_cli(argv: list[str]) -> int:
        if argv[:2] == ["candidates", "--missing"]:
            cand_dir = tmp_path / "data" / "derived" / "index"
            cand_dir.mkdir(parents=True, exist_ok=True)
            (cand_dir / "candidate-days.csv").write_text(
                "storm_date,report_count,max_size_in,has_12z,report_source\n"
                "2025-05-01,9,2.0,True,wcm\n",
                encoding="utf-8",
            )
            return 0
        if argv[0] == "publish":
            return publish_rc
        return 1 if argv[0] in failing else 0

    return fake_cli


def test_nightly_returns_0_when_every_step_passes(tmp_path: Path):
    assert cloud.nightly(_candidate_cli(tmp_path, set()), tmp_path, env={}) == 0


@pytest.mark.parametrize("step", ["ingest", "parcels", "score", "warnings", "power", "internet"])
def test_nightly_returns_partial_when_a_step_fails_and_publish_passes(
    tmp_path: Path, capsys, step: str
):
    (tmp_path / "data" / "raw" / "hcad" / "extracted" / "Parcels.gdb").mkdir(parents=True)

    rc = cloud.nightly(_candidate_cli(tmp_path, {step}), tmp_path, env={})

    assert rc == 3
    lines = {
        "ingest": "ingest 2025-05-01 failed; skipped",
        "parcels": "parcels 2025-05-01 failed; rerun by hand",
    }
    assert lines.get(step, f"{step} failed; publish goes on") in capsys.readouterr().err


def test_backfill_returns_0_when_every_step_passes(tmp_path: Path):
    assert cloud.backfill(_candidate_cli(tmp_path, set()), tmp_path, env={}) == 0


@pytest.mark.parametrize("step", ["warnings", "eaglei", "power", "internet"])
def test_backfill_returns_partial_when_a_step_fails_and_publish_passes(
    tmp_path: Path, capsys, step: str
):
    assert cloud.backfill(_candidate_cli(tmp_path, {step}), tmp_path, env={}) == 3
    assert f"{step} failed; publish goes on" in capsys.readouterr().err


@pytest.mark.parametrize("task", ["nightly", "backfill"])
def test_a_failed_publish_code_wins_over_a_failed_step(tmp_path: Path, task: str):
    run = cloud.nightly if task == "nightly" else cloud.backfill
    cli = _candidate_cli(tmp_path, {"score", "warnings"}, publish_rc=1)

    assert run(cli, tmp_path, env={}) == 1


def _write_candidates(root: Path, *dates: str) -> None:
    cand_dir = root / "data" / "derived" / "index"
    cand_dir.mkdir(parents=True, exist_ok=True)
    rows = "".join(f"{d},9,2.0,True,wcm\n" for d in dates)
    (cand_dir / "candidate-days.csv").write_text(
        f"storm_date,report_count,max_size_in,has_12z,report_source\n{rows}", encoding="utf-8"
    )


def test_nightly_publishes_and_exits_3_when_candidates_left_out_a_bad_day(tmp_path: Path):
    """US-01.1"""
    _write_candidates(tmp_path, "2025-05-01")
    calls: list[str] = []

    def fake_cli(argv: list[str]) -> int:
        calls.append(argv[0])
        return publish_run.PARTIAL_EXIT if argv[0] == "candidates" else 0

    assert cloud.nightly(fake_cli, tmp_path, env={}) == publish_run.PARTIAL_EXIT
    assert calls[-1] == "publish"


def test_nightly_stops_when_candidates_fails(tmp_path: Path):
    calls: list[str] = []

    def fake_cli(argv: list[str]) -> int:
        calls.append(argv[0])
        return 1 if argv[0] == "candidates" else 0

    assert cloud.nightly(fake_cli, tmp_path, env={}) == 1
    assert calls == ["index", "candidates"]


def test_nightly_tries_another_date_after_a_date_that_failed(tmp_path: Path):
    """US-03.1: dates that always fail do not use every ingest slot."""
    _write_candidates(tmp_path, "2025-05-03", "2025-05-02", "2025-05-01")
    ingested: list[str] = []

    def fake_cli(argv: list[str]) -> int:
        if argv[0] == "ingest":
            ingested.append(argv[1])
            return 0 if argv[1] == "2025-05-01" else 1
        return 0

    env = {"MAX_INGEST": "2"}
    assert cloud.nightly(fake_cli, tmp_path, env=env) == 3
    assert cloud.nightly(fake_cli, tmp_path, env=env) == 3
    assert ingested == ["2025-05-03", "2025-05-02", "2025-05-01", "2025-05-03"]
    failures = json.loads(
        (tmp_path / "data" / "derived" / "index" / "ingest-failures.json").read_text("utf-8")
    )
    assert failures == {"2025-05-02": 1, "2025-05-03": 2}


def test_cloud_parcels_uploads_only_the_parcel_files_of_the_dates(tmp_path: Path, capsys):
    """US-05.1"""
    folder = tmp_path / "data" / "derived" / "parcels"
    folder.mkdir(parents=True)
    for name in ("parcel-counts-2026-12-13", "zip-counts-2026-12-13", "zip-counts-2024-05-28"):
        (folder / f"{name}.parquet").write_bytes(b"x")
    s3 = FakeS3({("hailprint-state", "derived/parcels/zip-counts-2024-05-28.parquet"): b"old"})

    rc = cloud.run_cloud("parcels", [date(2026, 12, 13)], client=s3, root=tmp_path, env=VALID_ENV)

    assert rc == 0
    assert {(b, k) for b, k, _ in s3.puts} == {
        ("hailprint-state", "derived/parcels/parcel-counts-2026-12-13.parquet"),
        ("hailprint-state", "derived/parcels/zip-counts-2026-12-13.parquet"),
    }
    assert s3.deletes == []


def test_cloud_parcels_uploads_nothing_when_one_file_is_a_symlink(tmp_path: Path, monkeypatch):
    folder = tmp_path / "data" / "derived" / "parcels"
    folder.mkdir(parents=True)
    for kind in ("parcel", "zip"):
        (folder / f"{kind}-counts-2026-12-13.parquet").write_bytes(b"x")
    monkeypatch.setattr(cloud, "_is_reparse", lambda path: path.name.startswith("zip-"))
    s3 = FakeS3()

    with pytest.raises(OSError, match="not uploaded.*zip-counts-2026-12-13"):
        cloud.run_cloud("parcels", [date(2026, 12, 13)], client=s3, root=tmp_path, env=VALID_ENV)

    assert s3.puts == []


def test_cloud_parcels_uploads_nothing_when_one_file_is_absent(tmp_path: Path):
    folder = tmp_path / "data" / "derived" / "parcels"
    folder.mkdir(parents=True)
    (folder / "zip-counts-2026-12-13.parquet").write_bytes(b"x")
    s3 = FakeS3()

    with pytest.raises(FileNotFoundError, match="parcel-counts-2026-12-13"):
        cloud.run_cloud("parcels", [date(2026, 12, 13)], client=s3, root=tmp_path, env=VALID_ENV)

    assert s3.puts == []


@pytest.mark.parametrize("argv", [["cloud", "parcels"], ["cloud", "nightly", "2026-12-13"]])
def test_only_cloud_parcels_takes_storm_dates(argv: list[str], monkeypatch):
    monkeypatch.setattr(cloud, "run_cloud", lambda task, dates: pytest.fail("must not run"))

    with pytest.raises(SystemExit) as exc_info:
        cli.main(argv)

    assert exc_info.value.code == 2


def test_run_cloud_prints_the_seconds_of_each_step(tmp_path: Path, capsys):
    """US-06.1"""
    _write_candidates(tmp_path, "2025-05-01")
    cloud.run_cloud(
        "nightly", client=FakeS3(), root=tmp_path, env=VALID_ENV, run_cli=lambda argv: 0
    )

    err = capsys.readouterr().err
    for step in (
        "sync-down",
        "index",
        "candidates",
        "ingest",
        "score",
        "publish",
        "sync-up",
        "sync-up-public",
    ):
        assert re.search(rf"^step {step}: \d+\.\d s", err, re.MULTILINE), step


def test_a_scheduled_run_runs_the_task_inside_the_network_limit(monkeypatch):
    left: list[float] = []

    def run_cloud(task, *, root, env):
        left.append(net._deadline - time.monotonic())
        return 0

    for name, value in VALID_ENV.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setattr(cloud, "run_cloud", run_cloud)

    assert cloud.run_scheduled("odin", 1) == 0

    assert 0 < left[0] <= cloud.NET_LIMIT_S
    assert net._deadline is None


def test_the_upload_token_is_minted_after_the_network_limit(monkeypatch):
    """A scheduled run builds its upload client again, past the limit on a slow day."""

    class Response(BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    monkeypatch.setattr(
        net.urllib.request,
        "urlopen",
        lambda request, timeout=None: Response(b'{"access_token":"t"}'),
    )

    with net.time_limit(0):
        assert cloud._fetch_session_token("abc", "anon", "a@example.test", "pw") == "t"


@pytest.mark.parametrize(
    "stray",
    ["live/2026-12-24T02:00.json", "a\\b.json", "live//now.json", "../escape.json", "/abs.json"],
)
def test_public_sync_down_skips_a_stray_object_with_an_unsafe_key(tmp_path: Path, stray: str):
    """US-01.1"""
    s3 = FakeS3({("hailprint-public", stray): b"x", ("hailprint-public", "storms.json"): b"{}"})
    site_dir = tmp_path / "site" / "data"

    state = cloud.sync_down(s3, "hailprint-public", ("",), site_dir, public=True)

    assert state.remote_keys == {("hailprint-public", "storms.json")}
    assert [p.name for p in tmp_path.rglob("*") if p.is_file()] == ["storms.json"]


def test_public_sync_down_still_checks_the_path_of_a_published_key(tmp_path: Path, monkeypatch):
    """US-01.1"""
    s3 = FakeS3({("hailprint-public", "storms.json"): b"{}"})
    monkeypatch.setattr(Path, "is_symlink", lambda self: self.name == "storms.json")

    with pytest.raises(ValueError, match="unsafe S3 key"):
        cloud.sync_down(s3, "hailprint-public", ("",), tmp_path / "data", public=True)


@pytest.mark.parametrize("git", ["folder", "file"])
@pytest.mark.parametrize("task", ["nightly", "backfill"])
def test_run_cloud_refuses_a_checkout_before_any_network_call(
    tmp_path: Path, monkeypatch, task: str, git: str
):
    """US-01.2"""
    if git == "folder":
        (tmp_path / ".git").mkdir()
    else:
        (tmp_path / ".git").write_text("gitdir: elsewhere", encoding="utf-8")
    monkeypatch.setattr(cloud, "s3_client", lambda config: pytest.fail("a network call"))

    with pytest.raises(ValueError, match="HAILPRINT_ROOT"):
        cloud.run_cloud(task, root=tmp_path, env=VALID_ENV)


def test_run_cloud_odin_and_parcels_stay_allowed_in_a_checkout(tmp_path: Path):
    """US-01.2"""
    (tmp_path / ".git").mkdir()
    folder = tmp_path / "data" / "derived" / "parcels"
    folder.mkdir(parents=True)
    for kind in ("parcel", "zip"):
        (folder / f"{kind}-counts-2026-12-13.parquet").write_bytes(b"x")

    args = {"client": FakeS3(), "root": tmp_path, "env": VALID_ENV, "run_cli": lambda argv: 0}

    assert cloud.run_cloud("odin", **args) == 0
    assert cloud.run_cloud("parcels", [date(2026, 12, 13)], **args) == 0


def test_makefile_holds_no_nightly_target():
    """US-01.2"""
    assert "nightly" not in (paths.ROOT / "Makefile").read_text(encoding="utf-8")


def test_upload_uses_the_first_client_when_the_second_build_fails(
    tmp_path: Path, monkeypatch, capsys
):
    """US-01.5"""
    first = FakeS3()
    built: list[FakeS3] = []

    def fake_s3_client(config: cloud.Config) -> FakeS3:
        if built:
            raise RuntimeError("POST https://ref.supabase.co/auth failed")
        built.append(first)
        return first

    monkeypatch.setattr(cloud, "s3_client", fake_s3_client)

    rc = cloud.run_cloud(
        "nightly", root=tmp_path, env=VALID_ENV, run_cli=_publish_cli(tmp_path, 0, [])
    )

    assert rc == 0
    assert ("hailprint-public", "storms/2024-05-28/swath.geojson") in first.objects
    captured = capsys.readouterr()
    printed = captured.err + captured.out
    assert "RuntimeError" in printed
    assert "ref.supabase.co" not in printed


def test_run_cloud_nightly_through_the_real_cli_writes_only_under_its_root(
    tmp_path: Path, monkeypatch
):
    """US-03.1: only the network edge is a stub, so each command writes by its own path."""
    day = date(2024, 5, 28)
    wcm = pd.DataFrame(
        [[1, "2024-05-28", "14:00:00", "TX", 1.0, 201, 0, 0, 0, 3, ""]],
        columns=["om", "date", "time", "st", "mag", "f1", "f2", "f3", "f4", "tz", "edat"],
    )
    wcm_zip = BytesIO()
    wcm.to_csv(wcm_zip, index=False, compression={"method": "zip", "archive_name": "wcm.csv"})
    spc = (FIXTURES / "score_spc_240528.csv").read_bytes()
    answers = {
        "www.spc.noaa.gov/wcm/": wcm_zip.getvalue(),
        "www.spc.noaa.gov/climo/": spc,
        "mesonet.agron.iastate.edu": b'{"type": "FeatureCollection", "features": []}',
        "api.ioda.inetintel.cc.gatech.edu": (FIXTURES / "ioda_empty.json").read_bytes(),
    }

    def urlopen(url, timeout=None):
        address = getattr(url, "full_url", url)
        return BytesIO(next(body for part, body in answers.items() if part in address))

    monkeypatch.setattr(urllib.request, "urlopen", urlopen)
    monkeypatch.setattr(mesh, "s3_client", lambda: FakeMrms({mesh.key_for(day): grib(field(40.0))}))
    monkeypatch.setattr(archive, "s3_client", mesh.s3_client)

    def checkout_files() -> dict[Path, int]:
        dirs = (paths.RAW_DIR.parent, paths.OUT_DIR, paths.SITE_DATA_DIR)
        return {p: p.stat().st_mtime_ns for d in dirs for p in d.rglob("*") if p.is_file()}

    before = checkout_files()
    s3 = FakeS3()

    rc = cloud.run_cloud(
        "nightly",
        client=s3,
        root=tmp_path,
        env=VALID_ENV,
        now=datetime(2024, 6, 10, tzinfo=UTC),
    )

    assert checkout_files() == before
    assert rc == 0
    for written in (
        "data/derived/index/mesh-archive.parquet",
        "data/derived/index/candidate-days.csv",
        "data/raw/spc/1955-2025_hail.csv.zip",
        "data/derived/swaths/swaths-2024-05-28.parquet",
        "data/derived/scores/scores-2024-05-28.parquet",
        "data/derived/warnings/warnings-2024-05-28.parquet",
        "data/derived/internet/internet-2024-05-28.parquet",
        "site/data/storms/2024-05-28/swath.geojson",
        "site/data/storms.json",
        "site/data/pipeline.json",
    ):
        assert (tmp_path / written).is_file(), written
    assert ("hailprint-public", "storms.json") in s3.objects
