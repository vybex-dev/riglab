"""Phase 3: terrain definitions for training (Riglab-Velocity-Rough) and Mountain testing.

Keeps Phase 3 requirements explicit:
  - Slopes up to 15 degrees (up and down)
  - Stairs from 3 to 8 cm rise, treads >= 30 cm (35 cm here)
  - Rough rocky ground + wave terrain
  - Flat walking kept in the mix (20%) so flat walking is not forgotten
  - Exact Mountain definition: height, steepness, roughness, and time limit
"""

from __future__ import annotations

import math
import uuid
from dataclasses import dataclass

import mujoco
import numpy as np

from mjlab.terrains import config as terrain_presets
from riglab.practice import degrees_to_slope, load_practice
from mjlab.terrains.heightfield_terrains import color_by_height
from mjlab.terrains.terrain_generator import (
    SubTerrainCfg,
    TerrainGeneratorCfg,
    TerrainGeometry,
    TerrainOutput,
)

# Exact Mountain test parameters (Phase 3, step 4).
MOUNTAIN_HEIGHT_M = 1.20
MOUNTAIN_STEEPNESS_DEG_RANGE = (12.0, 15.0)
MOUNTAIN_ROUGHNESS_M_RANGE = (0.02, 0.04)
MOUNTAIN_TIME_LIMIT_S = 20.0
MOUNTAIN_START_PAD_M = 1.5
MOUNTAIN_SPAWN_X_M = 0.9
MOUNTAIN_PATCH_SIZE = (10.0, 10.0)
PRACTICE_NUM_COLS = 20  # ground-type columns while practising (Phase 3 used 7)


@dataclass(kw_only=True)
class MountainTerrainCfg(SubTerrainCfg):
    """A rocky mountain climb along +x: flat start pad -> rough sloped ramp -> summit plateau."""

    height_range_m: tuple[float, float] = (0.25, MOUNTAIN_HEIGHT_M)
    steepness_deg_range: tuple[float, float] = (3.0, 15.0)
    roughness_range_m: tuple[float, float] = (0.005, 0.04)
    start_pad_m: float = MOUNTAIN_START_PAD_M
    spawn_x_m: float = MOUNTAIN_SPAWN_X_M
    horizontal_scale: float = 0.30
    vertical_scale: float = 0.005
    base_thickness_ratio: float = 1.0
    fixed_steepness_deg: float | None = None
    fixed_roughness_m: float | None = None

    def climb_geometry(self, difficulty: float) -> tuple[float, float, float, float]:
        """Return (height_m, steepness_deg, run_m, roughness_m) for a difficulty in [0, 1]."""
        height_m = self.height_range_m[0] + difficulty * (
            self.height_range_m[1] - self.height_range_m[0]
        )
        if self.fixed_steepness_deg is not None:
            steepness_deg = self.fixed_steepness_deg
        else:
            steepness_deg = self.steepness_deg_range[0] + difficulty * (
                self.steepness_deg_range[1] - self.steepness_deg_range[0]
            )
        if self.fixed_roughness_m is not None:
            roughness_m = self.fixed_roughness_m
        else:
            roughness_m = self.roughness_range_m[0] + difficulty * (
                self.roughness_range_m[1] - self.roughness_range_m[0]
            )
        slope = math.tan(math.radians(steepness_deg))
        # Leave at least 1.5 m at the end for a flat summit plateau.
        max_run = max(1.0, self.size[0] - self.start_pad_m - 1.5)
        run_m = min(max_run, height_m / max(slope, 1e-4))
        height_m = run_m * slope
        return height_m, steepness_deg, run_m, roughness_m

    def function(
        self, difficulty: float, spec: mujoco.MjSpec, rng: np.random.Generator
    ) -> TerrainOutput:
        body = spec.body("terrain")
        height_m, _, run_m, roughness_m = self.climb_geometry(difficulty)

        nx = int(round(self.size[0] / self.horizontal_scale))
        ny = int(round(self.size[1] / self.horizontal_scale))
        xs = np.linspace(0.0, self.size[0], nx)

        # Base profile along +x: 0 on start pad, linear climb, flat summit plateau.
        climb_end_x = self.start_pad_m + run_m
        ramp = np.clip((xs - self.start_pad_m) / max(run_m, 1e-4), 0.0, 1.0) * height_m
        # MuJoCo hfield rows = y (axis 0), cols = x (axis 1).
        heights = np.broadcast_to(ramp[None, :], (ny, nx)).copy()

        # Add rocky bumps only on the climb and slightly past its lip; keep spawn & summit usable.
        if roughness_m > 0.0:
            step = self.vertical_scale * 2.0
            levels = max(1, int(round(roughness_m / step)))
            bumps = rng.integers(-levels, levels + 1, size=(ny, nx)) * step
            on_climb = (xs >= self.start_pad_m + 0.2) & (xs <= climb_end_x - 0.2)
            heights[:, on_climb] += bumps[:, on_climb]
            heights[:, xs > climb_end_x - 0.2] = np.maximum(
                heights[:, xs > climb_end_x - 0.2], height_m
            )

        noise = np.rint(heights / self.vertical_scale).astype(np.int16)
        elevation_min = int(np.min(noise))
        elevation_max = int(np.max(noise))
        elevation_range = max(1, elevation_max - elevation_min)

        max_physical_height = max(1e-3, elevation_range * self.vertical_scale)
        base_thickness = max(0.05, max_physical_height * self.base_thickness_ratio)
        normalized = (noise - elevation_min) / elevation_range

        unique_id = uuid.uuid4().hex
        field = spec.add_hfield(
            name=f"hfield_{unique_id}",
            size=[self.size[0] / 2, self.size[1] / 2, max_physical_height, base_thickness],
            nrow=ny,
            ncol=nx,
            userdata=normalized.flatten().astype(np.float32).tolist(),
        )

        z_offset = elevation_min * self.vertical_scale
        physical_heights = z_offset + normalized * max_physical_height
        material_name = color_by_height(spec, noise, unique_id, physical_heights)

        geom = body.add_geom(
            type=mujoco.mjtGeom.mjGEOM_HFIELD,
            hfieldname=field.name,
            pos=[self.size[0] / 2, self.size[1] / 2, z_offset],
            material=material_name,
        )
        origin = np.array([self.spawn_x_m, self.size[1] / 2, 0.0])
        return TerrainOutput(origin=origin, geometries=[TerrainGeometry(geom=geom, hfield=field)])


def _practice_terrains(practice: dict) -> dict:
    """Extra sub-terrains for an improvement run: the same kinds of ground, ranges narrowed to the failures."""
    out = {}
    for fam, share in practice["mix"]["practice"].items():
        f = practice["focus"][fam]
        if fam in ("stairs_up", "stairs_down"):
            make = terrain_presets.pyramid_stairs_inv if fam == "stairs_up" else terrain_presets.pyramid_stairs
            lo, hi = f["rise_cm"]
            out["practice_" + fam] = make(
                proportion=share, step_height_range=(lo / 100.0, hi / 100.0),
                step_width=0.35, platform_width=2.0, border_width=0.8,
            )
        elif fam in ("slope_up", "slope_down"):
            make = terrain_presets.hf_pyramid_slope_inv if fam == "slope_up" else terrain_presets.hf_pyramid_slope
            lo, hi = f["slope_deg"]
            out["practice_" + fam] = make(
                proportion=share, slope_range=(degrees_to_slope(lo), degrees_to_slope(hi)),
                platform_width=2.0, border_width=0.30, horizontal_scale=0.30,
            )
        elif fam == "mountain":
            lo, hi = f["slope_deg"]
            rlo, rhi = f["rough_cm"]
            out["practice_mountain"] = MountainTerrainCfg(
                proportion=share, height_range_m=(0.25, MOUNTAIN_HEIGHT_M),
                steepness_deg_range=(lo, hi),
                roughness_range_m=(max(0.0, rlo / 100.0), max(rhi / 100.0, 0.005)),
                start_pad_m=1.2, spawn_x_m=0.75,
            )
        elif fam == "rough":
            rlo, rhi = f["rough_cm"]
            out["practice_rough"] = terrain_presets.random_rough(
                proportion=share, noise_range=(max(0.01, rlo / 100.0), max(0.02, rhi / 100.0)),
                noise_step=0.01, border_width=0.30, horizontal_scale=0.30, scale_with_difficulty=True,
            )
    return out


def make_riglab_terrains_cfg(practice_path: str | None = None) -> TerrainGeneratorCfg:
    """Curriculum terrain set for Riglab-Velocity-Rough.

    With a practice set (training/practice_set.json) the ground is split into focused practice
    ground (ranges narrowed to the browser failures), the old mix and flat walking.
    Without one, this is exactly the Phase 3 terrain set.
    """
    max_slope_15_deg = round(math.tan(math.radians(15.0)), 3)  # 0.268
    cfg = _base_terrains_cfg(max_slope_15_deg)
    practice = load_practice(practice_path)
    if practice:
        mix = practice["mix"]
        base = cfg.sub_terrains
        # The generator gives each ground type whole columns (1 column = 1/num_cols of the ground),
        # so 20 columns and no type below 5%, or small types would get no column at all.
        cfg.num_cols = PRACTICE_NUM_COLS
        floor = 1.0 / PRACTICE_NUM_COLS
        old_total = sum(t.proportion for k, t in base.items() if k != "flat")
        for k, t in base.items():
            t.proportion = mix["flat"] if k == "flat" else max(floor, t.proportion * mix["old_mix"] / old_total)
        extra = _practice_terrains(practice)
        # Whatever the floors added is taken from the biggest old ground type, so the total stays 1.
        excess = sum(t.proportion for t in base.values()) + sum(t.proportion for t in extra.values()) - 1.0
        biggest = max((t for k, t in base.items() if k != "flat"), key=lambda t: t.proportion)
        biggest.proportion = max(floor, biggest.proportion - excess)
        base.update(extra)
    return cfg


def _base_terrains_cfg(max_slope_15_deg: float) -> TerrainGeneratorCfg:
    return TerrainGeneratorCfg(
        size=(8.0, 8.0),
        border_width=20.0,
        num_rows=10,
        num_cols=7,
        curriculum=True,
        sub_terrains={
            "flat": terrain_presets.flat(proportion=0.15),
            "slope_down": terrain_presets.hf_pyramid_slope(
                proportion=0.06,
                slope_range=(0.0, max_slope_15_deg),
                platform_width=2.0,
                border_width=0.30,
                horizontal_scale=0.30,
            ),
            "slope_up": terrain_presets.hf_pyramid_slope_inv(
                proportion=0.07,
                slope_range=(0.0, max_slope_15_deg),
                platform_width=2.0,
                border_width=0.30,
                horizontal_scale=0.30,
            ),
            "stairs_down": terrain_presets.pyramid_stairs(
                proportion=0.15,
                step_height_range=(0.03, 0.08),
                step_width=0.35,
                platform_width=2.0,
                border_width=0.8,
            ),
            "stairs_up": terrain_presets.pyramid_stairs_inv(
                proportion=0.20,
                step_height_range=(0.03, 0.08),
                step_width=0.35,
                platform_width=2.0,
                border_width=0.8,
            ),
            "random_rough": terrain_presets.random_rough(
                proportion=0.04,
                noise_range=(0.01, 0.05),
                noise_step=0.01,
                border_width=0.30,
                horizontal_scale=0.30,
                scale_with_difficulty=True,
            ),
            "mountain": MountainTerrainCfg(
                proportion=0.33,
                height_range_m=(0.25, MOUNTAIN_HEIGHT_M),
                steepness_deg_range=(3.0, 15.0),
                roughness_range_m=(0.005, 0.04),
                start_pad_m=1.2,
                spawn_x_m=0.75,
            ),
        },
        add_lights=True,
    )
