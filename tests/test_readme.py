"""README names every CLI command, every week report, and the cloud tasks."""

import json
import re
import subprocess

from hailprint import mesh, paths
from hailprint.__main__ import build_parser
from hailprint.swath import FORBIDDEN_WORD
from tests.test_wording import PHRASES, phrase_pattern

README = (paths.ROOT / "README.md").read_text(encoding="utf-8")
GLOSSARY = (paths.ROOT / "GLOSSARY.md").read_text(encoding="utf-8")
DESIGN = (paths.ROOT / "design.md").read_text(encoding="utf-8")
GETTING_STARTED = (paths.ROOT / "docs" / "getting-started.md").read_text(encoding="utf-8")
SITE_README = (paths.ROOT / "site" / "README.md").read_text(encoding="utf-8")
CLAUDE_MD = (paths.ROOT / "CLAUDE.md").read_text(encoding="utf-8")
VERCEL = json.loads((paths.ROOT / "vercel.json").read_text(encoding="utf-8"))


def test_readme_names_every_cli_command():
    match = re.search(r"\{([a-z,]+)\}", build_parser().format_help())
    assert match is not None
    for name in match.group(1).split(","):
        assert f"hailprint {name}" in README, name


def test_readme_names_every_week_report():
    reports = sorted((paths.ROOT / "docs" / "reports").glob("week-*.md"))
    assert reports
    for path in reports:
        assert f"docs/reports/{path.name}" in README, path.name


def test_readme_names_the_cloud_tasks():
    for task in ("hailprint cloud nightly", "hailprint cloud odin", "hailprint cloud backfill"):
        assert task in README, task
    for old_script in ("scripts/deploy.sh", "scripts/nightly.sh", "scripts/hailprint.cron"):
        assert old_script not in README, old_script


def test_readme_holds_no_live_map_sentence():
    assert "live map" not in README


def test_readme_glossary_and_design_match_shipped_features():
    assert "six short pages" in README
    assert "impacts" in README
    assert "hit, miss, false alarm, and correct negatives" in GLOSSARY
    assert "hit, miss, false alarm, correct negatives" in DESIGN
    assert "max report size" in DESIGN
    assert not hasattr(mesh, "prefix")
    assert not (paths.ROOT / "site" / "src" / "areas" / "storms.tsx").exists()


def test_vercel_json_serves_security_headers():
    headers_blocks = VERCEL.get("headers", [])
    assert headers_blocks
    headers = {h["key"]: h["value"] for b in headers_blocks for h in b.get("headers", [])}
    assert headers.get("X-Content-Type-Options") == "nosniff"
    assert headers.get("X-Frame-Options") == "DENY"
    assert headers.get("Referrer-Policy") == "strict-origin-when-cross-origin"
    assert headers.get("Permissions-Policy") == "geolocation=(self), camera=(), microphone=()"
    csp = headers.get("Content-Security-Policy", "")
    assert "frame-ancestors 'none'" in csp
    assert "object-src 'none'" in csp
    assert "script-src 'self' blob:;" in csp
    assert "blob:" in csp
    assert "img-src 'self' data: blob: https://protomaps.github.io;" in csp
    # one named project: a wildcard lets a script send data to any Supabase project
    assert re.search(
        r"connect-src 'self' https://[a-z0-9]{20}\.supabase\.co https://protomaps\.github\.io;", csp
    )
    assert "*" not in csp
    for retired in (
        "https://api.weather.gov",
        "https://ornl.opendatasoft.com",
        "https://api.ioda.inetintel.cc.gatech.edu",
    ):
        assert retired not in csp, retired


def test_corporate_chassis_csp_fonts_and_design_frontmatter():
    index_html = (paths.ROOT / "site" / "index.html").read_text(encoding="utf-8")
    pkg = json.loads((paths.ROOT / "site" / "package.json").read_text(encoding="utf-8"))
    deps = pkg.get("dependencies", {})
    assert "@fontsource-variable/source-serif-4" not in deps
    assert "theme: corporate-standard-v1" in DESIGN
    assert "stitch-project: 6567773575427554988" in DESIGN
    assert '<script src="/theme-init.js"></script>' in index_html
    assert (paths.ROOT / "site" / "public" / "theme-init.js").exists()
    assert not re.search(r"<script(?![^>]*\bsrc=)[^>]*>", index_html)
    assert "script-src 'self' blob:" in SITE_README


def test_getting_started_names_every_cli_command_and_stays_clean():
    match = re.search(r"\{([a-z,]+)\}", build_parser().format_help())
    assert match is not None
    for name in match.group(1).split(","):
        assert f"hailprint {name}" in GETTING_STARTED, name
    for doc_name, text in (
        ("docs/getting-started.md", GETTING_STARTED),
        ("site/README.md", SITE_README),
    ):
        assert FORBIDDEN_WORD not in text.lower(), doc_name
        for phrase in PHRASES:
            assert phrase_pattern(phrase).search(text) is None, (doc_name, phrase)


def test_docs_and_cleanup_contracts_match_shipped_code():
    assert "/api/live" in SITE_README
    assert "uv run python api/live.py" in SITE_README
    assert "site/src/storms/layers-control.tsx" in CLAUDE_MD
    assert "live-check" not in GLOSSARY
    assert "Live status check" not in GLOSSARY
    assert not (paths.ROOT / "audit_review.md").exists()
    assert not (paths.ROOT / "site" / "src" / "shell" / "proof-strip.tsx").exists()
    assert not (paths.ROOT / "site" / "src" / "live" / "live-check.ts").exists()


def test_basemap_pmtiles_exists_and_has_valid_magic_header():
    basemap = paths.ROOT / "site" / "public" / "basemap.pmtiles"
    assert basemap.exists()
    with basemap.open("rb") as fh:
        assert fh.read(8) == b"PMTiles\x03"
    gitignore = (paths.ROOT / ".gitignore").read_text(encoding="utf-8")
    assert "!site/public/basemap.pmtiles" in gitignore.splitlines()
    site_readme = (paths.ROOT / "site" / "README.md").read_text(encoding="utf-8")
    assert "!site/public/basemap.pmtiles" in site_readme
    assert "The file is gitignored." not in site_readme


def test_the_old_job_platform_stays_only_in_history():
    """US-04.1"""
    # docs/operations.md holds the cutover steps, which must name the old platform
    history = ("docs/DECISIONS.md", "docs/operations.md")
    folders = ("docs/plans/", "docs/reports/", "docs/audits/")
    tracked = subprocess.run(
        ["git", "ls-files", "-z"], cwd=paths.ROOT, check=True, capture_output=True, text=True
    ).stdout.split("\0")
    needle = re.compile(rb"trigger\.dev", re.IGNORECASE)
    found = [
        name
        for name in tracked
        if name
        and name not in history
        and not name.startswith((*folders, "tests/fixtures/"))
        and (paths.ROOT / name).is_file()
        and needle.search((paths.ROOT / name).read_bytes())
    ]
    assert found == []
