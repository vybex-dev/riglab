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
from dataclasses import dataclass, field

import mujoco
import numpy as np

from mjlab.terrains import config as terrain_presets
from riglab.course_world import (
    CELL,
    LANE_HALF,
    X_START,
    course_heights,
    course_slabs,
    course_zones,
    layout_course,
    slab_box,
)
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


@dataclass(kw_only=True)
class CourseTerrainCfg(SubTerrainCfg):
    """Multi-piece course snippet tile with wet-patch friction zones and stair boxes."""

    courses: list[dict] = field(default_factory=list)
    spawn_x_m: float = 0.75

    def function(
        self, difficulty: float, spec: mujoco.MjSpec, rng: np.random.Generator
    ) -> TerrainOutput:
        del difficulty
        body = spec.body("terrain")
        course = self.courses[int(rng.integers(0, len(self.courses)))]
        layout = layout_course(course)
        raw = course_heights(course, layout)
        slabs = course_slabs(course, layout)

        # Tile covers x in [0, size[0]], so course x spans [-spawn_x_m, size[0] - spawn_x_m].
        # Pad raw if shorter than course x = 7.2 m, then slice to columns 3..29 (course x = -0.6..7.2 -> tile x = 0.15..7.95).
        c_tile_start = 3  # course x = -0.6 -> tile x = 0.15
        c_tile_end = 29  # course x = 7.2 -> tile x = 7.95
        if raw.shape[1] <= c_tile_end:
            pad_cols = c_tile_end + 1 - raw.shape[1]
            last_z = float(layout["spans"][-1]["z1"])
            pad = np.full((raw.shape[0], pad_cols), last_z, dtype=np.float64)
            raw_tile = np.concatenate([raw, pad], axis=1)
            layout_tile = dict(layout, nx=raw_tile.shape[1])
        else:
            raw_tile = raw
            layout_tile = layout

        zones = course_zones(course, layout_tile, raw_tile)
        # Repeat edge rows sideways (3 on each side: 27 rows total) to fill the 8 m tile width.
        pad_y = max(0, int(round((self.size[1] / 2.0 - LANE_HALF) / CELL)))
        ry_tile = self.size[1] / 2.0
        min_h = float(np.min(raw_tile[:, c_tile_start : c_tile_end + 1]))
        for s in slabs:
            min_h = min(min_h, float(s["top"]), float(s["top1"]))
        safety_z = min(-0.4, min_h - 0.5)

        geometries: list[TerrainGeometry] = []
        uid = uuid.uuid4().hex[:10]

        for z_idx, z in enumerate(zones):
            cs = max(c_tile_start, z["col_start"])
            ce = min(c_tile_end, z["col_end"])
            if ce <= cs:
                continue
            sub = raw_tile[:, cs : ce + 1]
            if pad_y > 0:
                top_rows = np.repeat(sub[:1, :], pad_y, axis=0)
                bot_rows = np.repeat(sub[-1:, :], pad_y, axis=0)
                sub_wide = np.concatenate([top_rows, sub, bot_rows], axis=0)
            else:
                sub_wide = sub
            lo = float(np.min(sub_wide))
            hi = float(np.max(sub_wide))
            elev = max(hi - lo, 0.001)
            norm = ((sub_wide - lo) / elev).astype(np.float32)
            base_thick = max(0.05, elev)
            cols = ce - cs + 1
            rx = ((cols - 1) * CELL) / 2.0
            x_first_tile = X_START + cs * CELL + self.spawn_x_m

            field_obj = spec.add_hfield(
                name=f"course_hf_{uid}_{z_idx}",
                size=[rx, ry_tile, elev, base_thick],
                nrow=int(sub_wide.shape[0]),
                ncol=cols,
                userdata=norm.flatten().tolist(),
            )
            rgba = (0.36, 0.56, 0.86, 1.0) if z["from_patch"] else (0.46, 0.51, 0.57, 1.0)
            geom = body.add_geom(
                name=f"course_zone_{uid}_{z_idx}",
                type=mujoco.mjtGeom.mjGEOM_HFIELD,
                hfieldname=field_obj.name,
                pos=[x_first_tile + rx, self.size[1] / 2.0, lo],
                rgba=rgba,
                contype=1,
                conaffinity=2,
                priority=2,
                friction=[float(z["grip"]), 0.005, 0.0001],
            )
            geometries.append(TerrainGeometry(geom=geom, hfield=field_obj, color=rgba))

        for s_idx, s in enumerate(slabs):
            tx0 = float(s["x0"]) + self.spawn_x_m
            tx1 = float(s["x1"]) + self.spawn_x_m
            if tx0 >= self.size[0] or tx1 <= 0.0:
                continue
            tx0 = max(0.0, tx0)
            tx1 = min(self.size[0], tx1)
            hx = (tx1 - tx0) / 2.0
            if hx <= 1e-4:
                continue
            rgba = (0.36, 0.56, 0.86, 1.0) if s["from_patch"] else (0.50, 0.55, 0.61, 1.0)
            if s.get("kind") == "ledge":
                # Ledges may be tilted, so they are not clipped to the tile: they sit next to a stair
                # and are only ~0.3 m long. Geometry comes from the same helper as the browser.
                box = slab_box(dict(s, x0=float(s["x0"]) + self.spawn_x_m, x1=float(s["x1"]) + self.spawn_x_m), safety_z)
                bx, bz, bhx, bhz, quat = box["cx"], box["cz"], box["hx"], box["hz"], box["quat"]
            else:
                top = float(s["top"])
                bx, bz, bhx, bhz, quat = (tx0 + tx1) / 2.0, (top + safety_z) / 2.0, hx, (top - safety_z) / 2.0, None
            extra = {"quat": quat} if quat is not None else {}
            geom = body.add_geom(
                name=f"course_box_{uid}_{s_idx}",
                type=mujoco.mjtGeom.mjGEOM_BOX,
                pos=[bx, self.size[1] / 2.0, bz],
                size=[bhx, ry_tile, bhz],
                **extra,
                rgba=rgba,
                contype=1,
                conaffinity=2,
                priority=2,
                friction=[float(s["grip"]), 0.005, 0.0001],
            )
            geometries.append(TerrainGeometry(geom=geom, color=rgba))

        origin = np.array([self.spawn_x_m, self.size[1] / 2.0, 0.0])
        return TerrainOutput(origin=origin, geometries=geometries)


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
        non_flat = [k for k in base if k != "flat"]
        floor = min(1.0 / PRACTICE_NUM_COLS, mix["old_mix"] / max(1, len(non_flat)))
        old_total = sum(base[k].proportion for k in non_flat)
        for k, t in base.items():
            t.proportion = mix["flat"] if k == "flat" else max(floor, t.proportion * mix["old_mix"] / old_total)
        extra = _practice_terrains(practice)
        if practice.get("course_cases"):
            snippets = [c["course"] for c in practice["course_cases"]] + [
                c["course"] for c in practice.get("course_variations", [])
            ]
            extra["practice_courses"] = CourseTerrainCfg(
                proportion=mix["courses"],
                courses=snippets,
            )
        # Whatever the floors added is taken from the biggest old ground type(s), so the total stays 1.
        excess = sum(t.proportion for t in base.values()) + sum(t.proportion for t in extra.values()) - 1.0
        for t in sorted((base[k] for k in non_flat), key=lambda x: x.proportion, reverse=True):
            if excess <= 1e-9:
                break
            give = min(excess, max(0.0, t.proportion - floor))
            t.proportion -= give
            excess -= give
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
