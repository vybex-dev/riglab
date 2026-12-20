"""Prepare a GitHub Release: check the version, cut the changelog section, write a policy score card.

Usage (the release workflow runs this; you can too):
    python scripts/release_notes.py v0.1.0 --out release_notes.md
Checks that the tag, pyproject.toml, CITATION.cff and CHANGELOG.md all name the same version, then
writes the release notes (that changelog section plus a table of every policy and its score card).
Exits 1 with a plain message if anything disagrees, so a release cannot go out half-updated.
"""

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def project_version() -> str:
    m = re.search(r'^version\s*=\s*"([^"]+)"', (ROOT / "pyproject.toml").read_text(), re.M)
    return m.group(1) if m else ""


def citation_version() -> str:
    m = re.search(r"^version:\s*([^\s#]+)", (ROOT / "CITATION.cff").read_text(), re.M)
    return m.group(1) if m else ""


def changelog_section(version: str) -> str | None:
    """The text under '## [version] - date', up to the next '## ' heading."""
    text = (ROOT / "CHANGELOG.md").read_text()
    m = re.search(rf"^## \[{re.escape(version)}\][^\n]*\n(.*?)(?=^## |\Z)", text, re.M | re.S)
    return m.group(1).strip() if m else None


def score_card() -> str:
    doc = json.loads((ROOT / "policies" / "policies.json").read_text())
    rows = ["| Policy | Version | File | Score card |", "|---|---|---|---|"]
    for v in doc["versions"]:
        mark = " (default)" if v["id"] == doc["default"] else ""
        rows.append(f"| `{v['id']}`{mark} | {v['semver']} | `{v['file']}` | {v['card']} |")
    return "\n".join(rows)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("tag", help="the tag being released, for example v0.1.0")
    ap.add_argument("--out", default="release_notes.md")
    args = ap.parse_args()
    version = args.tag[1:] if args.tag.startswith("v") else args.tag

    problems = []
    if project_version() != version:
        problems.append(f"pyproject.toml says {project_version() or 'nothing'}, the tag says {version}")
    if citation_version() != version:
        problems.append(f"CITATION.cff says {citation_version() or 'nothing'}, the tag says {version}")
    section = changelog_section(version)
    if not section:
        problems.append(f"CHANGELOG.md has no '## [{version}]' section (move the Unreleased entries under it)")
    if problems:
        print("Not ready to release:")
        for p in problems:
            print("  - " + p)
        return 1

    notes = f"{section}\n\n## Policies\n\n{score_card()}\n\nThe frozen 500-case scores in the card come from `policies/policies.json`. See the release gate in the docs before adding a new policy.\n"
    Path(args.out).write_text(notes)
    print(f"Wrote {args.out} for {args.tag}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
