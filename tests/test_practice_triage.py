"""Unit tests for crash triage, course snippet extraction, and practice mix building."""

from __future__ import annotations

import unittest

from riglab.practice import MAX_SNIPPET_PIECES_M, build_practice_set
from riglab.course_world import piece_length


def _course_crash(cid: str, triage: str, pieces: list[dict], fail_index: int = 0, patches: list[dict] | None = None) -> dict:
    return {
        "schema": 1,
        "id": cid,
        "reason": "tilt",
        "policy": {"id": "v1-phase3"},
        "course": {
            "schema": 1,
            "name": f"test-{cid}",
            "speed_mps": 0.5,
            "grip": 1.0,
            "seed": 1,
            "note": "",
            "pieces": pieces,
            "patches": patches or [],
        },
        "course_report": {
            "triage": {"kind": triage},
            "piece": {"index": fail_index},
        },
    }


class TestPracticeTriage(unittest.TestCase):
    def test_triage_filtering_and_snippet_bounds(self) -> None:
        pieces = [
            {"type": "flat", "length_m": 2.0},
            {"type": "stairs", "direction": "up", "rise_cm": 5, "tread_cm": 35, "steps": 6},
            {"type": "slope", "direction": "up", "run_m": 3.0, "slope_deg": 9},
        ]
        c_practice = _course_crash("c1", "needs_practice", pieces, fail_index=1, patches=[{"start_m": 3.0, "length_m": 1.2, "grip": 0.5}])
        c_cant_see = _course_crash("c2", "cant_see", pieces, fail_index=2)
        c_stretch = _course_crash("c3", "stretch", pieces, fail_index=1)
        c_beyond = _course_crash("c4", "beyond_robot", pieces, fail_index=1)

        ps_default = build_practice_set([c_practice, c_cant_see, c_stretch, c_beyond], include_stretch=False)
        kept_ids = {c["from_crash"] for c in ps_default["course_cases"]}
        self.assertEqual(kept_ids, {"c1", "c2"})
        for case in ps_default["course_cases"]:
            total_len = sum(piece_length(p) for p in case["course"]["pieces"])
            self.assertLessEqual(total_len, MAX_SNIPPET_PIECES_M + 1e-6)

        ps_stretch = build_practice_set([c_practice, c_cant_see, c_stretch, c_beyond], include_stretch=True)
        self.assertEqual({c["from_crash"] for c in ps_stretch["course_cases"]}, {"c1", "c2", "c3"})

    def test_legacy_mix_sums_to_one(self) -> None:
        crash = {
            "schema": 1,
            "id": "legacy-1",
            "reason": "tilt",
            "policy": {"id": "v1"},
            "challenge": {
                "ground": "stairs",
                "direction": "up",
                "rise_cm": 6,
                "tread_cm": 35,
                "steps": 6,
                "slope_deg": 0,
                "rough_cm": 0,
                "grip": 1.0,
                "speed_mps": 0.5,
                "seed": 1,
                "note": "",
            },
        }
        ps = build_practice_set([crash])
        mix = ps["mix"]
        total = sum(mix["practice"].values()) + mix["old_mix"] + mix["flat"]
        self.assertAlmostEqual(total, 1.0, places=4)


if __name__ == "__main__":
    unittest.main()
