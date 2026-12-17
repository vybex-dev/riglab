"""Phase 1, step 8b: the frozen ground-sample grid, in mjlab's ray-sensor format.

mjlab's built-in grid is always centred on the robot and lists samples row-by-row in a
different order, so it cannot make our frozen 105 samples. This small class can.
The positions and order come from body/policy_spec.json, so nothing is typed twice.
"""

import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np

POLICY_SPEC = Path(__file__).resolve().parents[2] / "body" / "policy_spec.json"


def grid_offsets() -> np.ndarray:
    """(105, 2) array of [x, y] offsets: for each x (back to front), for each y (right to left)."""
    grid = json.loads(POLICY_SPEC.read_text())["ground_samples"]
    xs, ys = np.array(grid["x_m"]), np.array(grid["y_m"])
    gx, gy = np.meshgrid(xs, ys, indexing="ij")  # x outer, y inner
    return np.stack([gx.ravel(), gy.ravel()], axis=1)


@dataclass
class RiglabGridPatternCfg:
    """Drop-in replacement for mjlab's GridPatternCfg."""

    forward_only: bool = False

    def generate_rays(self, mj_model, device):
        import torch  # imported here so the numpy part above works without torch

        del mj_model  # not needed
        pts = grid_offsets()
        if self.forward_only:
            # Forward-facing RGB-D camera frustum (x >= 0.15 m, |y| <= 0.16 + 0.45 * x).
            mask = (pts[:, 0] >= 0.15) & (np.abs(pts[:, 1]) <= 0.16 + 0.45 * pts[:, 0])
            pts = pts[mask]
        xy = torch.tensor(pts, device=device, dtype=torch.float32)
        offsets = torch.zeros((xy.shape[0], 3), device=device, dtype=torch.float32)
        offsets[:, 0:2] = xy
        directions = torch.zeros_like(offsets)
        directions[:, 2] = -1.0  # straight down
        return offsets, directions
