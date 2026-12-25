"""The publish run: the site data files per storm date, the storms index, and the pipeline file.

The caller holds the publish lock. A run reads the directories of `Dirs` and writes under
`Dirs.site`.
"""

import json
import sys
from collections.abc import Mapping
from datetime import date, datetime
from pathlib import Path
from typing import NamedTuple

import geopandas as gpd
import pandas as pd

from hailprint import (
    archive,
    candidates,
    files,
    internet,
    power,
    publish,
    reports,
    runs,
    sbw,
    swath,
)

# the exit code of a publish that failed some dates and built at least one;
# cloud nightly and backfill also return it when a step before a clean publish failed
PARTIAL_EXIT = 3


class Dirs(NamedTuple):
    """The directories of one publish run."""

    parcels: Path
    warnings: Path
    power: Path
    internet: Path
    site: Path


class PartialPublish(ValueError):
    """Some storm dates failed and at least one date published; `failed` names the dates.

    The CLI exits `PARTIAL_EXIT` for it, and the cloud task still uploads.
    """

    def __init__(self, failed: list[str]) -> None:
        super().__init__(f"publish failed for: {', '.join(failed)}")
        self.failed = failed


def archive_summary() -> dict | None:
    """The archive coverage from the archive index, or None without an index."""
    if not archive.INDEX_PATH.exists():
        return None
    try:
        return publish.archive_summary(pd.read_parquet(archive.INDEX_PATH))
    except (OSError, ValueError, KeyError, *runs.UNREADABLE) as exc:
        raise ValueError(
            f"{archive.INDEX_PATH}: not a readable archive index, run hailprint index again"
        ) from exc


def pipeline_doc(
    old_runs: list[dict],
    storm_dates: list[str],
    receipts: list[dict],
    summary: dict | None,
    file_count: int,
    run_time: datetime,
    skipped_layers: Mapping[publish.LayerKind, int] | None = None,
) -> dict:
    """Build the pipeline document: this run, the archive coverage, the sources.

    `storm_dates` are the dates of this run. `receipts` are the per-date receipts (pairs, ZIP
    counts, power, internet, and warnings) of every published storm date, so the sources cover
    the whole index and not this run alone.
    """
    run = publish.run_entry(storm_dates, file_count, run_time, skipped_layers=skipped_layers)
    return publish.pipeline_doc(
        publish.merge_runs(old_runs, run), summary, publish.sources_of(receipts), run_time
    )


_LAYER_SOURCE = {
    "warnings": publish.warnings_source,
    "power": publish.power_source,
    "internet": publish.internet_source,
}


def impact_layer(
    kind: publish.LayerKind,
    path: Path,
    storm_date: date,
    run_time: datetime,
    skipped: dict[publish.LayerKind, int] | None = None,
) -> str | None:
    """The serialised JSON text of one impact layer, or None for a missing or bad file.

    An internet file without a ratio also gives None. A bad file is one that cannot be read,
    lacks the source metadata, or fails the document build (a missing column, a wrong column
    type, a county whose steps differ from the window). `publish.layer_doc`, `validate`, and
    `dumps` run once here, so a bad file skips only the layer of its date.
    """
    if not path.exists():
        return None
    try:
        frame = (gpd.read_parquet if kind == "warnings" else pd.read_parquet)(path)
        if kind == "internet" and not bool(frame["ratio"].notna().any()):
            return None
        source = _LAYER_SOURCE[kind](path)
        doc = publish.layer_doc(kind, frame, source, storm_date, run_time)
        publish.validate(doc, kind)
        return publish.dumps(doc, kind)
    except runs.UNREADABLE as exc:  # an explicit `<kind> <date>` run rebuilds the file
        print(f"{path.name}: unreadable, {kind} layer skipped: {exc!r}", file=sys.stderr)
        if skipped is not None:
            skipped[kind] = skipped.get(kind, 0) + 1
        return None


def stale_files(written: list[Path], with_internet: bool, site: Path) -> set[Path]:
    """The existing published files that this run leaves stale.

    A stale file is a ZIP count, warnings, power, or internet file of a date that this run
    published, when this run did not write that file. A run without `--with-internet` also makes
    every internet file stale, also of a date that this run does not publish.
    """
    names = (publish.ZIPS_FILE, publish.WARNINGS_FILE, publish.POWER_FILE, publish.INTERNET_FILE)
    stale = {folder / name for folder in {path.parent for path in written} for name in names}
    if not with_internet:
        stale |= set((site / publish.STORMS_DIR).glob(f"*/{publish.INTERNET_FILE}"))
    return {path for path in stale - set(written) if path.exists()}


def remove_stale(paths: set[Path], with_internet: bool) -> None:
    """Remove the stale files after the index write. A failed removal prints one line."""
    for path in sorted(paths):
        try:
            path.unlink()
        except OSError as exc:
            print(f"{path.parent.name}/{path.name}: not removed: {exc}", file=sys.stderr)
        else:
            if path.name == publish.INTERNET_FILE and not with_internet:
                print(f"{path.parent.name}: removed {path.name}, this run has no --with-internet")


def _without_run_time(doc: object) -> object:
    """The document with the `run_time` of its top-level receipt removed."""
    if isinstance(doc, dict) and isinstance(doc.get("receipt"), dict):
        receipt = {k: v for k, v in doc["receipt"].items() if k != "run_time"}
        return doc | {"receipt": receipt}
    return doc


def _same_but_run_time(path: Path, body: str) -> bool:
    """True when the file at `path` validates and equals `body` outside `receipt.run_time`.

    A missing, unreadable, or schema-invalid file gives False, so the run writes it.
    """
    try:
        old = publish.read_published(path, path.stem)
    except (OSError, ValueError):
        return False
    return _without_run_time(old) == _without_run_time(json.loads(body))


def run(
    selected: list[tuple[date, Path]], dirs: Dirs, *, with_internet: bool, now: datetime
) -> list[Path]:
    """Write the site data files per storm date, then the storms index, then the pipeline file.

    A date without an SPC daily CSV is skipped. A date that fails a check writes no file and is
    named in the final error. A bad warnings, power, or internet file skips that layer of its
    date and fails nothing.
    The index holds the dates of this run over the entries of the earlier runs.
    A malformed storms.json, pipeline.json, or archive index, a malformed per-date file of an
    earlier run, or a new index or pipeline document that fails its check stops the run before
    any write. Without `with_internet` no date gets an internet.json
    and a stale one is removed. The run removes every stale file after the index write, so a run
    that fails before the write leaves the old index and the old files together.
    A per-date file whose content differs from the file on disk only in `receipt.run_time` keeps
    its old bytes, so `run_time` is the run that last changed the file content.
    """
    if not candidates.CANDIDATES_PATH.exists():
        raise FileNotFoundError(f"run hailprint candidates first: {candidates.CANDIDATES_PATH}")
    candidate_facts = candidates.read_facts(candidates.CANDIDATES_PATH)
    index_path = dirs.site / "storms.json"
    pipeline_path = dirs.site / publish.PIPELINE_FILE
    old = publish.read_published(index_path, "storms")["storms"] if index_path.exists() else []
    skipped = candidates.read_skipped(candidates.CANDIDATES_PATH.with_name(candidates.SKIPPED_FILE))
    # a day whose CSV failed keeps its known facts; any other day with no row has no report now
    facts = {e["storm_date"]: e for e in old if e["storm_date"] in skipped} | candidate_facts
    old_runs = (
        publish.read_published(pipeline_path, "pipeline")["runs"] if pipeline_path.exists() else []
    )
    summary = archive_summary()
    run_time = now
    built: list[tuple[date, dict[str, str], dict]] = []
    entries, written, failed = [], [], []
    skipped_layers: dict[publish.LayerKind, int] = dict.fromkeys(publish.IMPACT_KEYS, 0)
    file_count = 0
    for storm_date, swath_path in selected:
        try:
            text = candidates.daily_csv(storm_date, candidates.DAILY_DIR, now.date())
        except RuntimeError as exc:
            print(f"{storm_date}: SPC fetch failed: {exc!r}", file=sys.stderr)
            failed.append(storm_date.isoformat())
            continue
        if text is None:
            print(f"{storm_date}: no SPC daily CSV, skipped", file=sys.stderr)
            continue
        zips_path = dirs.parcels / f"zip-counts-{storm_date}.parquet"
        has_zips = zips_path.exists()
        spc = publish.spc_source(storm_date)
        hcad = publish.hcad_source(zips_path.name) if has_zips else None
        day_skipped: dict[publish.LayerKind, int] = {}
        try:
            mrms, max_mesh_mm = publish.swath_source(swath_path)
            texts, entry = publish.build_day(
                storm_date,
                gpd.read_parquet(swath_path),
                reports.nearby_reports(storm_date, text),
                mrms=mrms,
                max_mesh_mm=max_mesh_mm,
                spc=spc,
                zips=pd.read_parquet(zips_path) if has_zips else None,
                hcad=hcad,
                facts=facts.get(storm_date.isoformat()),
                run_time=run_time,
                warnings=impact_layer(
                    "warnings",
                    dirs.warnings / sbw.file_name(storm_date),
                    storm_date,
                    run_time,
                    skipped=day_skipped,
                ),
                power=impact_layer(
                    "power",
                    dirs.power / power.day_file_name(storm_date),
                    storm_date,
                    run_time,
                    skipped=day_skipped,
                ),
                # shortcut: internet publish gated by --with-internet, remove the gate when IODA
                # replies
                internet=impact_layer(
                    "internet",
                    dirs.internet / internet.file_name(storm_date),
                    storm_date,
                    run_time,
                    skipped=day_skipped,
                )
                if with_internet
                else None,
            )
        except runs.UNREADABLE as exc:  # a required file fails its date; the other dates publish
            detail = f"{type(exc).__name__}: {exc}" if isinstance(exc, ValueError) else repr(exc)
            print(f"{storm_date}: {detail}", file=sys.stderr)
            failed.append(storm_date.isoformat())
            continue
        for kind, count in day_skipped.items():
            skipped_layers[kind] += count
        built.append((storm_date, texts, entry))
    if not built:
        raise RuntimeError(
            "no storm date was published" + (f"; failed: {', '.join(failed)}" if failed else "")
        )
    built_dates = {storm_date.isoformat() for storm_date, _, _ in built}
    untouched = [e for e in old if e["storm_date"] not in built_dates]
    untouched_absent = (
        frozenset((dirs.site / publish.STORMS_DIR).glob(f"*/{publish.INTERNET_FILE}"))
        if not with_internet
        else frozenset()
    )
    untouched_receipts = publish.index_receipts(
        publish.merge_entries(untouched, [], dirs.site, absent=untouched_absent), dirs.site
    )
    # the files that change; a kept file stays out, so its receipt comes from the disk
    pending: dict[Path, str] = {}
    for storm_date, texts, entry in built:
        folder = dirs.site / publish.STORMS_DIR / storm_date.isoformat()
        for name, body in texts.items():
            path = folder / name
            if not _same_but_run_time(path, body):
                pending[path] = body
            written.append(path)
        entries.append(entry)
        file_count += len(texts)
    stale = stale_files(written, with_internet, dirs.site)
    merged = publish.merge_entries(
        old, entries, dirs.site, absent=frozenset(stale), pending=pending
    )
    built_entries = [e for e in merged if e["storm_date"] in built_dates]
    receipts = untouched_receipts + publish.index_receipts(built_entries, dirs.site, pending)
    doc = publish.storms_doc(merged, run_time)
    this_run = [entry["storm_date"] for entry in entries]
    pipeline = pipeline_doc(
        old_runs, this_run, receipts, summary, file_count, run_time, skipped_layers=skipped_layers
    )
    # both documents pass validate and dumps before the first write
    publish.validate(doc, "storms")
    publish.validate(pipeline, "pipeline")
    index_text = publish.dumps(doc, "storms")
    pipeline_text = publish.dumps(pipeline, "pipeline")
    for path, body in pending.items():
        files.write_text_atomic(body, path)
    for storm_date, texts, _ in built:
        print(f"{storm_date}: published {len(texts)} files")
    written.append(files.write_text_atomic(index_text, index_path))
    print(f"storms index: {len(doc['storms'])} entries")
    written.append(files.write_text_atomic(pipeline_text, pipeline_path))
    print(f"published {publish.PIPELINE_FILE} ({len(pipeline['runs'])} runs)")
    remove_stale(stale, with_internet)
    print(f"confidence: {swath.CONFIDENCE}")
    if failed:
        raise PartialPublish(failed)
    return written
