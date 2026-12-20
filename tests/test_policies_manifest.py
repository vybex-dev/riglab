"""The policy version list (policies/policies.json) is well formed.

Why: the website and the release steps read this file. Each policy needs an id, a valid semantic
version, a score card and an .onnx file that exists, and no two entries may share an id or a version.
"""

import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MANIFEST = ROOT / "policies" / "policies.json"
# https://semver.org/ (the official regular expression)
SEMVER = re.compile(
    r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)"
    r"(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?"
    r"(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$"
)


class PolicyManifest(unittest.TestCase):
    def setUp(self):
        self.doc = json.loads(MANIFEST.read_text())
        self.versions = self.doc["versions"]

    def test_default_exists(self):
        self.assertIn(self.doc["default"], [v["id"] for v in self.versions])

    def test_every_entry_has_the_fields(self):
        for v in self.versions:
            for key in ("id", "semver", "label", "file", "card"):
                self.assertTrue(v.get(key), f"{v.get('id')}: missing {key}")

    def test_semver_is_valid_and_unique(self):
        seen = set()
        for v in self.versions:
            self.assertRegex(v["semver"], SEMVER, f"{v['id']}: not a semantic version")
            self.assertNotIn(v["semver"], seen, f"{v['id']}: version {v['semver']} used twice")
            seen.add(v["semver"])

    def test_ids_unique_and_files_exist(self):
        ids = [v["id"] for v in self.versions]
        self.assertEqual(len(ids), len(set(ids)), "duplicate policy ids")
        for v in self.versions:
            self.assertTrue((MANIFEST.parent / v["file"]).is_file(), f"{v['id']}: {v['file']} is missing")

    def test_default_is_not_a_prerelease(self):
        default = next(v for v in self.versions if v["id"] == self.doc["default"])
        self.assertNotIn("-", default["semver"], "the default policy should be a real release")


if __name__ == "__main__":
    unittest.main()
