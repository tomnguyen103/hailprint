import os
import threading
import time

import geopandas as gpd
import pandas as pd
import pyarrow.parquet as pq
import pytest
from shapely.geometry import Point

from hailprint import files, mesh


def test_write_atomic_writes_csv_and_leaves_no_tmp_sibling(tmp_path):
    path = tmp_path / "a" / "x.csv"

    files.write_atomic(pd.DataFrame({"n": [1, 2]}), path)

    assert pd.read_csv(path)["n"].tolist() == [1, 2]
    assert list(path.parent.glob("*.tmp")) == []


def test_write_atomic_parquet_carries_source_product_and_confidence(tmp_path):
    path = tmp_path / "x.parquet"

    files.write_atomic(pd.DataFrame({"n": [1]}), path)

    meta = pq.read_table(path).schema.metadata
    assert meta[b"source"] == b"noaa-mrms-pds"
    assert meta[b"product"] == b"MESH_Max_1440min_00.50"
    assert meta[b"confidence"].decode().startswith("radar-estimated hail size")


def test_write_atomic_writes_a_geodataframe_with_extra_metadata(tmp_path, monkeypatch):
    path = tmp_path / "g.parquet"
    gdf = gpd.GeoDataFrame({"n": [1]}, geometry=[Point(100.0, 200.0)], crs="EPSG:2278")
    targets: list[object] = []
    orig_to_parquet = gpd.GeoDataFrame.to_parquet

    def spy_to_parquet(self, dest, *args, **kwargs):
        targets.append(dest)
        return orig_to_parquet(self, dest, *args, **kwargs)

    monkeypatch.setattr(gpd.GeoDataFrame, "to_parquet", spy_to_parquet)

    files.write_atomic(gdf, path, metadata={"file_count": "1"})

    assert len(targets) == 1 and hasattr(targets[0], "getvalue")
    roundtrip = gpd.read_parquet(path)
    assert len(roundtrip) == 1
    assert roundtrip.crs.to_epsg() == 2278
    assert roundtrip.geometry.iloc[0].equals(Point(100.0, 200.0))
    meta = pq.read_schema(path).metadata
    assert meta[b"source"] == b"noaa-mrms-pds"
    assert meta[b"file_count"] == b"1"
    assert b"geo" in meta


def test_write_atomic_ignores_a_stale_tmp_file_from_another_run(tmp_path):
    path = tmp_path / "x.parquet"
    stale = tmp_path / "x.parquet.tmp"
    stale.write_bytes(b"another run is writing here")

    files.write_atomic(pd.DataFrame({"n": [1]}), path)

    assert pq.read_table(path)["n"].to_pylist() == [1]
    assert stale.read_bytes() == b"another run is writing here"


def test_write_atomic_rejects_the_forbidden_word_in_caller_metadata(tmp_path):
    path = tmp_path / "x.parquet"

    for bad in ({"confidence": "Hail Damage score"}, {"damage_score": "1"}):
        with pytest.raises(ValueError):
            files.write_atomic(pd.DataFrame({"n": [1]}), path, bad)

    assert not path.exists()
    assert list(tmp_path.glob("*.tmp")) == []


def test_provenance_constants_match_the_mesh_module():
    assert files.PRODUCT == mesh.PRODUCT
    assert files.SOURCE == mesh.BUCKET


def test_write_atomic_failure_keeps_the_old_file_and_leaves_no_tmp(tmp_path, monkeypatch):
    path = tmp_path / "g.parquet"
    gdf = gpd.GeoDataFrame({"n": [1]}, geometry=[Point(0, 0)], crs="EPSG:4326")
    files.write_atomic(gdf, path)
    before = path.read_bytes()

    def boom(self, *args, **kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(gpd.GeoDataFrame, "to_parquet", boom)
    with pytest.raises(OSError):
        files.write_atomic(gdf, path)

    assert path.read_bytes() == before
    assert list(tmp_path.glob("*.tmp")) == []


def test_write_text_atomic_writes_utf8_and_keeps_the_old_file_on_failure(tmp_path, monkeypatch):
    path = tmp_path / "a" / "x.csv"

    files.write_text_atomic("one\r\n", path)
    assert path.read_bytes() == b"one\r\n"

    def boom(self, *args, **kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(type(path), "write_bytes", boom)
    with pytest.raises(OSError):
        files.write_text_atomic("two\n", path)

    monkeypatch.undo()
    assert path.read_bytes() == b"one\r\n"
    assert list(path.parent.glob("*.tmp")) == []


def test_lock_refuses_a_second_holder_and_is_gone_after_an_exception(tmp_path):
    path = tmp_path / "a" / "publish.lock"

    with pytest.raises(OSError, match="disk full"):
        with files.lock(path):
            assert path.read_text(encoding="utf-8") == str(os.getpid())
            with pytest.raises(RuntimeError, match="another run"):
                with files.lock(path):
                    pass
            assert path.exists()
            raise OSError("disk full")

    assert not path.exists()


def test_write_atomic_rejects_owner_columns_and_forbidden_word_in_metadata(tmp_path):
    path = tmp_path / "x.parquet"
    with pytest.raises(ValueError, match="owner"):
        files.write_atomic(pd.DataFrame({"CurrOwner": ["A"]}), path)
    with pytest.raises(ValueError, match="damage"):
        files.write_atomic(pd.DataFrame({"n": [1]}), path, metadata={"note": "hail damage"})
    with pytest.raises(ValueError, match="damage"):
        files.write_atomic(pd.DataFrame({"note": ["hail damage"]}), path)
    assert not path.exists()


def test_write_bytes_atomic_writes_bytes_and_leaves_no_tmp_sibling(tmp_path):
    """Verify write_bytes_atomic writes payload atomically and leaves no .tmp file."""
    path = tmp_path / "b" / "raw.bin"
    files.write_bytes_atomic(b"payload", path)
    assert path.read_bytes() == b"payload"
    assert list(path.parent.glob("*.tmp")) == []


def test_lock_evicts_stale_dead_pid_and_acquires_lock(tmp_path, monkeypatch):
    """Verify files.lock evicts a dead PID lock and acquires the lock for the current process."""
    path = tmp_path / "a" / "publish.lock"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("99999999", encoding="utf-8")
    monkeypatch.setattr(files, "_pid_alive", lambda pid: pid == os.getpid())

    with files.lock(path):
        assert path.read_text(encoding="utf-8") == str(os.getpid())
    assert not path.exists()


def test_evict_stale_lock_restores_lock_when_racing_process_writes_live_pid(tmp_path, monkeypatch):
    """Verify stale lock claim restores live locks and never overwrites a third-process lock."""
    path = tmp_path / "a" / "publish.lock"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("99999999", encoding="utf-8")
    monkeypatch.setattr(files, "_pid_alive", lambda pid: pid in (os.getpid(), 424242))
    orig_replace = os.replace

    def racing_replace(src, dst):
        if src == path:
            path.write_text(str(os.getpid()), encoding="utf-8")
        return orig_replace(src, dst)

    monkeypatch.setattr(files.os, "replace", racing_replace)
    with pytest.raises(RuntimeError, match="another run holds it"):
        with files.lock(path):
            pass
    assert path.read_text(encoding="utf-8") == str(os.getpid())

    # Second race: a third process (424242) creates `path` right before `os.link(claim, path)`.
    path.write_text("99999999", encoding="utf-8")
    orig_link = os.link

    def racing_link(src, dst):
        path.write_text("424242", encoding="utf-8")
        return orig_link(src, dst)

    monkeypatch.setattr(files.os, "link", racing_link)
    with pytest.raises(RuntimeError, match="another run holds it"):
        with files.lock(path):
            pass
    assert path.read_text(encoding="utf-8") == "424242"
    assert list(path.parent.glob("*.stale.*")) == []

    # Third case: filesystem rejects os.link with OSError; fallback O_EXCL write restores claim.
    path.write_text("99999999", encoding="utf-8")
    monkeypatch.setattr(
        files.os,
        "link",
        lambda src, dst: (_ for _ in ()).throw(OSError("hard links unsupported")),
    )
    with pytest.raises(RuntimeError, match="another run holds it"):
        with files.lock(path):
            pass
    assert path.read_text(encoding="utf-8") == str(os.getpid())
    assert list(path.parent.glob("*.stale.*")) == []

    # Fourth case: os.link fails AND a third process (424242) creates path before O_EXCL restore.
    path.write_text("99999999", encoding="utf-8")

    def racing_failing_link(src, dst):
        path.write_text("424242", encoding="utf-8")
        raise OSError("hard links unsupported")

    monkeypatch.setattr(files.os, "link", racing_failing_link)
    with pytest.raises(RuntimeError, match="another run holds it"):
        with files.lock(path):
            pass
    assert path.read_text(encoding="utf-8") == "424242"
    assert list(path.parent.glob("*.stale.*")) == []


def _age(path, seconds):
    old = time.time() - seconds
    os.utime(path, (old, old))


def _wait_until(predicate, timeout=2.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.01)
    return predicate()


def test_lock_heartbeat_refreshes_the_mtime_and_keeps_a_second_run_out(tmp_path, monkeypatch):
    path = tmp_path / "publish.lock"
    monkeypatch.setattr(files, "HEARTBEAT_S", 0.05)

    with files.lock(path):
        _age(path, files.STALE_LOCK_S + 100)
        assert _wait_until(lambda: time.time() - path.stat().st_mtime < files.STALE_LOCK_S)
        with pytest.raises(RuntimeError, match="another run"):
            with files.lock(path):
                pass
        assert path.read_text(encoding="utf-8") == str(os.getpid())

    assert not path.exists()


def test_lock_without_a_heartbeat_is_evicted_after_the_stale_age(tmp_path):
    path = tmp_path / "publish.lock"
    path.write_text(str(os.getpid()), encoding="utf-8")
    _age(path, files.STALE_LOCK_S + 100)

    with files.lock(path):
        assert path.read_text(encoding="utf-8") == str(os.getpid())

    assert not path.exists()


def test_lock_heartbeat_stops_after_an_exception(tmp_path, monkeypatch):
    path = tmp_path / "publish.lock"
    monkeypatch.setattr(files, "HEARTBEAT_S", 0.05)

    with pytest.raises(OSError, match="disk full"):
        with files.lock(path):
            raise OSError("disk full")

    assert not path.exists()
    assert not [t for t in threading.enumerate() if t.name == "lock-heartbeat"]


def test_lock_leaves_a_lock_another_run_replaced(tmp_path, monkeypatch):
    path = tmp_path / "publish.lock"
    monkeypatch.setattr(files, "HEARTBEAT_S", 0.05)

    with files.lock(path):
        path.write_text("99999999", encoding="utf-8")
        _age(path, 500)
        aged = path.stat().st_mtime
        time.sleep(0.3)
        assert path.stat().st_mtime == aged

    assert path.read_text(encoding="utf-8") == "99999999"


def test_lock_heartbeat_continues_after_a_failed_ownership_read(tmp_path, monkeypatch):
    path = tmp_path / "publish.lock"
    aside = tmp_path / "aside.lock"
    monkeypatch.setattr(files, "HEARTBEAT_S", 0.05)
    failed_read = threading.Event()
    real_owner = files._lock_owner

    def spy_owner(p):
        owner = real_owner(p)
        if owner is None:
            failed_read.set()
        return owner

    monkeypatch.setattr(files, "_lock_owner", spy_owner)

    with files.lock(path):
        os.replace(path, aside)
        assert failed_read.wait(5)
        os.replace(aside, path)
        _age(path, files.STALE_LOCK_S + 100)
        assert _wait_until(lambda: time.time() - path.stat().st_mtime < files.STALE_LOCK_S)

    assert not path.exists()


@pytest.mark.parametrize(
    ("frame", "metadata"),
    [
        (pd.DataFrame({"n": [1]}), {"note": "from currowner"}),
        (pd.DataFrame({"note": ["mail_addr_1 kept"]}), None),
    ],
)
def test_write_atomic_rejects_an_owner_field_name_in_metadata_or_a_cell(tmp_path, frame, metadata):
    with pytest.raises(ValueError, match="owner field"):
        files.write_atomic(frame, tmp_path / "x.parquet", metadata)

    assert list(tmp_path.iterdir()) == []


def test_the_lock_heartbeat_is_shorter_than_the_stale_age():
    # a longer heartbeat lets a second run evict a live lock
    assert files.HEARTBEAT_S < files.STALE_LOCK_S


def test_an_eviction_does_not_move_a_lock_that_changed_after_the_stale_test(tmp_path, monkeypatch):
    path = tmp_path / "publish.lock"
    path.write_text("99999999", encoding="utf-8")

    def alive(pid):
        if pid == 99999999:  # a second run takes the lock between the stale test and the move
            path.write_text("424242", encoding="utf-8")
            return False
        return True

    moved = []
    real_replace = os.replace

    def spy_replace(src, dst):
        moved.append(src)
        return real_replace(src, dst)

    monkeypatch.setattr(files, "_pid_alive", alive)
    monkeypatch.setattr(files.os, "replace", spy_replace)

    with pytest.raises(RuntimeError, match="another run"):
        with files.lock(path):
            pass

    assert moved == []
    assert path.read_text(encoding="utf-8") == "424242"


def test_a_holder_that_lost_its_lock_writes_nothing(tmp_path):
    path = tmp_path / "publish.lock"
    target = tmp_path / "storms.json"
    target.write_text("old", encoding="utf-8")

    with files.lock(path):
        path.write_text("99999999", encoding="utf-8")
        with pytest.raises(RuntimeError, match="lost the lock"):
            files.write_text_atomic("new", target)

    assert target.read_text(encoding="utf-8") == "old"
    assert list(tmp_path.glob("*.tmp")) == []
    files.write_text_atomic("new", target)  # the lost lock ends with its block
    assert target.read_text(encoding="utf-8") == "new"


def test_a_lock_that_a_write_saw_lost_stays_lost(tmp_path):
    """The publish run catches the error of one day and goes on with the next."""
    path, target = tmp_path / "publish.lock", tmp_path / "storms.json"
    with files.lock(path):
        path.write_text("1", encoding="utf-8")
        with pytest.raises(RuntimeError, match="lost the lock"):
            files.write_text_atomic("late", target)
        path.unlink()  # the other run ends
        with pytest.raises(RuntimeError, match="lost the lock"):
            files.write_text_atomic("late", target)
    assert not target.exists()


def test_a_lock_the_heartbeat_saw_lost_stays_lost(tmp_path, monkeypatch):
    path = tmp_path / "publish.lock"
    monkeypatch.setattr(files, "HEARTBEAT_S", 0.01)

    with files.lock(path):
        path.write_text("99999999", encoding="utf-8")
        assert _wait_until(
            lambda: not [t for t in threading.enumerate() if t.name == "lock-heartbeat"]
        )
        path.unlink()  # the other run finished and removed its lock
        with pytest.raises(RuntimeError, match="lost the lock"):
            files.write_text_atomic("new", tmp_path / "storms.json")


def test_a_failed_pid_write_leaves_no_lock(tmp_path, monkeypatch):
    path = tmp_path / "publish.lock"
    real_fdopen = os.fdopen

    def full_disk(fd, *args, **kwargs):
        handle = real_fdopen(fd, *args, **kwargs)

        def fail(_text):
            raise OSError("disk full")

        handle.write = fail
        return handle

    monkeypatch.setattr(files.os, "fdopen", full_disk)

    with pytest.raises(OSError, match="disk full"):
        with files.lock(path):
            pass

    assert not path.exists()


@pytest.mark.parametrize(
    "column",
    [
        pd.Series(["fine", "Hail DAMAGE"], dtype="category"),
        pd.Series([["fine"], ["Hail DAMAGE"]]),
        pd.Series([b"Hail DAMAGE", None]),
    ],
)
def test_write_atomic_scans_each_non_numeric_column_as_text(tmp_path, column):
    with pytest.raises(ValueError, match="forbidden word in cell"):
        files.write_atomic(pd.DataFrame({"note": column}), tmp_path / "x.parquet")

    assert list(tmp_path.iterdir()) == []


def test_two_threads_that_write_one_path_do_not_share_a_tmp_file(tmp_path, monkeypatch):
    path = tmp_path / "x.json"
    written, resume = threading.Event(), threading.Event()
    real_write = type(path).write_bytes
    errors: list[BaseException] = []

    def pause_first(self, data):
        count = real_write(self, data)
        if data == b"first":
            written.set()
            resume.wait(5)
        return count

    def first():
        try:
            files.write_bytes_atomic(b"first", path)
        except BaseException as exc:
            errors.append(exc)

    monkeypatch.setattr(type(path), "write_bytes", pause_first)
    thread = threading.Thread(target=first)
    thread.start()
    assert written.wait(5)
    files.write_bytes_atomic(b"second", path)
    resume.set()
    thread.join(5)

    assert errors == []
    assert path.read_bytes() == b"first"
    assert list(tmp_path.glob("*.tmp")) == []


def test_a_failed_fsync_keeps_the_old_file_and_leaves_no_tmp(tmp_path, monkeypatch):
    path = tmp_path / "x.json"
    path.write_bytes(b"old")

    def fail(_fd):
        raise OSError("fsync failed")

    monkeypatch.setattr(files.os, "fsync", fail)

    with pytest.raises(OSError, match="fsync failed"):
        files.write_bytes_atomic(b"new", path)

    assert path.read_bytes() == b"old"
    assert list(tmp_path.glob("*.tmp")) == []
