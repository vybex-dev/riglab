// Phase 4, step 1: turn a Challenge into ground for MuJoCo.
//
// buildWorld() takes the body file (riglab.xml as text) and adds the ground to it:
//   stairs  -> boxes (one per step)
//   slope, mountain, rough -> one height-field (a grid of heights, cell = 0.3 m, like training)
// The robot starts at x = 0 and walks toward +x. Everything is a lane 6 m wide.
//
// The ground geoms get contype=1 / conaffinity=2, the same as the floor in riglab.xml, so the
// robot (contype 2 / conaffinity 1) touches them and they do not touch each other.
import type { MainModule, MjModel } from "@mujoco/mujoco";
import { MOUNTAIN_HEIGHT_M, type Challenge } from "./challenge.ts";

export type World = {
  /** The body file with this challenge's ground added. */
  xml: string;
  /** Raise the robot by this many metres at the start ("down" challenges start on a raised platform). */
  spawnLift: number;
  /** Where the ground starts to change, in metres from the robot (for the UI and the logs). */
  startPad: number;
  /** Reaching this x counts as finishing the challenge (null on flat ground: it just keeps walking). */
  goalX: number | null;
  /** Call right after compiling the model: fills the height-field and sets the grip. */
  finish: (mujoco: MainModule, model: MjModel) => void;
};

const COLLIDE = 'contype="1" conaffinity="2"';
const LANE_HALF = 3.0; // lane is 6 m wide (y from -3 to +3)
const CELL = 0.3; // height-field cell size, same as the training terrains
const BUMP_STEP = 0.01; // bumps come in 1 cm steps, like the Phase 3 mountain
const FOOT_GEOMS = ["foot_L_geom", "foot_R_geom"];
const ROCK = "0.64 0.60 0.54 1"; // same warm stone as courseWorld.ts

const f = (n: number) => n.toFixed(4);

/** Small seeded random numbers (mulberry32): same seed, same sequence. */
function seededRandom(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A box standing on the floor (z = 0) with its top at `top`, covering x0..x1 across the lane. */
function slab(name: string, x0: number, x1: number, top: number): string {
  const t = Math.min(1, Math.max(0, top / 1.0)); // taller steps are a little lighter, same hue
  const r = (0.64 + 0.12 * t).toFixed(2);
  const g = (0.60 + 0.11 * t).toFixed(2);
  const b = (0.54 + 0.09 * t).toFixed(2);
  return (
    `<geom name="${name}" type="box" pos="${f((x0 + x1) / 2)} 0 ${f(top / 2)}" ` +
    `size="${f((x1 - x0) / 2)} ${LANE_HALF} ${f(top / 2)}" rgba="${r} ${g} ${b} 1" ${COLLIDE}/>`
  );
}

export function buildWorld(baseXml: string, c: Challenge): World {
  let assets = "";
  let geoms = "";
  let spawnLift = 0;
  let startPad = 1.0;
  let goalX: number | null = null;
  let heights: Float32Array | null = null; // normalised 0..1, filled into the model after compiling
  let xml = baseXml;

  if (c.ground === "stairs") {
    const rise = c.rise_cm / 100;
    const tread = c.tread_cm / 100;
    const n = c.steps;
    const x0 = 1.0; // flat start: 1 m ahead of the robot
    if (c.direction === "up") {
      for (let i = 1; i <= n; i++) geoms += slab(`step${i}`, x0 + (i - 1) * tread, x0 + i * tread, i * rise);
      geoms += slab("top", x0 + n * tread, x0 + n * tread + 3, n * rise);
    } else {
      const top = n * rise;
      spawnLift = top;
      geoms += slab("start", -1.5, x0, top);
      for (let i = 1; i < n; i++) geoms += slab(`step${i}`, x0 + (i - 1) * tread, x0 + i * tread, top - i * rise);
    }
    startPad = x0;
    goalX = x0 + n * tread + 1.0; // one metre past the last stair
  } else if (c.ground !== "flat") {
    // Height-field ground: slope, mountain or rough.
    const pad = 0.6; // flat metres ahead of the robot before the ground changes
    startPad = pad;
    const tan = Math.tan((c.slope_deg * Math.PI) / 180);
    const random = seededRandom(c.seed);
    const bumpLevels = Math.max(1, Math.round(c.rough_cm / 100 / BUMP_STEP));
    const xStart = -1.5;
    let xEnd = 8;
    let height: (x: number) => number;
    goalX = pad + 9; // rough ground: the end of the bumps; slope and mountain set their own below

    if (c.ground === "slope") {
      const run = 6; // metres of slope
      xEnd = pad + run + 3;
      goalX = pad + run + 1;
      const climb = (x: number) => Math.min(run, Math.max(0, x - pad)) * tan;
      if (c.direction === "up") height = climb;
      else {
        spawnLift = run * tan;
        height = (x) => run * tan - climb(x);
      }
    } else if (c.ground === "mountain") {
      const run = MOUNTAIN_HEIGHT_M / Math.max(tan, 1e-4);
      xEnd = pad + run + 3;
      goalX = pad + run + 1; // one metre onto the summit
      const lipX = pad + run;
      height = (x) => {
        const base = Math.min(MOUNTAIN_HEIGHT_M, Math.max(0, (x - pad) / run) * MOUNTAIN_HEIGHT_M);
        const bump = c.rough_cm > 0 ? (Math.floor(random() * (2 * bumpLevels + 1)) - bumpLevels) * BUMP_STEP : 0;
        const onClimb = x >= pad + 0.2 && x <= lipX - 0.2;
        const value = base + (onClimb ? bump : 0);
        return x > lipX - 0.2 ? Math.max(value, MOUNTAIN_HEIGHT_M) : value;
      };
    } else {
      // rough: flat for `pad` metres, then 9 m of bumps, then flat
      xEnd = pad + 9 + 2;
      height = (x) => {
        const bump = c.rough_cm > 0 ? (Math.floor(random() * (2 * bumpLevels + 1)) - bumpLevels) * BUMP_STEP : 0;
        return x >= pad && x <= pad + 9 ? bump : 0;
      };
    }

    const nx = Math.round((xEnd - xStart) / CELL) + 1;
    const ny = Math.round((2 * LANE_HALF) / CELL) + 1;
    const raw = new Float32Array(nx * ny);
    // One column of x at a time, so every row (y) in a column gets its own bump.
    for (let ix = 0; ix < nx; ix++) {
      const x = xStart + ix * CELL;
      for (let iy = 0; iy < ny; iy++) raw[iy * nx + ix] = height(x);
    }
    let lo = Infinity;
    let hi = -Infinity;
    for (const v of raw) {
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
    const elevation = Math.max(hi - lo, 0.001);
    heights = raw.map((v) => (v - lo) / elevation);
    const rx = ((nx - 1) * CELL) / 2;
    const ry = ((ny - 1) * CELL) / 2;
    assets += `<hfield name="terrain" nrow="${ny}" ncol="${nx}" size="${f(rx)} ${f(ry)} ${f(elevation)} ${f(Math.max(0.05, elevation))}"/>`;
    geoms += `<geom name="terrain_hf" type="hfield" hfield="terrain" pos="${f(xStart + rx)} 0 ${f(lo)}" rgba="${ROCK}" ${COLLIDE}/>`;
    // The big floor is only a safety net now: lower it so pits and bumps are not hidden by it.
    xml = xml.replace('<geom name="floor" type="plane"', '<geom name="floor" type="plane" pos="0 0 -0.4"');
  }

  if (!xml.includes("</asset>") || !xml.includes("</worldbody>")) throw new Error("riglab.xml has no <asset> or <worldbody>");
  xml = xml.replace("</asset>", assets + "</asset>").replace("</worldbody>", geoms + "</worldbody>");

  const finish = (mujoco: MainModule, model: MjModel) => {
    if (heights) model.hfield_data.set(heights);
    // Grip: ground and feet get the same friction, so a low value really is slippery.
    const feet = FOOT_GEOMS.map((n) => mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM.value, n));
    for (let g = 0; g < model.ngeom; g++) {
      if (model.geom_bodyid[g] === 0 || feet.includes(g)) model.geom_friction[3 * g] = c.grip;
    }
  };
  return { xml, spawnLift, startPad, goalX, finish };
}
